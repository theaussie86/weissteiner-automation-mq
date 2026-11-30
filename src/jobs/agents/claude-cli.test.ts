import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AgentRunError,
  buildClaudeArgs,
  claudeCliRunner,
  parseClaudeStream,
  type AgentRunInput,
} from "./claude-cli.js";

describe("buildClaudeArgs", () => {
  const args = buildClaudeArgs("sonnet");

  it("läuft headless mit stream-json, damit jeder Schritt für die Diagnose sichtbar ist", () => {
    expect(args).toContain("-p");
    expect(args.join(" ")).toContain("--output-format stream-json");
    expect(args).toContain("--verbose");
    expect(args.join(" ")).toContain("--model sonnet");
  });

  it("fragt nie nach Rechten, speichert keine Session und lädt keine MCP-Server", () => {
    expect(args.join(" ")).toContain("--permission-mode bypassPermissions");
    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--strict-mcp-config");
  });

  it("sperrt Web-Werkzeuge", () => {
    const i = args.indexOf("--disallowedTools");
    expect(i).toBeGreaterThan(-1);
    expect(args.slice(i + 1)).toEqual(expect.arrayContaining(["WebFetch", "WebSearch"]));
  });

  it("nutzt nicht --bare (das verträgt kein Abo-Token)", () => {
    expect(args).not.toContain("--bare");
  });
});

// Baut eine stream-json-Ausgabe wie die echte CLI: init, Tool-Aufrufe mit Ergebnissen, result.
function stream(
  steps: { tool: string; input: unknown; result: unknown; isError?: boolean }[],
  final: Record<string, unknown>,
): string {
  const lines: unknown[] = [{ type: "system", subtype: "init", skills: ["document-filing"] }];
  steps.forEach((s, i) => {
    lines.push({ type: "assistant", message: { content: [{ type: "tool_use", id: `t${i}`, name: s.tool, input: s.input }] } });
    lines.push({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: s.result, is_error: s.isError ?? false }] },
    });
  });
  lines.push({ type: "result", subtype: "success", is_error: false, num_turns: steps.length + 1, duration_ms: 4200, ...final });
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

describe("parseClaudeStream", () => {
  it("liefert Antwort und Diagnose eines erfolgreichen Laufs", () => {
    const out = stream([{ tool: "Bash", input: { command: "df inbox" }, result: "ID\tNAME\nabc\tScan.pdf" }], {
      result: "  Bericht  ",
    });
    const { answer, diagnostics } = parseClaudeStream(out);
    expect(answer).toBe("Bericht");
    expect(diagnostics).toMatchObject({ numTurns: 2, durationMs: 4200, subtype: "success", isError: false });
    expect(diagnostics.toolCalls).toEqual([
      { tool: "Bash", input: '{"command":"df inbox"}', result: "ID\tNAME\nabc\tScan.pdf", isError: false },
    ]);
    expect(diagnostics.inboxEmptySeen).toBe(false);
  });

  it("erkennt einen leeren Posteingang auch tief in einer langen Tool-Ausgabe", () => {
    const out = stream(
      [{ tool: "Bash", input: { command: "df tree; df inbox" }, result: [{ type: "text", text: "x".repeat(5000) + "\n(Posteingang ist leer)" }] }],
      { result: "[SILENT]" },
    );
    const { diagnostics } = parseClaudeStream(out);
    expect(diagnostics.inboxEmptySeen).toBe(true);
    expect(diagnostics.toolCalls[0]!.result.length).toBeLessThanOrEqual(400);
  });

  it("kürzt Eingaben und Ergebnisse und behält nur die letzten Schritte", () => {
    const steps = Array.from({ length: 50 }, (_, i) => ({ tool: "Bash", input: { command: `c${i} ${"y".repeat(500)}` }, result: "z".repeat(2000) }));
    const { diagnostics } = parseClaudeStream(stream(steps, { result: "ok" }));
    expect(diagnostics.toolCalls.length).toBe(30);
    expect(diagnostics.toolCalls.at(-1)!.input).toContain("c49");
    expect(diagnostics.toolCalls[0]!.input.length).toBeLessThanOrEqual(250);
    expect(diagnostics.toolCalls[0]!.result.length).toBeLessThanOrEqual(400);
  });

  it("schwärzt Geheimnisse in Diagnose und Antwort", () => {
    const out = stream([{ tool: "Bash", input: { command: "env" }, result: "CLAUDE_CODE_OAUTH_TOKEN=sk-geheim" }], {
      result: "Token sk-geheim",
    });
    const { answer, diagnostics } = parseClaudeStream(out, ["sk-geheim"]);
    expect(JSON.stringify(diagnostics)).not.toContain("sk-geheim");
    expect(answer).not.toContain("sk-geheim");
    expect(answer).toContain("***");
  });

  it("markiert Tool-Fehler", () => {
    const out = stream([{ tool: "Bash", input: { command: "df inbox" }, result: "df: Drive-Abfrage fehlgeschlagen", isError: true }], {
      result: "FEHLER: df",
    });
    expect(parseClaudeStream(out).diagnostics.toolCalls[0]!.isError).toBe(true);
  });

  it("wirft bei is_error, mit Diagnose am Fehler", () => {
    const out = stream([], { is_error: true, result: "Credit balance too low" });
    const err = (() => {
      try {
        parseClaudeStream(out);
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(AgentRunError);
    expect((err as AgentRunError).message).toMatch(/Credit balance too low/);
    expect((err as AgentRunError).diagnostics?.numTurns).toBe(1);
  });

  it("wirft, wenn der Lauf am Turn-Limit oder sonstwie abbricht", () => {
    const out = stream([], { subtype: "error_max_turns", is_error: true });
    expect(() => parseClaudeStream(out)).toThrow(/error_max_turns/);
  });

  it("wirft bei leerem Ergebnis", () => {
    expect(() => parseClaudeStream(stream([], { result: "  " }))).toThrow(/keine Abschlussantwort/);
  });

  it("wirft, wenn keine result-Zeile kommt", () => {
    expect(() => parseClaudeStream("Invalid API key")).toThrow(AgentRunError);
  });
});

describe("claudeCliRunner (gegen ein Fake-Binary)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-fake-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function fakeBinary(name: string, script: string): string {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${script}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  const input = (overrides: Partial<AgentRunInput> = {}): AgentRunInput => ({
    prompt: "Hallo Agent",
    cwd: tmpdir(),
    env: { PATH: "/usr/bin:/bin", MARKER: "nur-das" },
    timeoutMs: 5_000,
    model: "sonnet",
    ...overrides,
  });

  it("schickt den Prompt über stdin und liefert das result-Feld", async () => {
    const bin = fakeBinary(
      "ok",
      `read -r line; printf '{"type":"system","subtype":"init"}\\n{"type":"result","subtype":"success","is_error":false,"result":"%s|%s"}\\n' "$line" "$MARKER"`,
    );
    await expect(claudeCliRunner(bin).run(input())).resolves.toMatchObject({ answer: "Hallo Agent|nur-das" });
  });

  it("gibt dem Prozess nur die übergebene Umgebung", async () => {
    process.env.MQ_TEST_GEHEIM = "leak";
    const bin = fakeBinary(
      "env",
      `printf '{"type":"result","subtype":"success","is_error":false,"result":"[%s]"}\\n' "$MQ_TEST_GEHEIM"`,
    );
    await expect(claudeCliRunner(bin).run(input())).resolves.toMatchObject({ answer: "[]" });
    delete process.env.MQ_TEST_GEHEIM;
  });

  it("meldet einen Exit-Code ungleich 0 mit stderr", async () => {
    const bin = fakeBinary("fail", `echo "Invalid token" >&2; exit 3`);
    await expect(claudeCliRunner(bin).run(input())).rejects.toThrow(/Code 3: Invalid token/);
  });

  it("meldet is_error aus dem JSON auch bei Exit-Code 1", async () => {
    const bin = fakeBinary("iserror", `printf '{"type":"result","subtype":"success","is_error":true,"result":"Limit erreicht"}\\n'; exit 1`);
    await expect(claudeCliRunner(bin).run(input())).rejects.toThrow(/Limit erreicht/);
  });

  it("bricht beim Zeitlimit hart ab", async () => {
    const bin = fakeBinary("slow", `sleep 10`);
    await expect(claudeCliRunner(bin).run(input({ timeoutMs: 200 }))).rejects.toThrow(/Zeitlimit/);
  });

  it("schwärzt den Token aus der Umgebung in der Antwort", async () => {
    const bin = fakeBinary(
      "leak",
      `printf '{"type":"result","subtype":"success","is_error":false,"result":"%s"}\\n' "$CLAUDE_CODE_OAUTH_TOKEN"`,
    );
    const env = { PATH: "/usr/bin:/bin", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-geheim" };
    const { answer } = await claudeCliRunner(bin).run(input({ env }));
    expect(answer).not.toContain("geheim");
  });

  it("meldet ein fehlendes Binary", async () => {
    await expect(claudeCliRunner(join(dir, "gibt-es-nicht")).run(input())).rejects.toThrow(/nicht gestartet/);
  });
});
