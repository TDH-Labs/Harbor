/**
 * backup.ts — Harbor Server backup/restore with manifest verification.
 *
 * Backs up control.db (SQLite VACUUM INTO when possible), tenants/ and packs/
 * under the server data dir. Manifest carries sha256 for every file; restore
 * verifies before copying and refuses to overwrite a non-empty target unless
 * explicitly forced.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

import { closeDbsUnder, openDb } from "./db.ts";

export interface BackupManifest {
  format: "harbor-backup/v1";
  createdAt: string;
  sourceDataDir: string;
  files: Array<{ path: string; bytes: number; sha256: string }>;
  hmac?: string;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function listFiles(root: string, dir = root): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name.endsWith("-wal") || name.endsWith("-shm")) continue;
    const path = join(dir, name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw new Error(`symlink not allowed in backup source: ${path}`);
    if (st.isDirectory()) out.push(...listFiles(root, path));
    else if (st.isFile()) out.push(relative(root, path));
  }
  return out.sort();
}

function copyTree(src: string, dst: string): void {
  if (!existsSync(src)) return;
  const walk = (from: string, to: string): void => {
    const st = lstatSync(from);
    if (st.isSymbolicLink()) throw new Error(`symlink not allowed in backup source: ${from}`);
    if (st.isDirectory()) {
      mkdirSync(to, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(from)) {
        if (name.endsWith("-wal") || name.endsWith("-shm")) continue;
        walk(join(from, name), join(to, name));
      }
      return;
    }
    if (!st.isFile()) return;
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    if (from.endsWith(".db")) {
      try {
        const db = openDb(from, () => {}).db;
        db.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`);
        chmodSync(to, 0o600);
        return;
      } catch { /* fall through to file copy */ }
    }
    cpSync(from, to);
    chmodSync(to, 0o600);
  };
  walk(src, dst);
}

export function createBackup(dataDir: string, outDir: string): BackupManifest {
  const source = resolve(dataDir);
  const out = resolve(outDir);
  if (!existsSync(source)) throw new Error(`data dir does not exist: ${source}`);
  if (out === source || out.startsWith(source + sep)) throw new Error("backup output must not be inside data dir");
  if (existsSync(out) && readdirSync(out).length > 0) throw new Error(`backup output is not empty: ${out}`);
  mkdirSync(out, { recursive: true, mode: 0o700 }); chmodSync(out, 0o700);

  const controlDb = join(source, "control.db");
  if (existsSync(controlDb)) {
    const target = join(out, "control.db");
    try {
      const db = openDb(controlDb, () => {}).db;
      db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    } catch {
      cpSync(controlDb, target);
    }
  }
  copyTree(join(source, "tenants"), join(out, "tenants"));
  copyTree(join(source, "packs"), join(out, "packs"));

  const files = listFiles(out).map((path) => ({
    path,
    bytes: statSync(join(out, path)).size,
    sha256: sha256File(join(out, path)),
  }));
  const manifest: BackupManifest = {
    format: "harbor-backup/v1",
    createdAt: new Date().toISOString(),
    sourceDataDir: source,
    files,
  };
  const hmacKey = process.env.HARBOR_BACKUP_HMAC_KEY;
  if (hmacKey) manifest.hmac = createHmac("sha256", hmacKey).update(JSON.stringify(manifest.files)).digest("hex");
  writeFileSync(join(out, "backup-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
  return manifest;
}

export function verifyBackup(backupDir: string): { ok: boolean; manifest: BackupManifest; issues: string[] } {
  const root = resolve(backupDir);
  const manifestPath = join(root, "backup-manifest.json");
  if (!existsSync(manifestPath)) throw new Error(`missing backup-manifest.json in ${root}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as BackupManifest;
  if (manifest.format !== "harbor-backup/v1") throw new Error(`unsupported backup format: ${manifest.format}`);
  const issues: string[] = [];
  if (!Array.isArray(manifest.files)) throw new Error("backup manifest files must be a list");
  const seen = new Set<string>();
  for (const file of manifest.files) {
    if (typeof file.path !== "string" || typeof file.bytes !== "number" || typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      issues.push(`invalid manifest entry: ${JSON.stringify(file)}`); continue;
    }
    if (seen.has(file.path)) issues.push(`duplicate path: ${file.path}`);
    seen.add(file.path);
    if (!(file.path === "control.db" || file.path.startsWith("tenants/") || file.path.startsWith("packs/")) || file.path.split("/").some((x)=>x===".."||x==="."||!x)) {
      issues.push(`unsafe path: ${file.path}`);
      continue;
    }
    let cur = root; let symlink = false;
    for (const part of file.path.split("/")) {
      cur = join(cur, part);
      if (existsSync(cur) && lstatSync(cur).isSymbolicLink()) { symlink = true; break; }
    }
    const path = join(root, file.path);
    if (symlink) issues.push(`symlink not allowed: ${file.path}`);
    else if (!existsSync(path)) issues.push(`missing: ${file.path}`);
    else if (statSync(path).size !== file.bytes || sha256File(path) !== file.sha256) issues.push(`hash mismatch: ${file.path}`);
  }
  if (manifest.hmac) {
    const key = process.env.HARBOR_BACKUP_HMAC_KEY;
    if (!key) issues.push("backup manifest is HMAC-signed; set HARBOR_BACKUP_HMAC_KEY to verify");
    else {
      const expected = createHmac("sha256", key).update(JSON.stringify(manifest.files)).digest("hex");
      if (expected.length !== manifest.hmac.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(manifest.hmac))) issues.push("backup manifest HMAC mismatch");
    }
  }
  return { ok: issues.length === 0, manifest, issues };
}

export function restoreBackup(backupDir: string, dataDir: string, options: { force?: boolean } = {}): BackupManifest {
  const verified = verifyBackup(backupDir);
  if (!verified.ok) throw new Error(`backup verification failed: ${verified.issues.join("; ")}`);
  const target = resolve(dataDir);
  const backup = resolve(backupDir);
  if (target === sep || target === homedir() || target === backup || target.startsWith(backup + sep) || backup.startsWith(target + sep)) {
    throw new Error(`refusing dangerous restore target: ${target}`);
  }
  const targetNonEmpty = existsSync(target) && readdirSync(target).length > 0;
  if (targetNonEmpty && !options.force) throw new Error(`restore target is not empty: ${target} (pass force to overwrite)`);
  if (targetNonEmpty && options.force && !existsSync(join(target, "control.db"))) {
    throw new Error(`refusing force restore over non-Harbor directory (no control.db): ${target}`);
  }
  closeDbsUnder(target);
  const staging = `${target}.restore-${process.pid}-${Date.now()}`;
  const old = `${target}.old-${process.pid}-${Date.now()}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    for (const file of verified.manifest.files) {
      const dst = join(staging, file.path);
      mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
      cpSync(join(backup, file.path), dst);
      chmodSync(dst, 0o600);
    }
    if (existsSync(target)) renameSync(target, old);
    try { renameSync(staging, target); }
    catch (err) { if (existsSync(old)) renameSync(old, target); throw err; }
    if (existsSync(old)) rmSync(old, { recursive: true, force: true });
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  return verified.manifest;
}
