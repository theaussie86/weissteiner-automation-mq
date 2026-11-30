// Frisches temporäres HOME pro Agent-Lauf (ADR-0012): gws-Config aus dem Credential,
// Skill als Symlink aufs read-only Original im Image, eigener Arbeitsordner und TMPDIR.
// cleanup entfernt alles, damit keine Credentials zwischen Läufen auf der Platte liegen.

import { access, chmod, chown, lchown, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const FILE_NAME = /^[A-Za-z0-9._-]+$/;

export interface WorkspaceOptions {
  /** Ort, unter dem das HOME angelegt wird (z.B. os.tmpdir()). */
  parentDir: string;
  /** Verzeichnis mit den Skills im Image. */
  skillsDir: string;
  skill: string;
  /** Dateiname => Inhalt als base64 (Credential gws-personal). */
  gwsFiles: Record<string, string>;
  /** Eigentümer aller angelegten Pfade, wenn der Agent unter fremder UID läuft. */
  owner?: { uid: number; gid: number } | undefined;
}

export interface Workspace {
  home: string;
  cwd: string;
  tmpDir: string;
  gwsConfigDir: string;
  skillDir: string;
  cleanup: () => Promise<void>;
}

export async function prepareWorkspace(opts: WorkspaceOptions): Promise<Workspace> {
  for (const name of Object.keys(opts.gwsFiles)) {
    if (!FILE_NAME.test(name) || name === "." || name === "..") {
      throw new Error(`Ungültiger Dateiname im gws-Credential: ${name}`);
    }
  }
  const skillSource = join(opts.skillsDir, opts.skill);
  try {
    await access(join(skillSource, "SKILL.md"));
  } catch {
    throw new Error(`Skill nicht gefunden: ${opts.skill} (in ${opts.skillsDir})`);
  }

  const home = await mkdtemp(join(opts.parentDir, "agent-run-"));
  const cleanup = () => rm(home, { recursive: true, force: true });
  try {
    await chmod(home, 0o700);
    const cwd = join(home, "work");
    const tmpDir = join(home, "tmp");
    const gwsConfigDir = join(home, ".config", "gws-personal");
    const skillsHome = join(home, ".claude", "skills");
    await mkdir(cwd);
    await mkdir(tmpDir);
    await mkdir(gwsConfigDir, { recursive: true, mode: 0o700 });
    await chmod(gwsConfigDir, 0o700);
    for (const [name, content] of Object.entries(opts.gwsFiles)) {
      await writeFile(join(gwsConfigDir, name), Buffer.from(content, "base64"), { mode: 0o600 });
    }
    await mkdir(skillsHome, { recursive: true });
    const skillDir = join(skillsHome, opts.skill);
    await symlink(skillSource, skillDir, "dir");
    if (opts.owner) {
      const { uid, gid } = opts.owner;
      for (const dir of [home, cwd, tmpDir, join(home, ".config"), gwsConfigDir, join(home, ".claude"), skillsHome]) {
        await chown(dir, uid, gid);
      }
      for (const name of Object.keys(opts.gwsFiles)) await chown(join(gwsConfigDir, name), uid, gid);
      await lchown(skillDir, uid, gid);
    }
    return { home, cwd, tmpDir, gwsConfigDir, skillDir, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

// Entfernt alle Einträge direkt unter dir, die uid gehören: was der Agent außerhalb seines
// HOME (typisch /tmp) hinterlassen hat. Fehler einzelner Einträge brechen nichts.
export async function sweepOwnedBy(dir: string, uid: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if ((await lstat(path)).uid === uid) await rm(path, { recursive: true, force: true });
    } catch {
      // Schon weg oder nicht zugreifbar.
    }
  }
}
