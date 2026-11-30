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

export interface AgentRunner {
  /** Liefert die finale Antwort des Agents oder wirft AgentRunError. */
  run(input: AgentRunInput): Promise<string>;
}

export class AgentRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentRunError";
  }
}

export function buildClaudeArgs(model: string): string[] {
  return [
    "-p",
    "--output-format",
    "json",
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

interface ClaudeJsonResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
}

export function parseClaudeResult(stdout: string): string {
  let parsed: ClaudeJsonResult;
  try {
    parsed = JSON.parse(stdout) as ClaudeJsonResult;
  } catch {
    throw new AgentRunError(`Claude lieferte kein JSON: ${stdout.trim().slice(0, 300)}`);
  }
  if (parsed.is_error || (parsed.subtype && parsed.subtype !== "success")) {
    const detail = parsed.result?.trim() || parsed.subtype || "unbekannt";
    throw new AgentRunError(`Claude-Lauf fehlgeschlagen (${parsed.subtype ?? "error"}): ${detail.slice(0, 500)}`);
  }
  const result = parsed.result?.trim() ?? "";
  if (!result) throw new AgentRunError("Claude lieferte keine Abschlussantwort");
  return result;
}

const OUTPUT_LIMIT = 5 * 1024 * 1024;

// Adapter: startet die CLI, schickt den Prompt über stdin und beendet den Prozess beim
// Zeitlimit hart. stderr geht gekürzt in die Fehlermeldung (Log, Archiv, Slack); Claude
// schreibt dort keine Tokens hin.
export function claudeCliRunner(binary = "claude"): AgentRunner {
  return {
    run: (input) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(binary, buildClaudeArgs(input.model), {
          cwd: input.cwd,
          env: input.env,
          stdio: ["pipe", "pipe", "pipe"],
          // Eigene Prozessgruppe: beim Zeitlimit stirbt auch alles, was der Agent per
          // Bash-Tool gestartet hat. Sonst hielten Enkelprozesse die Pipes offen.
          detached: true,
          ...(input.runAs ? { uid: input.runAs.uid, gid: input.runAs.gid } : {}),
        });
        let stdout = "";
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
        child.stdout.on("data", (d: Buffer) => {
          if (stdout.length < OUTPUT_LIMIT) stdout += d.toString("utf8");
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
          if (code !== 0) {
            // Bei is_error endet die CLI ebenfalls mit Code 1, der Grund steht dann im JSON.
            try {
              parseClaudeResult(stdout);
            } catch (err) {
              if (err instanceof AgentRunError && !err.message.startsWith("Claude lieferte kein JSON")) {
                reject(err);
                return;
              }
            }
            reject(new AgentRunError(`Claude endete mit Code ${code}: ${(stderr || stdout).trim().slice(-500)}`));
            return;
          }
          try {
            resolve(parseClaudeResult(stdout));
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
