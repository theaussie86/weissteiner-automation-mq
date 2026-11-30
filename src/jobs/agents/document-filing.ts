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
import { AgentRunError, claudeCliRunner, type AgentDiagnostics, type AgentRunner } from "./claude-cli.js";
import { prepareWorkspace, sweepOwnedBy } from "./workspace.js";
import {
  parseFilingReport,
  renderFailureMessage,
  renderFilingMessage,
  renderUnreadableMessage,
  type FilingReport,
} from "./filing-report.js";

export const DOCUMENT_FILING_TIMEOUT_MS = 900_000;
const SKILL = "document-filing";

// Basis ist der Prompt aus dem Hermes-Skript /opt/data/scripts/document_filing_job.py. Geändert
// (#33): [SILENT] nur noch bei leerem Posteingang, sonst immer ein Bericht; Werkzeugfehler als
// FEHLER:. Vorher verschluckte "kein Dokument erfolgreich eingeordnet => [SILENT]" beides.
// Seit #35 ist der Bericht JSON statt Markdown-Tabelle; filing-report.ts rendert Block Kit.
export const DOCUMENT_FILING_PROMPT = `Führe die tägliche Dokumentenablage im Google-Drive-Posteingang vollständig autonom aus.

Nutze zwingend den Skill \`document-filing\` und folge seinem gesamten Ablauf: Posteingang \`00 Posteingang\` prüfen, aktuellen Ordnerbaum laden, jedes Dokument lesen, Datum/Absender/Inhalt sorgfältig bestimmen, Duplikate prüfen, korrekt benennen und in den tiefsten passenden Zielordner verschieben. Unlesbare oder nicht sicher einzuordnende Dokumente nicht verschieben. Verwende ausschließlich das im Skill definierte \`df\`-Werkzeug, niemals \`gws\` direkt. Lies den Ordnerbaum in jedem Lauf frisch mit \`df tree\`, nie aus einer Datei eines früheren Laufs.

Meldet \`df inbox\` "(Posteingang ist leer)", muss die gesamte finale Antwort exakt \`[SILENT]\` lauten, ohne weiteren Text.

Liegt mindestens ein Dokument im Posteingang, besteht die gesamte finale Antwort aus genau einem JSON-Objekt, ohne Text davor oder danach und ohne Code-Block, auch wenn du kein Dokument eingeordnet hast:
{"filed":[{"old":"alter Dateiname","new":"neuer Dateiname","folder":"voller Zielpfad, z.B. 05 Finanzen/Telekom","note":"nur bei Unsicherheit, wenige Worte"}],"left":[{"name":"Dateiname","reason":"Grund in wenigen Worten"}],"trashed":[{"name":"Dateiname","reason":"z.B. Duplikat oder aufgeteilt"}],"newFolders":["voller Pfad"]}
Leere Listen als []. Gründe und Notizen höchstens fünf Wörter. Nicht eingeordnete Dokumente gehören nach "left". Nenne nur tatsächlich ausgeführte Änderungen.

Scheitert ein Werkzeug so, dass du nicht arbeiten kannst (zum Beispiel meldet \`df\` einen Fehler, der Google-Login ist abgelaufen, Skill oder \`df\` sind nicht auffindbar), beginne die finale Antwort mit \`FEHLER:\` und nenne die Fehlermeldung wörtlich.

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
  /** Geteiltes /tmp, aus dem nach dem Lauf alles der Agent-UID verschwindet (nur mit runAs). */
  sweepDir: string;
  baseEnv: NodeJS.ProcessEnv;
  /** UID/GID des Agent-Prozesses; im agent-worker gesetzt (AGENT_RUN_UID/GID). */
  runAs?: { uid: number; gid: number } | undefined;
  /** Uhr für das Datum im Header (Tests). */
  now?: () => Date;
}

export interface DocumentFilingPayload {
  claudeCredential: string;
  gwsCredential: string;
  slackCredential: string;
  model: string;
}

export type DocumentFilingResult =
  | { silent: true; diagnostics: AgentDiagnostics }
  | { silent: false; report: FilingReport; diagnostics: AgentDiagnostics }
  | { silent: false; unreadable: true; answer: string; diagnostics: AgentDiagnostics };

function logRun(outcome: string, diagnostics: AgentDiagnostics | undefined, answer?: string): void {
  console.log(
    JSON.stringify({
      event: "agent.run",
      type: "agents.document-filing",
      outcome,
      ...(answer !== undefined ? { answer: answer.slice(0, 300) } : {}),
      diagnostics,
    }),
  );
}

function lastSteps(diagnostics: AgentDiagnostics): string {
  const steps = diagnostics.toolCalls.slice(-3).map((c) => `${c.tool} ${c.input} => ${c.result.slice(0, 120)}`);
  return steps.length ? steps.join(" | ") : "keine Tool-Aufrufe";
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
  let diagnostics: AgentDiagnostics;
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
    ({ answer, diagnostics } = await deps.runner.run({
      prompt: DOCUMENT_FILING_PROMPT + locationHint(ws.skillDir),
      cwd: ws.cwd,
      env,
      timeoutMs: DOCUMENT_FILING_TIMEOUT_MS,
      model: payload.model,
      runAs: deps.runAs,
    }));
  } catch (err) {
    logRun("agent_error", err instanceof AgentRunError ? err.diagnostics : undefined);
    throw err;
  } finally {
    await ws.cleanup();
    // Der Agent schreibt gern direkt nach /tmp (z.B. tree.txt). Ein späterer Lauf läse sonst
    // einen veralteten Baum (#33).
    if (deps.runAs) await sweepOwnedBy(deps.sweepDir, deps.runAs.uid);
  }

  const report = answer.trim();
  if (report.startsWith("FEHLER:")) {
    logRun("agent_reported_error", diagnostics, report);
    throw new Error(`Agent meldet: ${report.slice(0, 1500)}`);
  }
  if (SILENT_ANSWERS.has(report)) {
    // [SILENT] gilt nur, wenn df inbox im Lauf wirklich einen leeren Posteingang gemeldet hat.
    // Sonst hat der Agent einen Fehler oder ein Problem verschluckt (#33).
    if (!diagnostics.inboxEmptySeen) {
      logRun("silent_without_empty_inbox", diagnostics, report);
      throw new Error(
        `Agent antwortete [SILENT], aber kein df inbox meldete einen leeren Posteingang. Letzte Schritte: ${lastSteps(diagnostics)}`,
      );
    }
    logRun("silent", diagnostics, report);
    return { silent: true, diagnostics };
  }
  const now = (deps.now ?? (() => new Date()))();
  const parsed = parseFilingReport(report);
  if (!parsed.ok) {
    // Dokumente können schon verschoben sein: knapp melden statt still scheitern (#35).
    logRun("report_unreadable", diagnostics, report);
    await ctx.enqueue("slack.post-message", { slackCredential: payload.slackCredential, ...renderUnreadableMessage(report, now) });
    return { silent: false, unreadable: true, answer: report, diagnostics };
  }
  logRun("report", diagnostics, report);
  await ctx.enqueue("slack.post-message", { slackCredential: payload.slackCredential, ...renderFilingMessage(parsed.report, now) });
  return { silent: false, report: parsed.report, diagnostics };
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
        sweepDir: tmpdir(),
        baseEnv: process.env,
        runAs: runAsFromEnv(process.env),
      },
      payload,
      ctx,
    ),
  onFinalFailure: async (payload, error, ctx, job) => {
    await ctx.enqueue(
      "slack.post-message",
      { slackCredential: payload.slackCredential, ...renderFailureMessage(error.message, job.id) },
      ...(job.id ? [{ jobId: `document-filing-failed-${job.id}` }] : []),
    );
  },
});
