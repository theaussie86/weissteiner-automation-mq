// Tägliche Dokumentenablage als Agent-Job (ADR-0012, Issue #31). Löst den Hermes-Cron
// "Tägliche Dokumentenablage" ab: Claude Code liest die Scans im Google-Drive-Posteingang,
// benennt sie und legt sie ab (Skill document-filing, Werkzeug df). Der Bericht geht als
// Folge-Job slack.post-message raus, bei [SILENT] nichts.
//
// Ablauf pro Lauf: Credentials holen, frisches HOME mit gws-Config und Skill anlegen, Agent
// mit Env-Whitelist starten (keine App-Secrets des Workers), HOME wieder löschen. Der
// Agent-Aufruf liegt hinter dem AgentRunner-Seam, die Orchestrierung ist damit testbar.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnrecoverableError } from "bullmq";
import { z } from "zod";
import { registerJobType, type JobContext } from "../registry.js";
import { SLACK_TEXT_MAX } from "../slack/post-message.js";
import { claudeCliRunner, type AgentRunner } from "./claude-cli.js";
import { prepareWorkspace } from "./workspace.js";

export const DOCUMENT_FILING_TIMEOUT_MS = 900_000;
const SKILL = "document-filing";

// Wortgleich aus dem Hermes-Skript /opt/data/scripts/document_filing_job.py übernommen.
export const DOCUMENT_FILING_PROMPT = `Führe die tägliche Dokumentenablage im Google-Drive-Posteingang vollständig autonom aus.

Nutze zwingend den Skill \`document-filing\` und folge seinem gesamten Ablauf: Posteingang \`00 Posteingang\` prüfen, aktuellen Ordnerbaum laden, jedes Dokument lesen, Datum/Absender/Inhalt sorgfältig bestimmen, Duplikate prüfen, korrekt benennen und in den tiefsten passenden Zielordner verschieben. Unlesbare oder nicht sicher einzuordnende Dokumente nicht verschieben. Verwende ausschließlich das im Skill definierte \`df\`-Werkzeug, niemals \`gws\` direkt.

Wenn mindestens ein Dokument erfolgreich eingeordnet wurde, gib als finale Antwort auf Deutsch den Ergebnisbericht aus: Tabelle mit Alt, Neu und Zielordner; danach knapp neu angelegte Ordner, getrennte oder als Duplikat in den Papierkorb gelegte Dokumente, liegen gebliebene Dokumente samt Grund und Unsicherheiten. Nenne nur tatsächlich ausgeführte Änderungen.

Wenn kein Dokument im Posteingang liegt oder kein Dokument erfolgreich eingeordnet wurde, muss die gesamte finale Antwort exakt \`[SILENT]\` lauten, ohne weiteren Text.

Arbeite ohne Rückfragen. Erfinde keine Zuordnungen und behaupte keinen Erfolg ohne erfolgreiche Ausführung.`;

// Der Skill beschreibt den Hermes-Pfad. Hier liegt er im HOME des Laufs, und wie auf Hermes
// gibt es weder poppler noch Apple-Texterkennung: Scans kommen als PNG, das Read-Tool liest sie.
function locationHint(skillDir: string): string {
  return `

Umgebung: Der Skill liegt unter \`${skillDir}\` (Anleitung in \`SKILL.md\`), das Werkzeug also unter \`${join(skillDir, "scripts", "df")}\`. Es gibt kein poppler und keine Apple-Texterkennung; \`df read\` liefert bei Scans Seitenbilder (PNG), die du mit dem Read-Tool ansiehst. Für "Vision-Tool" im Skill gilt hier das Read-Tool.`;
}

// Antworten, mit denen der Agent "nichts zu melden" sagt (Liste wie im Hermes-Skript).
const SILENT_ANSWERS = new Set(["[SILENT]", "SILENT", "NO_REPLY", "NO REPLY"]);

const claudeCredentialSchema = z.object({ token: z.string().min(1) });
const gwsCredentialSchema = z.object({ files: z.record(z.string(), z.string()) });

export function runAsFromEnv(env: NodeJS.ProcessEnv): { uid: number; gid: number } | undefined {
  if (!env.AGENT_RUN_UID) return undefined;
  const uid = Number(env.AGENT_RUN_UID);
  const gid = Number(env.AGENT_RUN_GID ?? env.AGENT_RUN_UID);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid < 1 || gid < 1) {
    throw new UnrecoverableError("AGENT_RUN_UID/AGENT_RUN_GID must be positive integers");
  }
  return { uid, gid };
}

// Durchgereichte Variablen aus der Worker-Umgebung. Alles andere (DATABASE_URL,
// CREDENTIAL_MASTER_KEY, REDIS_URL, ...) bleibt dem Agent verborgen.
const PASSTHROUGH_ENV = ["PATH", "DF_PYTHON", "LANG", "TZ"] as const;

export interface DocumentFilingDeps {
  runner: AgentRunner;
  skillsDir: string;
  workspaceParent: string;
  baseEnv: NodeJS.ProcessEnv;
  /** UID/GID des Agent-Prozesses; im agent-worker gesetzt (AGENT_RUN_UID/GID). */
  runAs?: { uid: number; gid: number } | undefined;
}

export interface DocumentFilingPayload {
  claudeCredential: string;
  gwsCredential: string;
  slackCredential: string;
  model: string;
}

export type DocumentFilingResult = { silent: true } | { silent: false; report: string };

function truncateForSlack(text: string): string {
  if (text.length <= SLACK_TEXT_MAX) return text;
  const suffix = "\n\n(gekürzt, vollständig im Job-Archiv)";
  return text.slice(0, SLACK_TEXT_MAX - suffix.length) + suffix;
}

export function documentFilingFailureText(error: Error): string {
  return truncateForSlack(`Dokumentenablage fehlgeschlagen: ${error.message}`);
}

export async function fileDocuments(
  deps: DocumentFilingDeps,
  payload: DocumentFilingPayload,
  ctx: Pick<JobContext, "getCredential" | "enqueue">,
): Promise<DocumentFilingResult> {
  // Bewusst ohne Zod-Details in den Meldungen: die würden Credential-Inhalte in Log und Archiv tragen.
  const claude = claudeCredentialSchema.safeParse(await ctx.getCredential(payload.claudeCredential));
  if (!claude.success) {
    throw new UnrecoverableError(`Invalid Claude credential ${payload.claudeCredential}: data.token required`);
  }
  const gws = gwsCredentialSchema.safeParse(await ctx.getCredential(payload.gwsCredential));
  if (!gws.success) {
    throw new UnrecoverableError(`Invalid gws credential ${payload.gwsCredential}: data.files (name => base64) required`);
  }

  const ws = await prepareWorkspace({
    parentDir: deps.workspaceParent,
    skillsDir: deps.skillsDir,
    skill: SKILL,
    gwsFiles: gws.data.files,
    owner: deps.runAs,
  });
  let answer: string;
  try {
    const env: Record<string, string> = {};
    for (const key of PASSTHROUGH_ENV) {
      const value = deps.baseEnv[key];
      if (value) env[key] = value;
    }
    Object.assign(env, {
      HOME: ws.home,
      TMPDIR: ws.tmpDir,
      CLAUDE_CODE_OAUTH_TOKEN: claude.data.token,
      DF_GWS_CONFIG_DIR: ws.gwsConfigDir,
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    answer = await deps.runner.run({
      prompt: DOCUMENT_FILING_PROMPT + locationHint(ws.skillDir),
      cwd: ws.cwd,
      env,
      timeoutMs: DOCUMENT_FILING_TIMEOUT_MS,
      model: payload.model,
      runAs: deps.runAs,
    });
  } finally {
    await ws.cleanup();
  }

  const report = answer.trim();
  if (SILENT_ANSWERS.has(report)) return { silent: true };
  await ctx.enqueue("slack.post-message", { slackCredential: payload.slackCredential, text: truncateForSlack(report) });
  return { silent: false, report };
}

registerJobType({
  name: "agents.document-filing",
  queue: "agents",
  payloadSchema: z.object({
    claudeCredential: z.string().min(1).default("claude-subscription"),
    gwsCredential: z.string().min(1).default("gws-personal"),
    slackCredential: z.string().min(1).default("slack-ablage"),
    model: z.string().min(1).default("sonnet"),
  }),
  // Kein Retry: ein Lauf kann schon Dokumente verschoben haben, der nächste Morgen holt
  // Liegengebliebenes ohnehin nach. Fehler meldet onFinalFailure sofort.
  attempts: 1,
  process: async (payload, ctx) =>
    fileDocuments(
      {
        runner: claudeCliRunner(),
        skillsDir: process.env.AGENT_SKILLS_DIR ?? "/opt/agent/skills",
        workspaceParent: tmpdir(),
        baseEnv: process.env,
        runAs: runAsFromEnv(process.env),
      },
      payload,
      ctx,
    ),
  onFinalFailure: async (payload, error, ctx, job) => {
    await ctx.enqueue(
      "slack.post-message",
      { slackCredential: payload.slackCredential, text: documentFilingFailureText(error) },
      ...(job.id ? [{ jobId: `document-filing-failed-${job.id}` }] : []),
    );
  },
});
