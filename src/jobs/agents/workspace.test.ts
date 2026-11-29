import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareWorkspace } from "./workspace.js";

let base: string;
let skillsDir: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "ws-test-"));
  skillsDir = join(base, "skills");
  mkdirSync(join(skillsDir, "document-filing"), { recursive: true });
  writeFileSync(join(skillsDir, "document-filing", "SKILL.md"), "# Skill");
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const files = {
  "client_secret.json": Buffer.from('{"installed":{}}').toString("base64"),
  ".encryption_key": Buffer.from("schluessel").toString("base64"),
};

describe("prepareWorkspace", () => {
  it("legt ein frisches HOME mit Arbeitsordner und TMPDIR an", async () => {
    const ws = await prepareWorkspace({ parentDir: base, skillsDir, skill: "document-filing", gwsFiles: files });
    expect(statSync(ws.home).isDirectory()).toBe(true);
    expect(statSync(ws.cwd).isDirectory()).toBe(true);
    expect(statSync(ws.tmpDir).isDirectory()).toBe(true);
    expect(ws.cwd.startsWith(ws.home)).toBe(true);
    await ws.cleanup();
  });

  it("schreibt die gws-Dateien dekodiert und nur für den Eigentümer lesbar", async () => {
    const ws = await prepareWorkspace({ parentDir: base, skillsDir, skill: "document-filing", gwsFiles: files });
    expect(ws.gwsConfigDir).toBe(join(ws.home, ".config", "gws-personal"));
    expect(readFileSync(join(ws.gwsConfigDir, "client_secret.json"), "utf8")).toBe('{"installed":{}}');
    expect(readFileSync(join(ws.gwsConfigDir, ".encryption_key"), "utf8")).toBe("schluessel");
    expect(statSync(join(ws.gwsConfigDir, ".encryption_key")).mode & 0o777).toBe(0o600);
    expect(statSync(ws.gwsConfigDir).mode & 0o777).toBe(0o700);
    await ws.cleanup();
  });

  it("verlinkt den Skill in ~/.claude/skills", async () => {
    const ws = await prepareWorkspace({ parentDir: base, skillsDir, skill: "document-filing", gwsFiles: files });
    expect(ws.skillDir).toBe(join(ws.home, ".claude", "skills", "document-filing"));
    expect(realpathSync(ws.skillDir)).toBe(realpathSync(join(skillsDir, "document-filing")));
    expect(readFileSync(join(ws.skillDir, "SKILL.md"), "utf8")).toBe("# Skill");
    await ws.cleanup();
  });

  it("räumt das HOME samt Credentials beim cleanup weg, das Skill-Original bleibt", async () => {
    const ws = await prepareWorkspace({ parentDir: base, skillsDir, skill: "document-filing", gwsFiles: files });
    await ws.cleanup();
    expect(existsSync(ws.home)).toBe(false);
    expect(existsSync(join(skillsDir, "document-filing", "SKILL.md"))).toBe(true);
  });

  it("lehnt Dateinamen mit Pfadanteilen ab und hinterlässt nichts", async () => {
    await expect(
      prepareWorkspace({ parentDir: base, skillsDir, skill: "document-filing", gwsFiles: { "../evil": "eA==" } }),
    ).rejects.toThrow(/Dateiname/);
    const left = (await import("node:fs")).readdirSync(base).filter((n) => n !== "skills");
    expect(left).toEqual([]);
  });

  it("scheitert, wenn der Skill fehlt", async () => {
    await expect(
      prepareWorkspace({ parentDir: base, skillsDir, skill: "gibt-es-nicht", gwsFiles: files }),
    ).rejects.toThrow(/Skill/);
  });
});
