import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AgentRunError,
  buildClaudeArgs,
  claudeCliRunner,
  parseClaudeResult,
  type AgentRunInput,
} from "./claude-cli.js";

describe("buildClaudeArgs", () => {
  const args = buildClaudeArgs("sonnet");

  it("läuft headless mit JSON-Ausgabe und dem gewünschten Modell", () => {
    expect(args).toContain("-p");
    expect(args.join(" ")).toContain("--output-format json");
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

describe("parseClaudeResult", () => {
  it("liefert den Ergebnistext eines erfolgreichen Laufs", () => {
    const out = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "  Bericht  " });
    expect(parseClaudeResult(out)).toBe("Bericht");
  });

  it("wirft bei is_error", () => {
    const out = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Credit balance too low" });
    expect(() => parseClaudeResult(out)).toThrow(AgentRunError);
    expect(() => parseClaudeResult(out)).toThrow(/Credit balance too low/);
  });

  it("wirft, wenn der Lauf am Turn-Limit oder sonstwie abbricht", () => {
    const out = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true });
    expect(() => parseClaudeResult(out)).toThrow(/error_max_turns/);
  });

  it("wirft bei leerem Ergebnis", () => {
    const out = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "  " });
    expect(() => parseClaudeResult(out)).toThrow(/keine Abschlussantwort/);
  });

  it("wirft bei Ausgabe, die kein JSON ist", () => {
    expect(() => parseClaudeResult("Invalid API key")).toThrow(AgentRunError);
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
      `read -r line; printf '{"type":"result","subtype":"success","is_error":false,"result":"%s|%s"}' "$line" "$MARKER"`,
    );
    await expect(claudeCliRunner(bin).run(input())).resolves.toBe("Hallo Agent|nur-das");
  });

  it("gibt dem Prozess nur die übergebene Umgebung", async () => {
    process.env.MQ_TEST_GEHEIM = "leak";
    const bin = fakeBinary(
      "env",
      `printf '{"type":"result","subtype":"success","is_error":false,"result":"[%s]"}' "$MQ_TEST_GEHEIM"`,
    );
    await expect(claudeCliRunner(bin).run(input())).resolves.toBe("[]");
    delete process.env.MQ_TEST_GEHEIM;
  });

  it("meldet einen Exit-Code ungleich 0 mit stderr", async () => {
    const bin = fakeBinary("fail", `echo "Invalid token" >&2; exit 3`);
    await expect(claudeCliRunner(bin).run(input())).rejects.toThrow(/Code 3: Invalid token/);
  });

  it("meldet is_error aus dem JSON auch bei Exit-Code 1", async () => {
    const bin = fakeBinary("iserror", `printf '{"type":"result","subtype":"success","is_error":true,"result":"Limit erreicht"}'; exit 1`);
    await expect(claudeCliRunner(bin).run(input())).rejects.toThrow(/Limit erreicht/);
  });

  it("bricht beim Zeitlimit hart ab", async () => {
    const bin = fakeBinary("slow", `sleep 10`);
    await expect(claudeCliRunner(bin).run(input({ timeoutMs: 200 }))).rejects.toThrow(/Zeitlimit/);
  });

  it("meldet ein fehlendes Binary", async () => {
    await expect(claudeCliRunner(join(dir, "gibt-es-nicht")).run(input())).rejects.toThrow(/nicht gestartet/);
  });
});
