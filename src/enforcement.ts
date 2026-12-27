/**
 * enforcement.ts — live governed-pack enforcement for the MCP tool path.
 *
 * The control plane records tenant -> pack entitlements and version pins.
 * This module turns those rows into runtime decisions: a pack skill is
 * visible/readable/executable only when the authenticated tenant is entitled
 * to that exact pack version (and room, when the grant is room-scoped).
 * Unentitled pack skills are filtered before search/list/route and refused
 * with the same agent-facing words as an out-of-room skill, so names,
 * descriptions and contract summaries do not leak.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import type { HarborGateway } from "./adapters.ts";
import { contractSummary, type SkillContract } from "./contracts.ts";
import { validatePack, type PackManifest } from "./packs.ts";
import type { PackEntitlement } from "./tenants.ts";
import type { Environment } from "./env.ts";
import type { AgentSession } from "./isolation.ts";
import { effectiveSensitivity, sensitivityRank, withinCeiling, type Sensitivity } from "./sensitivity.ts";

export interface RegisteredPackSkill {
  packId: string;
  packVersion: string;
  skillId: string;
  skillDir: string;
  skillMd: string;
  description: string;
  contract: SkillContract;
  manifest: PackManifest;
  contentHash: string;
  grantRoom?: string;
}

export interface PackRegistryIssue {
  path: string;
  issues: string[];
}

export class PackRegistry {
  readonly packs: RegisteredPackSkill[] = [];
  readonly issues: PackRegistryIssue[] = [];
  readonly invalidSkillIds = new Set<string>();
  private readonly bySkill = new Map<string, RegisteredPackSkill[]>();

  constructor(roots: string[] = []) {
    for (const root of roots) this.loadRoot(root, 0);
    for (const entry of this.packs) {
      const list = this.bySkill.get(entry.skillId) ?? [];
      list.push(entry);
      this.bySkill.set(entry.skillId, list);
    }
  }

  static load(roots: string[]): PackRegistry {
    return new PackRegistry(roots);
  }

  static fingerprint(roots: string[]): string {
    const parts: string[] = [];
    const walk = (dir: string, depth: number): void => {
      if (depth > 5 || !existsSync(dir)) return;
      let st; try { st = statSync(dir); } catch { return; }
      if (!st.isDirectory()) return;
      const manifest = join(dir, "pack.json");
      if (existsSync(manifest)) {
        const hashFiles = (d: string): void => {
          for (const name of readdirSync(d).sort()) {
            const path = join(d, name); const st = lstatSync(path);
            if (st.isSymbolicLink()) { parts.push(`${path}:symlink`); continue; }
            if (st.isDirectory()) hashFiles(path);
            else if (st.isFile()) parts.push(`${path}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`);
          }
        };
        hashFiles(dir);
        return;
      }
      for (const name of readdirSync(dir)) if (name !== "node_modules" && name !== ".git") walk(join(dir, name), depth + 1);
    };
    for (const root of roots) walk(root, 0);
    return createHash("sha256").update(parts.sort().join("\n")).digest("hex");
  }

  private loadRoot(dir: string, depth: number): void {
    if (depth > 5 || !existsSync(dir)) return;
    let st;
    try {
      st = statSync(dir);
    } catch {
      return;
    }
    if (!st.isDirectory()) return;
    if (existsSync(join(dir, "pack.json"))) {
      const result = validatePack(dir, { commercial: true });
      if (!result.manifest) {
        this.issues.push({ path: dir, issues: result.issues.map((i) => `${i.field}: ${i.message}`) });
        try {
          const raw = JSON.parse(readFileSync(join(dir, "pack.json"), "utf8")) as any;
          for (const skill of Array.isArray(raw.skills) ? raw.skills : []) if (typeof skill?.id === "string") this.invalidSkillIds.add(skill.id);
        } catch {}
        return;
      }
      for (const ref of result.manifest.skills) {
        const contract = result.contracts.find((c) => c.id === ref.id);
        if (!contract) continue;
        const skillDir = join(dir, ref.path);
        const skillMd = join(skillDir, "SKILL.md");
        this.packs.push({
          packId: result.manifest.id,
          packVersion: result.manifest.version,
          skillId: ref.id,
          skillDir,
          skillMd,
          description: contract.purpose,
          contract,
          manifest: result.manifest,
          contentHash: createHash("sha256").update(readFileSync(join(dir, "pack.json"))).update(readFileSync(join(skillDir, "CONTEXT.md"))).update(readFileSync(skillMd)).digest("hex"),
        });
      }
      return;
    }
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".git") continue;
      this.loadRoot(join(dir, name), depth + 1);
    }
  }

  entriesForSkill(skillId: string): RegisteredPackSkill[] {
    return this.bySkill.get(skillId) ?? [];
  }

  isPackSkill(skillId: string): boolean {
    return this.bySkill.has(skillId);
  }
}

export interface GovernedContext {
  tenantId: string;
  principal: string;
  room: string;
  entitlements: PackEntitlement[];
  registry: PackRegistry;
  gateway?: HarborGateway;
  /** Record a control-plane audit event (gateway/check/approval/outcome). */
  controlAudit?: (event: string, resource: string, detail: string) => void;
}

export type GovernedResolution =
  | { kind: "legacy" }
  | { kind: "entitled"; entry: RegisteredPackSkill }
  | { kind: "denied"; reason: string };

export function resolveGovernedSkill(ctx: GovernedContext | undefined, skillId: string): GovernedResolution {
  if (!ctx) return { kind: "legacy" };
  const entries = ctx.registry.entriesForSkill(skillId);
  if (entries.length === 0) {
    return ctx.registry.invalidSkillIds.has(skillId)
      ? { kind: "denied", reason: `skill '${skillId}' belongs to a pack that failed validation` }
      : { kind: "legacy" };
  }
  const entitled = entries.filter((entry) =>
    ctx.entitlements.some(
      (e) =>
        e.packId === entry.packId &&
        e.version === entry.packVersion &&
        entry.contract.version === entry.packVersion &&
        (!e.room || e.room === ctx.room),
    ),
  );
  if (entitled.length === 1) {
    const grant = ctx.entitlements.find((e) => e.packId === entitled[0]!.packId && e.version === entitled[0]!.packVersion && (!e.room || e.room === ctx.room));
    return { kind: "entitled", entry: { ...entitled[0]!, ...(grant?.room ? { grantRoom: grant.room } : {}) } };
  }
  if (entitled.length > 1) {
    return { kind: "denied", reason: `skill '${skillId}' is ambiguous across entitled packs` };
  }
  const anyPack = ctx.entitlements.some((e) => entries.some((entry) => entry.packId === e.packId));
  return {
    kind: "denied",
    reason: anyPack
      ? `skill '${skillId}' pack version/room does not match tenant entitlement pin`
      : `skill '${skillId}' belongs to a pack the tenant is not entitled to`,
  };
}

export function governedVisible(ctx: GovernedContext | undefined, skillId: string): boolean {
  return resolveGovernedSkill(ctx, skillId).kind !== "denied";
}

export function packVisible(ctx: GovernedContext | undefined, env: Environment, session: AgentSession, entry: RegisteredPackSkill): boolean {
  if (!ctx) return false;
  const resolved = resolveGovernedSkill(ctx, entry.skillId);
  if (resolved.kind !== "entitled") return false;
  const e = resolved.entry;
  if (!e.grantRoom && session.strictRoom && !session.roomSkillAllowed(env, e.skillId)) return false;
  if (session.maxSensitivity === null) return true;
  const operator = effectiveSensitivity(env.config, session.room, e.skillId);
  const packLabels = e.contract.inputs.map((i) => i.sensitivity).filter((x): x is Sensitivity => x === "public" || x === "internal" || x === "restricted");
  const pack = packLabels.sort((a,b)=>sensitivityRank(a)-sensitivityRank(b)).at(-1) ?? null;
  const label = operator && pack ? (sensitivityRank(operator) >= sensitivityRank(pack) ? operator : pack) : (operator ?? pack);
  return withinCeiling(label, session.maxSensitivity);
}

export function entitledPackSkills(ctx: GovernedContext | undefined, filter?: (entry: RegisteredPackSkill) => boolean): RegisteredPackSkill[] {
  if (!ctx) return [];
  const seen = new Set<string>();
  const out: RegisteredPackSkill[] = [];
  for (const entry of ctx.registry.packs) {
    const resolved = resolveGovernedSkill(ctx, entry.skillId);
    if (resolved.kind !== "entitled" || resolved.entry.packId !== entry.packId || seen.has(entry.skillId)) continue;
    if (filter && !filter(resolved.entry)) continue;
    seen.add(entry.skillId);
    out.push(resolved.entry);
  }
  return out.sort((a, b) => a.skillId.localeCompare(b.skillId));
}

export function contractSummaryText(entry: RegisteredPackSkill): string {
  return [
    `[HARBOR CONTRACT SUMMARY — ${entry.packId}@${entry.packVersion} / ${entry.skillId}@${entry.contract.version}]`,
    JSON.stringify(contractSummary(entry.contract), null, 2),
    "",
    "Full skill instructions load only after this summary. Call read_skill or activate_skill again to load them.",
  ].join("\n");
}

export function summaryKey(entry: RegisteredPackSkill): string {
  return `${entry.packId}@${entry.packVersion}:${entry.skillId}@${entry.contract.version}:${entry.contentHash}`;
}

export function readPackSkillContent(entry: RegisteredPackSkill): string {
  return readFileSync(entry.skillMd, "utf8");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value as Record<string,unknown>).sort().map((k)=>`${JSON.stringify(k)}:${canonicalJson((value as Record<string,unknown>)[k])}`).join(",")}}`;
}
export function inputHash(input: unknown): string {
  return createHash("sha256").update(canonicalJson(input ?? null)).digest("hex");
}
