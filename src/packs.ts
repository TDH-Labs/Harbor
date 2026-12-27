/**
 * packs.ts — governed workflow packs: manifest, provenance gate, entitlement
 * filtering and contract-first search.
 *
 * A pack is the commercial unit. The shared skill library is not: unknown
 * provenance fails commercial validation, and search filters by entitlement
 * BEFORE ranking so unentitled names/descriptions cannot leak.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { contractSummary, readContract, type SkillContract } from "./contracts.ts";

export interface PackSkillRef {
  id: string;
  path: string;
  version?: string;
}
export interface PackManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  owner: string;
  license: string;
  source?: string;
  notices?: string[];
  clientConfidential?: boolean;
  skills: PackSkillRef[];
}
export interface PackIssue {
  field: string;
  message: string;
}

const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const COMMERCIAL_LICENSE_RE = /^(MIT|Apache-2.0|BSD-2-Clause|BSD-3-Clause|ISC|CC0-1.0|Harbor-owned|Client-owned)$/;

export function validatePackManifest(raw: unknown, options: { commercial?: boolean } = {}): {
  manifest: PackManifest | null;
  issues: PackIssue[];
} {
  const issues: PackIssue[] = [];
  const issue = (field: string, message: string) => issues.push({ field, message });
  if (!raw || typeof raw !== "object") return { manifest: null, issues: [{ field: "pack.json", message: "manifest must be an object" }] };
  const r = raw as Record<string, unknown>;
  const s = (k: string) => (typeof r[k] === "string" ? (r[k] as string).trim() : "");
  const manifest: PackManifest = {
    id: s("id"),
    version: s("version"),
    name: s("name"),
    description: s("description"),
    owner: s("owner"),
    license: s("license"),
    ...(s("source") ? { source: s("source") } : {}),
    ...(Array.isArray(r.notices) ? { notices: r.notices.map(String) } : {}),
    ...(r.clientConfidential === true ? { clientConfidential: true } : {}),
    skills: Array.isArray(r.skills)
      ? r.skills
          .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
          .map((x) => ({
            id: typeof x.id === "string" ? x.id : "",
            path: typeof x.path === "string" ? x.path : "",
            ...(typeof x.version === "string" ? { version: x.version } : {}),
          }))
      : [],
  };
  if (!PACK_ID_RE.test(manifest.id)) issue("id", "pack id must be a lowercase slug");
  if (!VERSION_RE.test(manifest.version)) issue("version", "pack version must be semantic (x.y.z)");
  if (!manifest.name) issue("name", "pack name is required");
  if (manifest.description.length < 12) issue("description", "pack description must state the workflow outcome");
  if (manifest.skills.length === 0) issue("skills", "pack must contain at least one skill");
  const seen = new Set<string>();
  for (const skill of manifest.skills) {
    if (!PACK_ID_RE.test(skill.id)) issue("skills", `invalid skill id: ${JSON.stringify(skill.id)}`);
    if (!skill.path || skill.path.includes("..")) issue("skills", `skill ${skill.id} path must stay inside the pack`);
    if (seen.has(skill.id)) issue("skills", `duplicate skill id: ${skill.id}`);
    seen.add(skill.id);
  }
  if (options.commercial) {
    if (!manifest.owner) issue("owner", "commercial packs require an owner");
    if (!COMMERCIAL_LICENSE_RE.test(manifest.license)) {
      issue("license", "commercial packs require owned or permissive license; unknown/restricted provenance is not sellable");
    }
    if (!manifest.source) issue("source", "commercial packs require provenance source");
    if (!manifest.notices?.length) issue("notices", "commercial packs require license notices");
    if (r.clientConfidential !== undefined && typeof r.clientConfidential !== "boolean") {
      issue("clientConfidential", "clientConfidential must be a boolean");
    }
    if (manifest.clientConfidential) {
      issue("clientConfidential", "client-confidential material cannot ship in a commercial pack without a reuse right");
    }
  }
  return { manifest: issues.length ? null : manifest, issues };
}

export function readPackManifest(packDir: string, options: { commercial?: boolean } = {}) {
  const path = join(packDir, "pack.json");
  if (!existsSync(path)) {
    return { manifest: null, issues: [{ field: "pack.json", message: `missing pack manifest: ${path}` }] as PackIssue[] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { manifest: null, issues: [{ field: "pack.json", message: `invalid JSON: ${(err as Error).message}` }] as PackIssue[] };
  }
  return validatePackManifest(raw, options);
}

/** Validate manifest plus every skill contract in the pack. */
export function validatePack(packDir: string, options: { commercial?: boolean } = {}): {
  manifest: PackManifest | null;
  contracts: SkillContract[];
  issues: PackIssue[];
} {
  const { manifest, issues } = readPackManifest(packDir, options);
  const contracts: SkillContract[] = [];
  const rejectSymlinks = (dir: string): void => {
    let st; try { st = lstatSync(dir); } catch { return; }
    if (st.isSymbolicLink()) { issues.push({ field: "pack", message: `symlink not allowed in pack: ${dir}` }); return; }
    if (!st.isDirectory()) return;
    for (const name of readdirSync(dir)) rejectSymlinks(join(dir, name));
  };
  rejectSymlinks(packDir);
  if (options.commercial && !existsSync(join(packDir, "LICENSE")) && !existsSync(join(packDir, "NOTICE"))) {
    issues.push({ field: "license", message: "commercial packs must ship LICENSE or NOTICE text in-pack" });
  }
  if (!manifest) return { manifest, contracts, issues };
  for (const skill of manifest.skills) {
    const parsed = readContract(join(packDir, skill.path), options);
    if (!parsed.contract) {
      for (const i of parsed.issues) issues.push({ field: `${skill.id}.${i.field}`, message: i.message });
    } else {
      if (parsed.contract.id !== skill.id) {
        issues.push({ field: `${skill.id}.id`, message: `contract id ${parsed.contract.id} does not match manifest` });
      }
      contracts.push(parsed.contract);
    }
  }
  // Commercial packs must not hide unlisted skills or escape via symlink.
  const listed = new Set(manifest.skills.map((s) => s.path.replace(/\/+$/, "")));
  const skillsRoot = join(packDir, "skills");
  if (existsSync(skillsRoot)) {
    for (const name of readdirSync(skillsRoot)) {
      if (!listed.has(`skills/${name}`)) issues.push({ field: "skills", message: `unlisted skill folder: skills/${name}` });
    }
  }
  for (const skill of manifest.skills) {
    const dir = join(packDir, skill.path);
    if (!existsSync(join(dir, "SKILL.md"))) issues.push({ field: `${skill.id}.SKILL.md`, message: "missing SKILL.md" });
    try {
      const realPack = realpathSync(packDir);
      const realDir = realpathSync(dir);
      if (realDir !== realPack && !realDir.startsWith(realPack + "/")) {
        issues.push({ field: `${skill.id}.path`, message: "skill path escapes pack via symlink" });
      }
    } catch {
      issues.push({ field: `${skill.id}.path`, message: "skill path does not exist" });
    }
  }
  for (const contract of contracts) {
    if (contract.scope !== `pack:${manifest.id}`) {
      issues.push({ field: `${contract.id}.scope`, message: `contract scope must be pack:${manifest.id}` });
    }
    const ref = manifest.skills.find((s) => s.id === contract.id);
    if (ref?.version && ref.version !== contract.version) {
      issues.push({ field: `${contract.id}.version`, message: "contract version does not match manifest pin" });
    }
  }
  return { manifest: issues.length ? null : manifest, contracts, issues };
}

export interface EntitledPack {
  packId: string;
  version: string;
  contracts: SkillContract[];
}

/**
 * Contract-first search over entitled packs only. Filtering happens before
 * scoring; unentitled packs are never inspected for ranking or counts.
 */
export function searchEntitledContracts(
  packs: EntitledPack[],
  entitledPackIds: ReadonlySet<string>,
  query: string,
  limit = 5,
): Array<{ packId: string; version: string; score: number; summary: Record<string, unknown> }> {
  const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2);
  const results: Array<{ packId: string; version: string; score: number; summary: Record<string, unknown> }> = [];
  for (const pack of packs) {
    if (!entitledPackIds.has(pack.packId)) continue;
    for (const contract of pack.contracts) {
      const haystack = [contract.id, contract.purpose, ...contract.triggers, ...contract.tools].join(" ").toLowerCase();
      const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
      if (terms.length === 0 || score > 0) {
        results.push({ packId: pack.packId, version: pack.version, score, summary: contractSummary(contract) });
      }
    }
  }
  return results.sort((a, b) => b.score - a.score || String(a.summary.id).localeCompare(String(b.summary.id))).slice(0, Math.max(0, limit));
}
