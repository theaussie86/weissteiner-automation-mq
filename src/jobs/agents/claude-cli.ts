// Seam für einen Agent-Lauf (ADR-0012). Job-Code kennt nur AgentRunner; der Adapter
// darunter startet Claude Code headless (`claude -p`) als Kindprozess im agent-worker.
// Auth läuft über CLAUDE_CODE_OAUTH_TOKEN (Abo-Token aus `claude setup-token`), das der
// Job pro Lauf in die Env-Whitelist legt. Deshalb kein --bare: der Modus akzeptiert nur
// ANTHROPIC_API_KEY.

import { spawn } from "node:child_process";

export interface AgentRunInput {
  prompt: string;
  /** Arbeitsordner des Laufs (im temporären HOME). */
  cwd: string;
  /** Vollständige Umgebung des Kindprozesses, nichts wird vom Worker geerbt. */
  env: Record<string, string>;
  timeoutMs: number;
  model: string;
  /**
   * Fremde UID/GID für den Agent-Prozess (ADR-0012). Damit kann der Agent die Umgebung des
   * Workers (/proc/<pid>/environ mit CREDENTIAL_MASTER_KEY, DATABASE_URL) nicht lesen.
   */
  runAs?: { uid: number; gid: number } | undefined;
}

/** Ein Tool-Aufruf des Agents, gekürzt und geschwärzt (Issue #33). */
export interface AgentToolCall {
  tool: string;
  input: string;
  result: string;
  isError: boolean;
}

/** Was ein Lauf ohne Secrets über sich verrät: für Job-Ergebnis und Worker-Log. */
export interface AgentDiagnostics {
  numTurns: number | null;
  durationMs: number | null;
  subtype: string | null;
  isError: boolean;
  /** Hat irgendein Tool-Ergebnis "(Posteingang ist leer)" geliefert (df inbox)? Ungekürzt geprüft. */
  inboxEmptySeen: boolean;
  /** Die letzten MAX_TOOL_CALLS Aufrufe. */
  toolCalls: AgentToolCall[];
}

export interface AgentRunResult {
  answer: string;
  diagnostics: AgentDiagnostics;
}

export interface AgentRunner {
  /** Liefert die finale Antwort samt Diagnose oder wirft AgentRunError. */
  run(input: AgentRunInput): Promise<AgentRunResult>;
}

export class AgentRunError extends Error {
  readonly diagnostics: AgentDiagnostics | undefined;
  constructor(message: string, diagnostics?: AgentDiagnostics) {
    super(message);
    this.name = "AgentRunError";
    this.diagnostics = diagnostics;
  }
}

export const INBOX_EMPTY_MARKER = "(Posteingang ist leer)";
const MAX_TOOL_CALLS = 30;
const INPUT_MAX = 240;
const RESULT_MAX = 400;
// Variablen, deren Werte nie in Diagnose, Antwort oder Fehlermeldung landen dürfen.
const SECRET_ENV = ["CLAUDE_CODE_OAUTH_TOKEN"] as const;

export function buildClaudeArgs(model: string): string[] {
  return [
    "-p",
    // stream-json statt json: jeder Tool-Aufruf und sein Ergebnis ist sichtbar (Diagnose, #33).
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    model,
    // Der Container ist die Sandbox (ADR-0012): keine Rückfragen, kein Mensch am Terminal.
    "--permission-mode",
    "bypassPermissions",
    "--no-session-persistence",
    "--strict-mcp-config",
    // Variadisch, muss daher am Ende stehen. Der Prompt kommt über stdin.
    "--disallowedTools",
    "WebFetch",
    "WebSearch",
  ];
}

function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join("***");
  return out;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "[" + String((c as { type?: unknown })?.type ?? "?") + "]"))
      .join("\n");
  }
  return content === undefined ? "" : JSON.stringify(content);
}

interface StreamEvent {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  num_turns?: number;
  duration_ms?: number;
  message?: { content?: unknown };
}

export interface StreamParser {
  /** Eine vollständige Zeile der stream-json-Ausgabe. */
  line(line: string): void;
  /** Antwort und Diagnose; wirft AgentRunError bei Fehler oder fehlendem result. */
  finish(): AgentRunResult;
}

// Liest die stream-json-Ausgabe der CLI zeilenweise: eine JSON-Zeile pro Ereignis, am Ende
// "result". Zeilenweise, weil Tool-Ergebnisse mit Seitenbildern mehrere MB groß sind und
// nichts davon über den Lauf hinaus im Speicher bleiben soll.
export function createStreamParser(secrets: readonly string[] = []): StreamParser {
  const calls = new Map<string, AgentToolCall>();
  const order: string[] = [];
  let inboxEmptySeen = false;
  let final: StreamEvent | undefined;
  let rawTail = "";
  return {
    line(line) {
      if (!line.trim()) return;
      let ev: StreamEvent;
      try {
        ev = JSON.parse(line) as StreamEvent;
      } catch {
        rawTail = (rawTail + line + "\n").slice(-1000);
        return;
      }
      const content = Array.isArray(ev.message?.content) ? (ev.message!.content as Record<string, unknown>[]) : [];
      if (ev.type === "assistant") {
        for (const c of content) {
          if (c.type !== "tool_use") continue;
          const id = String(c.id);
          calls.set(id, { tool: String(c.name), input: clip(redact(JSON.stringify(c.input ?? {}), secrets), INPUT_MAX), result: "", isError: false });
          order.push(id);
          // Nur die letzten Aufrufe behalten.
          if (order.length > MAX_TOOL_CALLS) calls.delete(order.shift()!);
        }
      } else if (ev.type === "user") {
        for (const c of content) {
          if (c.type !== "tool_result") continue;
          const text = toolResultText(c.content);
          if (text.includes(INBOX_EMPTY_MARKER)) inboxEmptySeen = true;
          const call = calls.get(String(c.tool_use_id));
          if (call) {
            call.result = clip(redact(text, secrets), RESULT_MAX);
            call.isError = c.is_error === true;
          }
        }
      } else if (ev.type === "result") {
        final = ev;
      }
    },
    finish() {
      const diagnostics: AgentDiagnostics = {
        numTurns: final?.num_turns ?? null,
        durationMs: final?.duration_ms ?? null,
        subtype: final?.subtype ?? null,
        isError: final?.is_error === true,
        inboxEmptySeen,
        toolCalls: order.map((id) => calls.get(id)!),
      };
      if (!final) {
        throw new AgentRunError(`Claude lieferte kein Ergebnis: ${clip(redact(rawTail.trim(), secrets), 300)}`, diagnostics);
      }
      if (final.is_error || (final.subtype && final.subtype !== "success")) {
        const detail = redact(final.result?.trim() || final.subtype || "unbekannt", secrets);
        throw new AgentRunError(`Claude-Lauf fehlgeschlagen (${final.subtype ?? "error"}): ${clip(detail, 500)}`, diagnostics);
      }
      const answer = redact(final.result?.trim() ?? "", secrets);
      if (!answer) throw new AgentRunError("Claude lieferte keine Abschlussantwort", diagnostics);
      return { answer, diagnostics };
    },
  };
}

export function parseClaudeStream(stdout: string, secrets: readonly string[] = []): AgentRunResult {
  const parser = createStreamParser(secrets);
  for (const line of stdout.split("\n")) parser.line(line);
  return parser.finish();
}

// Adapter: startet die CLI, schickt den Prompt über stdin und beendet den Prozess beim
// Zeitlimit hart. stderr geht gekürzt in die Fehlermeldung (Log, Archiv, Slack); Claude
// schreibt dort keine Tokens hin.
export function claudeCliRunner(binary = "claude"): AgentRunner {
  return {
    run: (input) =>
      new Promise<AgentRunResult>((resolve, reject) => {
        const secrets = SECRET_ENV.map((k) => input.env[k]).filter((v): v is string => Boolean(v));
        const child = spawn(binary, buildClaudeArgs(input.model), {
          cwd: input.cwd,
          env: input.env,
          stdio: ["pipe", "pipe", "pipe"],
          // Eigene Prozessgruppe: beim Zeitlimit stirbt auch alles, was der Agent per
          // Bash-Tool gestartet hat. Sonst hielten Enkelprozesse die Pipes offen.
          detached: true,
          ...(input.runAs ? { uid: input.runAs.uid, gid: input.runAs.gid } : {}),
        });
        const parser = createStreamParser(secrets);
        let pending = "";
        let stderr = "";
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn();
        };
        const timer = setTimeout(() => {
          try {
            if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
          finish(() => reject(new AgentRunError(`Zeitlimit von ${Math.round(input.timeoutMs / 1000)} s überschritten`)));
        }, input.timeoutMs);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          pending += chunk;
          let nl: number;
          while ((nl = pending.indexOf("\n")) >= 0) {
            parser.line(pending.slice(0, nl));
            pending = pending.slice(nl + 1);
          }
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr = (stderr + d.toString("utf8")).slice(-4000);
        });
        child.on("error", (err) => {
          finish(() => reject(new AgentRunError(`Claude konnte nicht gestartet werden: ${err.message}`)));
        });
        child.on("close", (code) => finish(() => {
          // Hängengebliebene Hintergrundprozesse des Laufs mit abräumen.
          try {
            if (child.pid) process.kill(-child.pid, "SIGKILL");
          } catch {
            // Gruppe schon leer.
          }
          if (pending) parser.line(pending);
          let outcome: AgentRunResult | undefined;
          let failure: unknown;
          try {
            outcome = parser.finish();
          } catch (err) {
            failure = err;
          }
          if (code !== 0) {
            // Bei is_error endet die CLI ebenfalls mit Code 1, der Grund steht dann im result.
            if (failure instanceof AgentRunError && !failure.message.startsWith("Claude lieferte kein Ergebnis")) {
              reject(failure);
              return;
            }
            const diagnostics = failure instanceof AgentRunError ? failure.diagnostics : outcome?.diagnostics;
            reject(new AgentRunError(`Claude endete mit Code ${code}: ${redact(stderr.trim(), secrets).slice(-500)}`, diagnostics));
            return;
          }
          try {
            if (failure) throw failure;
            resolve(outcome!);
          } catch (err) {
            reject(err);
          }
        }));
        // Ein früh beendeter Prozess darf kein EPIPE-Crash im Worker auslösen.
        child.stdin.on("error", () => {});
        child.stdin.end(input.prompt);
      }),
  };
}
