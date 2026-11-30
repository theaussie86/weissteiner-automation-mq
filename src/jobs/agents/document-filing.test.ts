import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnrecoverableError } from "bullmq";
import { getJobType } from "../registry.js";
import {
  DOCUMENT_FILING_PROMPT,
  fileDocuments,
  runAsFromEnv,
  type DocumentFilingDeps,
} from "./document-filing.js";
import type { AgentDiagnostics, AgentRunInput, AgentRunner } from "./claude-cli.js";

let base: string;
let skillsDir: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "df-test-"));
  skillsDir = join(base, "skills");
  mkdirSync(join(skillsDir, "document-filing", "scripts"), { recursive: true });
  mkdirSync(join(base, "shared-tmp"));
  writeFileSync(join(skillsDir, "document-filing", "SKILL.md"), "# Skill");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const CREDENTIALS: Record<string, Record<string, unknown>> = {
  "claude-subscription": { token: "sk-ant-oat01-geheim" },
  "gws-personal": {
    files: {
      "client_secret.json": Buffer.from('{"installed":{}}').toString("base64"),
      "credentials.enc": Buffer.from("verschluesselt").toString("base64"),
    },
  },
};

function fakeCtx(creds = CREDENTIALS) {
  const getCredential = vi.fn(async (name: string) => {
    const c = creds[name];
    if (!c) throw new Error(`Credential not found: ${name}`);
    return c;
  });
  const enqueue = vi.fn(async () => ({ outcome: "enqueued" as const, job: { id: "1" } as never }));
  return { ctx: { getCredential, enqueue }, getCredential, enqueue };
}

function diag(overrides: Partial<AgentDiagnostics> = {}): AgentDiagnostics {
  return { numTurns: 3, durationMs: 9000, subtype: "success", isError: false, inboxEmptySeen: false, toolCalls: [], ...overrides };
}

// Antwort "[SILENT]" kommt im Normalfall mit einem gesehenen leeren Posteingang.
function fakeRunner(behaviour: (input: AgentRunInput) => Promise<string>, diagnostics?: (answer: string) => AgentDiagnostics) {
  const run = vi.fn(async (input: AgentRunInput) => {
    const answer = await behaviour(input);
    return { answer, diagnostics: diagnostics ? diagnostics(answer) : diag({ inboxEmptySeen: answer.includes("SILENT") || answer.includes("NO") }) };
  });
  const runner: AgentRunner = { run };
  return { runner, run };
}

function deps(runner: AgentRunner): DocumentFilingDeps {
  return {
    runner,
    skillsDir,
    workspaceParent: base,
    sweepDir: join(base, "shared-tmp"),
    baseEnv: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      DF_PYTHON: "/opt/df-venv/bin/python",
      DATABASE_URL: "postgres://geheim",
      CREDENTIAL_MASTER_KEY: "geheim",
      REDIS_URL: "redis://geheim",
    },
  };
}

const payload = {
  claudeCredential: "claude-subscription",
  gwsCredential: "gws-personal",
  slackCredential: "slack-ablage",
  model: "sonnet",
};

function workspaces(): string[] {
  return readdirSync(base).filter((n) => n !== "skills" && n !== "shared-tmp");
}

describe("fileDocuments", () => {
  it("sendet bei [SILENT] und leerem Posteingang nichts nach Slack", async () => {
    const { runner } = fakeRunner(async () => "[SILENT]");
    const { ctx, enqueue } = fakeCtx();
    await expect(fileDocuments(deps(runner), payload, ctx)).resolves.toMatchObject({ silent: true });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(["SILENT", "NO_REPLY", "NO REPLY"])("behandelt %s wie [SILENT]", async (answer) => {
    const { runner } = fakeRunner(async () => answer);
    const { ctx, enqueue } = fakeCtx();
    await expect(fileDocuments(deps(runner), payload, ctx)).resolves.toMatchObject({ silent: true });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("scheitert bei [SILENT], wenn im Lauf kein leerer Posteingang gemeldet wurde (#33)", async () => {
    const toolCalls = [{ tool: "Bash", input: '{"command":"df inbox"}', result: "ID\tNAME\nabc\tTest.pdf", isError: false }];
    const { runner } = fakeRunner(async () => "[SILENT]", () => diag({ inboxEmptySeen: false, toolCalls }));
    const { ctx, enqueue } = fakeCtx();
    const err = await fileDocuments(deps(runner), payload, ctx).catch((e) => e);
    expect((err as Error).message).toMatch(/\[SILENT\]/);
    expect((err as Error).message).toContain("df inbox");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("scheitert mit der Meldung des Agents, wenn er FEHLER: antwortet", async () => {
    const { runner } = fakeRunner(async () => "FEHLER: df: Google-Login abgelaufen");
    const { ctx, enqueue } = fakeCtx();
    await expect(fileDocuments(deps(runner), payload, ctx)).rejects.toThrow(/Google-Login abgelaufen/);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("legt die Diagnose ins Job-Ergebnis und ins Log", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { runner } = fakeRunner(async () => "[SILENT]");
    const result = await fileDocuments(deps(runner), payload, fakeCtx().ctx);
    expect(result).toMatchObject({ silent: true, diagnostics: { numTurns: 3, inboxEmptySeen: true } });
    const logged = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('"agent.run"'));
    expect(logged).toBeDefined();
    expect(logged).not.toContain("sk-ant-oat01-geheim");
    log.mockRestore();
  });

  it("verlangt im Prompt JSON statt Prosa (#35)", () => {
    for (const key of ['"filed"', '"left"', '"trashed"', '"newFolders"']) expect(DOCUMENT_FILING_PROMPT).toContain(key);
    expect(DOCUMENT_FILING_PROMPT).not.toContain("Tabelle mit Alt, Neu und Zielordner");
  });

  it("verlangt im Prompt [SILENT] nur bei leerem Posteingang und FEHLER: bei Werkzeugfehlern", () => {
    expect(DOCUMENT_FILING_PROMPT).toContain("(Posteingang ist leer)");
    expect(DOCUMENT_FILING_PROMPT).toContain("FEHLER:");
    expect(DOCUMENT_FILING_PROMPT).not.toContain("oder kein Dokument erfolgreich eingeordnet wurde");
  });

  it("räumt nach dem Lauf Dateien der Agent-UID aus dem geteilten /tmp", async () => {
    const runAs = { uid: process.getuid!(), gid: process.getgid!() };
    const shared = join(base, "shared-tmp");
    const { runner } = fakeRunner(async () => {
      writeFileSync(join(shared, "tree.txt"), "alter Baum");
      return "[SILENT]";
    });
    await fileDocuments({ ...deps(runner), runAs }, payload, fakeCtx().ctx);
    expect(readdirSync(shared)).toEqual([]);
  });

  it("räumt ohne fremde UID nichts aus dem geteilten /tmp", async () => {
    const shared = join(base, "shared-tmp");
    writeFileSync(join(shared, "fremd.txt"), "x");
    const { runner } = fakeRunner(async () => "[SILENT]");
    await fileDocuments(deps(runner), payload, fakeCtx().ctx);
    expect(readdirSync(shared)).toEqual(["fremd.txt"]);
  });

  it("rendert den JSON-Bericht als Block-Kit-Nachricht mit Header als Text (#35)", async () => {
    const json = JSON.stringify({
      filed: [{ old: "Gescannt_1.pdf", new: "2026-11-28 Rechnung.pdf", folder: "05 Finanzen" }],
      left: [],
      trashed: [],
      newFolders: [],
    });
    const { runner } = fakeRunner(async () => json);
    const { ctx, enqueue } = fakeCtx();
    const result = await fileDocuments({ ...deps(runner), now: () => new Date("2026-11-30T07:03:00Z") }, payload, ctx);
    const calls = enqueue.mock.calls as unknown as [string, { slackCredential: string; text: string; blocks: unknown[] }][];
    expect(calls[0]![0]).toBe("slack.post-message");
    expect(calls[0]![1].slackCredential).toBe("slack-ablage");
    expect(calls[0]![1].text).toBe("Ablage 30.11. · 1 abgelegt");
    expect(JSON.stringify(calls[0]![1].blocks)).toContain("2026-11-28 Rechnung.pdf");
    expect(result).toMatchObject({ silent: false, report: { filed: [{ new: "2026-11-28 Rechnung.pdf" }] } });
  });

  it("meldet einen unlesbaren Bericht knapp statt still (#35)", async () => {
    const { runner } = fakeRunner(async () => "| Alt | Neu | Zielordner |\n| a | b | c |");
    const { ctx, enqueue } = fakeCtx();
    const result = await fileDocuments({ ...deps(runner), now: () => new Date("2026-11-30T07:03:00Z") }, payload, ctx);
    const calls = enqueue.mock.calls as unknown as [string, { text: string }][];
    expect(calls[0]![1].text).toBe("Ablage 30.11. · Bericht nicht lesbar");
    expect(result).toMatchObject({ silent: false, unreadable: true });
  });

  it("gibt dem Agent den festen Prompt, das Zeitlimit und das Modell mit", async () => {
    const { runner, run } = fakeRunner(async () => "[SILENT]");
    await fileDocuments(deps(runner), payload, fakeCtx().ctx);
    const input = run.mock.calls[0]![0];
    expect(input.prompt).toContain(DOCUMENT_FILING_PROMPT);
    expect(input.timeoutMs).toBe(900_000);
    expect(input.model).toBe("sonnet");
  });

  it("nennt dem Agent den Pfad zu Skill und df", async () => {
    const { runner, run } = fakeRunner(async () => "[SILENT]");
    await fileDocuments(deps(runner), payload, fakeCtx().ctx);
    const input = run.mock.calls[0]![0];
    expect(input.prompt).toContain(join(input.env.HOME!, ".claude", "skills", "document-filing", "scripts", "df"));
  });

  it("gibt dem Agent nur die Env-Whitelist, keine App-Secrets des Workers", async () => {
    let seen: AgentRunInput | undefined;
    const { runner } = fakeRunner(async (input) => {
      seen = input;
      return "[SILENT]";
    });
    await fileDocuments(deps(runner), payload, fakeCtx().ctx);
    const env = seen!.env;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-geheim");
    expect(env.HOME).toBe(seen!.cwd.replace(/\/work$/, ""));
    expect(env.DF_GWS_CONFIG_DIR).toBe(join(env.HOME!, ".config", "gws-personal"));
    expect(env.TMPDIR?.startsWith(env.HOME!)).toBe(true);
    expect(env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");
    expect(env.DF_PYTHON).toBe("/opt/df-venv/bin/python");
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.CREDENTIAL_MASTER_KEY).toBeUndefined();
    expect(env.REDIS_URL).toBeUndefined();
  });

  it("legt die gws-Config im HOME des Laufs ab und räumt danach auf", async () => {
    let configSeen = "";
    const { runner } = fakeRunner(async (input) => {
      configSeen = readFileSync(join(input.env.DF_GWS_CONFIG_DIR!, "credentials.enc"), "utf8");
      return "[SILENT]";
    });
    await fileDocuments(deps(runner), payload, fakeCtx().ctx);
    expect(configSeen).toBe("verschluesselt");
    expect(workspaces()).toEqual([]);
  });

  it("räumt auch bei einem Fehler des Agents auf und reicht den Fehler weiter", async () => {
    let home = "";
    const { runner } = fakeRunner(async (input) => {
      home = input.env.HOME!;
      throw new Error("Agent abgebrochen");
    });
    const { ctx, enqueue } = fakeCtx();
    await expect(fileDocuments(deps(runner), payload, ctx)).rejects.toThrow("Agent abgebrochen");
    expect(existsSync(home)).toBe(false);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("lehnt ein Claude-Credential ohne token als nicht wiederholbar ab", async () => {
    const { runner, run } = fakeRunner(async () => "[SILENT]");
    const { ctx } = fakeCtx({ ...CREDENTIALS, "claude-subscription": {} });
    await expect(fileDocuments(deps(runner), payload, ctx)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(run).not.toHaveBeenCalled();
  });

  it("lehnt ein gws-Credential ohne files als nicht wiederholbar ab", async () => {
    const { runner, run } = fakeRunner(async () => "[SILENT]");
    const { ctx } = fakeCtx({ ...CREDENTIALS, "gws-personal": { configDir: "/x" } });
    await expect(fileDocuments(deps(runner), payload, ctx)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(run).not.toHaveBeenCalled();
    expect(workspaces()).toEqual([]);
  });

  it("nennt den Token nicht in der Fehlermeldung", async () => {
    const { runner } = fakeRunner(async () => "[SILENT]");
    const { ctx } = fakeCtx({ ...CREDENTIALS, "claude-subscription": { token: 42 } });
    const err = await fileDocuments(deps(runner), payload, ctx).catch((e) => e);
    expect((err as Error).message).not.toContain("42");
  });
});

describe("Job-Typ agents.document-filing", () => {
  const jobType = getJobType("agents.document-filing")!;

  it("liegt in der Queue agents, ohne Retry", () => {
    expect(jobType.queue).toBe("agents");
    expect(jobType.attempts ?? 1).toBe(1);
  });

  it("füllt die Credential-Namen und das Modell mit Defaults", () => {
    expect(jobType.payloadSchema.parse({})).toEqual(payload);
  });

  it("meldet ein endgültiges Scheitern als slack.post-message", async () => {
    const { ctx, enqueue } = fakeCtx();
    await jobType.onFinalFailure!(payload, new Error("kaputt"), ctx as never, { id: "42", attemptsMade: 1, opts: {} });
    expect(enqueue).toHaveBeenCalledWith(
      "slack.post-message",
      {
        slackCredential: "slack-ablage",
        text: "Ablage fehlgeschlagen",
        blocks: expect.arrayContaining([{ type: "section", text: { type: "mrkdwn", text: "kaputt" } }]),
      },
      { jobId: "document-filing-failed-42" },
    );
  });
});

describe("runAsFromEnv", () => {
  it("liefert nichts, wenn AGENT_RUN_UID fehlt", () => {
    expect(runAsFromEnv({})).toBeUndefined();
  });

  it("liest UID und GID, GID fällt auf die UID zurück", () => {
    expect(runAsFromEnv({ AGENT_RUN_UID: "10001", AGENT_RUN_GID: "10002" })).toEqual({ uid: 10001, gid: 10002 });
    expect(runAsFromEnv({ AGENT_RUN_UID: "10001" })).toEqual({ uid: 10001, gid: 10001 });
  });

  it.each(["0", "abc", "-1"])("lehnt AGENT_RUN_UID=%s ab", (uid) => {
    expect(() => runAsFromEnv({ AGENT_RUN_UID: uid })).toThrow(/AGENT_RUN_UID/);
  });
});

describe("fileDocuments mit fremder UID", () => {
  it("reicht runAs an Workspace und Runner durch", async () => {
    const runAs = { uid: process.getuid!(), gid: process.getgid!() };
    const { runner, run } = fakeRunner(async (input) => {
      expect(statSync(input.env.DF_GWS_CONFIG_DIR!).uid).toBe(runAs.uid);
      return "[SILENT]";
    });
    await fileDocuments({ ...deps(runner), runAs }, payload, fakeCtx().ctx);
    expect(run.mock.calls[0]![0].runAs).toEqual(runAs);
  });
});
