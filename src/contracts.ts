/**
 * contracts.ts — ICM `CONTEXT.md` contracts for governed workflow packs.
 *
 * `SKILL.md` is how to do the work. `CONTEXT.md` is the interface: inputs,
 * process, outputs, checks, blast radius, approval, forbidden actions, token
 * budget, executor and provenance. Harbor validates the contract and returns
 * a small summary before any full skill text is loaded.
 *
 * The parser intentionally supports the small YAML subset used by contracts
 * (maps, lists, list-of-maps, inline lists, scalars). It is not a general
 * YAML implementation and rejects tabs/anchors rather than guessing.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const BLAST_RADII = ["read", "write", "external-send", "money", "deletion"] as const;
export type BlastRadius = (typeof BLAST_RADII)[number];
export const APPROVALS = ["none", "human", "reviewer", "owner"] as const;
export type Approval = (typeof APPROVALS)[number];
export const CHECK_TYPES = ["script", "human", "small-model", "agent-review", "deterministic"] as const;
export type CheckType = (typeof CHECK_TYPES)[number];

export interface ContractInput {
  name: string;
  type: string;
  required: boolean;
  sensitivity?: string;
}
export interface ContractOutput {
  name: string;
  type: string;
  destination?: string;
}
export interface ContractCheck {
  name: string;
  type: CheckType;
  gate: "stop-on-fail" | "warn";
  phase: "pre" | "post";
}
export interface SkillContract {
  id: string;
  version: string;
  scope: string;
  purpose: string;
  triggers: string[];
  inputs: ContractInput[];
  outputs: ContractOutput[];
  process: string[];
  checks: ContractCheck[];
  tools: string[];
  permissions: { blastRadius: BlastRadius; approval: Approval };
  never: string[];
  tokenBudget: number;
  executor: string;
  connector?: string;
  egress: string[];
  statusFile: string;
  provenance: { owner: string; license: string; source?: string };
  /** Raw frontmatter, for forward-compatible fields. */
  raw: Record<string, unknown>;
}

export interface ContractIssue {
  field: string;
  message: string;
}
export interface ContractParseResult {
  contract: SkillContract | null;
  issues: ContractIssue[];
}

// ── Small YAML-subset parser ────────────────────────────────────────────────

type YamlValue = string | number | boolean | null | YamlValue[] | { [k: string]: YamlValue };

function scalar(raw: string): YamlValue {
  const v = raw.trim();
  if (v === "" || v === "~" || v === "null") return null;
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((s) => scalar(s.trim()));
  }
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

interface Line {
  indent: number;
  text: string;
}

function parseBlock(lines: Line[], start: number, indent: number): [YamlValue, number] {
  let i = start;
  const isList = lines[i]?.text.startsWith("- ") || lines[i]?.text === "-";
  if (isList) {
    const out: YamlValue[] = [];
    while (i < lines.length && lines[i]!.indent === indent && (lines[i]!.text.startsWith("- ") || lines[i]!.text === "-")) {
      const rest = lines[i]!.text === "-" ? "" : lines[i]!.text.slice(2);
      if (rest && /^[^:\s][^:]*:(\s|$)/.test(rest)) {
        // List of maps: rewrite this line at the map's virtual indent.
        const mapIndent = indent + 2;
        const sub: Line[] = [{ indent: mapIndent, text: rest }];
        i++;
        while (i < lines.length && lines[i]!.indent >= mapIndent) {
          sub.push(lines[i]!);
          i++;
        }
        const [value] = parseBlock(sub, 0, mapIndent);
        out.push(value);
      } else if (rest) {
        out.push(scalar(rest));
        i++;
      } else {
        i++;
        if (i < lines.length && lines[i]!.indent > indent) {
          const [value, next] = parseBlock(lines, i, lines[i]!.indent);
          out.push(value);
          i = next;
        } else {
          out.push(null);
        }
      }
    }
    return [out, i];
  }

  const out: { [k: string]: YamlValue } = {};
  while (i < lines.length && lines[i]!.indent === indent && !lines[i]!.text.startsWith("- ")) {
    const m = /^([^:]+):(?:\s+(.*))?$/.exec(lines[i]!.text);
    if (!m) throw new Error(`malformed contract line: ${lines[i]!.text}`);
    const key = m[1]!.trim();
    if (key in out) throw new Error(`duplicate contract key: ${key}`);
    const rest = m[2];
    if (rest && /[&*][A-Za-z0-9_-]+/.test(rest)) throw new Error("contract anchors/aliases are not supported");
    i++;
    if (rest !== undefined && rest !== "") {
      out[key] = scalar(rest);
    } else if (i < lines.length && lines[i]!.indent > indent) {
      const [value, next] = parseBlock(lines, i, lines[i]!.indent);
      out[key] = value;
      i = next;
    } else {
      out[key] = null;
    }
  }
  return [out, i];
}

export function parseFrontmatter(text: string): Record<string, unknown> | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const end = lines.findIndex((l, idx) => idx > 0 && l.trim() === "---");
  if (end < 0) return null;
  const body: Line[] = [];
  for (const raw of lines.slice(1, end)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    if (raw.includes("\t")) throw new Error("contract frontmatter must not contain tabs");
    const indent = raw.length - raw.trimStart().length;
    body.push({ indent, text: raw.trim() });
  }
  if (body.length === 0) return {};
  const [value, next] = parseBlock(body, 0, body[0]!.indent);
  if (next < body.length) throw new Error(`malformed contract line: ${body[next]!.text}`);
  return (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
}

// ── Validation ──────────────────────────────────────────────────────────────

const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const SECRET_RE = /(api[_-]?key|secret|password|credential|private[_-]?key|bearer\s+[A-Za-z0-9._-]{12,}|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|hbr_[0-9a-f]{12}_[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/i;

const asString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : asString(v) ? [asString(v)] : [];
const asRecords = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];

export function validateContract(raw: Record<string, unknown>, options: { commercial?: boolean } = {}): ContractParseResult {
  const issues: ContractIssue[] = [];
  const issue = (field: string, message: string) => issues.push({ field, message });

  const id = asString(raw.id);
  if (!ID_RE.test(id)) issue("id", "id must be a lowercase slug");
  const version = asString(raw.version);
  if (!VERSION_RE.test(version)) issue("version", "version must be semantic (x.y.z)");
  const scope = asString(raw.scope);
  if (!/^(local|room:[a-z0-9][a-z0-9-]*|pack:[a-z0-9][a-z0-9-]*)$/.test(scope)) issue("scope", "scope must be local, room:<slug>, or pack:<slug>");
  const purpose = asString(raw.purpose);
  if (purpose.length < 12) issue("purpose", "purpose must state the outcome in plain language");

  const inputs: ContractInput[] = asRecords(raw.inputs).map((r) => ({
    name: asString(r.name),
    type: asString(r.type) || "text",
    required: r.required !== false,
    ...(asString(r.sensitivity) ? { sensitivity: asString(r.sensitivity) } : {}),
  }));
  if (raw.inputs !== undefined && !Array.isArray(raw.inputs)) issue("inputs", "inputs must be a list");
  for (const input of inputs) {
    if (!input.name) issue("inputs", "every input needs a name");
    if (input.sensitivity && !["public","internal","restricted"].includes(input.sensitivity)) issue("inputs", `invalid sensitivity for ${input.name}`);
  }

  const outputs: ContractOutput[] = asRecords(raw.outputs).map((r) => ({
    name: asString(r.name),
    type: asString(r.type) || "text",
    ...(asString(r.destination) ? { destination: asString(r.destination) } : {}),
  }));
  if (outputs.length === 0 || outputs.some((o) => !o.name)) issue("outputs", "at least one named output is required");

  const process = asStrings(raw.process);
  if (process.length === 0) issue("process", "at least one process step is required");

  const checks: ContractCheck[] = asRecords(raw.checks).map((r) => ({
    name: asString(r.name),
    type: (CHECK_TYPES as readonly string[]).includes(asString(r.type)) ? (asString(r.type) as CheckType) : "script",
    gate: asString(r.gate) === "warn" ? "warn" : "stop-on-fail",
    phase: asString(r.phase) === "pre" || asString(r.phase) === "post" ? (asString(r.phase) as "pre"|"post") : (/citation|source|output|result/i.test(asString(r.name)) ? "post" : "pre"),
  }));
  if (checks.length === 0 || checks.some((c) => !c.name)) issue("checks", "at least one named check is required");
  for (const r of asRecords(raw.checks)) {
    if (asString(r.type) && !(CHECK_TYPES as readonly string[]).includes(asString(r.type))) {
      issue("checks", `unknown check type: ${asString(r.type)}`);
    }
    if (asString(r.phase) && !["pre", "post"].includes(asString(r.phase))) issue("checks", `unknown check phase: ${asString(r.phase)}`);
  }

  const perms = (raw.permissions && typeof raw.permissions === "object" ? raw.permissions : {}) as Record<string, unknown>;
  const blastRadius = asString(perms.blast_radius) as BlastRadius;
  if (!(BLAST_RADII as readonly string[]).includes(blastRadius)) {
    issue("permissions.blast_radius", `must be one of ${BLAST_RADII.join(", ")}`);
  }
  const approval = asString(perms.approval) as Approval;
  if (!(APPROVALS as readonly string[]).includes(approval)) {
    issue("permissions.approval", `must be one of ${APPROVALS.join(", ")}`);
  }
  if (["external-send", "money", "deletion"].includes(blastRadius) && approval === "none") {
    issue("permissions.approval", `${blastRadius} requires human, reviewer or owner approval`);
  }

  const never = asStrings(raw.never);
  if (never.length === 0) issue("never", "at least one forbidden action is required");

  const tokenBudget = typeof raw.token_budget === "number" ? raw.token_budget : Number(raw.token_budget);
  if (!Number.isInteger(tokenBudget) || tokenBudget < 100 || tokenBudget > 200_000) {
    issue("token_budget", "token_budget must be an integer between 100 and 200000");
  }

  const executor = asString(raw.executor);
  if (!executor || !(executor === "agent" || executor === "deterministic" || executor === "human" || /^adapter:[a-z0-9][a-z0-9-]*$/.test(executor))) {
    issue("executor", "executor must be agent, deterministic, human, or adapter:<name>");
  }
  if (["money", "deletion"].includes(blastRadius) && executor === "agent") {
    issue("executor", `${blastRadius} must name a deterministic, human, or adapter executor — not agent alone`);
  }

  const statusFile = asString(raw.status_file);
  if (!statusFile) issue("status_file", "status_file is required so a cold agent can find run status");

  const prov = (raw.provenance && typeof raw.provenance === "object" ? raw.provenance : {}) as Record<string, unknown>;
  const provenance = {
    owner: asString(prov.owner),
    license: asString(prov.license),
    ...(asString(prov.source) ? { source: asString(prov.source) } : {}),
  };
  if (options.commercial) {
    if (!provenance.owner) issue("provenance.owner", "commercial packs require a provenance owner");
    if (!/^(MIT|Apache-2.0|BSD-2-Clause|BSD-3-Clause|ISC|CC0-1.0|Harbor-owned|Client-owned)$/.test(provenance.license)) {
      issue("provenance.license", "commercial packs require owned or permissive license (MIT, Apache-2.0, BSD, ISC, CC0, Harbor-owned, Client-owned)");
    }
    if (!provenance.source) issue("provenance.source", "commercial packs require provenance source");
  }

  const tools = asStrings(raw.tools);
  if (tools.some((t) => t.includes("*"))) issue("tools", "wildcard tools are not allowed");
  const egress = asStrings(raw.egress);
  if (egress.some((e) => !/^[a-z0-9][a-z0-9._:-]*$/.test(e))) issue("egress", "egress entries must be vendor/host classes");
  const serialized = JSON.stringify(raw);
  if (SECRET_RE.test(serialized)) issue("contract", "contract appears to contain a secret; secrets belong in the gateway only");

  if (issues.length > 0) return { contract: null, issues };
  return {
    contract: {
      id,
      version,
      scope,
      purpose,
      triggers: asStrings(raw.triggers),
      inputs,
      outputs,
      process,
      checks,
      tools: asStrings(raw.tools),
      permissions: { blastRadius, approval },
      never,
      tokenBudget,
      executor,
      ...(asString(raw.connector) ? { connector: asString(raw.connector) } : {}),
      egress: asStrings(raw.egress),
      statusFile,
      provenance,
      raw,
    },
    issues,
  };
}

export function parseContract(text: string, options: { commercial?: boolean } = {}): ContractParseResult {
  let raw: Record<string, unknown> | null;
  try {
    raw = parseFrontmatter(text);
  } catch (err) {
    return { contract: null, issues: [{ field: "frontmatter", message: String((err as Error).message) }] };
  }
  if (!raw) return { contract: null, issues: [{ field: "frontmatter", message: "CONTEXT.md must start with --- frontmatter" }] };
  return validateContract(raw, options);
}

export function readContract(dirOrFile: string, options: { commercial?: boolean } = {}): ContractParseResult {
  const path = existsSync(dirOrFile) && statSync(dirOrFile).isDirectory() ? join(dirOrFile, "CONTEXT.md") : dirOrFile;
  if (!existsSync(path)) {
    return { contract: null, issues: [{ field: "CONTEXT.md", message: `missing contract: ${path}` }] };
  }
  return parseContract(readFileSync(path, "utf8"), options);
}

/** Small summary returned before full skill load. Target: a few hundred tokens. */
export function contractSummary(contract: SkillContract): Record<string, unknown> {
  return {
    id: contract.id,
    version: contract.version,
    scope: contract.scope,
    purpose: contract.purpose,
    triggers: contract.triggers,
    inputs: contract.inputs.map((i) => ({ name: i.name, type: i.type, required: i.required })),
    outputs: contract.outputs.map((o) => o.name),
    checks: contract.checks.map((c) => `${c.phase}:${c.type}:${c.name}`),
    tools: contract.tools,
    blastRadius: contract.permissions.blastRadius,
    approval: contract.permissions.approval,
    never: contract.never,
    tokenBudget: contract.tokenBudget,
    executor: contract.executor,
    egress: contract.egress,
    statusFile: contract.statusFile,
  };
}

export function estimateContractTokens(contract: SkillContract): number {
  return Math.ceil(JSON.stringify(contractSummary(contract)).length / 4);
}

// ── Walk test + generated index / link checker ──────────────────────────────

export interface WalkTestResult {
  pass: boolean;
  questions: Array<{ question: string; pass: boolean; evidence: string }>;
  reads: number;
  issues: ContractIssue[];
}

/**
 * Deterministic cold-agent readiness check. The entry file may link to at
 * most two further reads; the contract must answer purpose, scope, inputs,
 * first/forbidden action, check and status location without memory.
 */
export function walkTest(entryText: string, contractText: string, options: { commercial?: boolean } = {}): WalkTestResult {
  const parsed = parseContract(contractText, options);
  const links = [...entryText.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((m) => m[1]!).filter((l) => !/^https?:/i.test(l));
  const reads = 1 + Math.min(links.length, 2);
  const c = parsed.contract;
  const questions = [
    {
      question: "What is this for?",
      pass: !!c && c.purpose.length >= 12,
      evidence: c?.purpose ?? "missing purpose",
    },
    {
      question: "Which scope applies?",
      pass: !!c && !!c.scope,
      evidence: c?.scope ?? "missing scope",
    },
    {
      question: "What inputs are required?",
      pass: !!c && (c.inputs.length > 0 || c.raw.inputs !== undefined),
      evidence: c ? c.inputs.map((i) => i.name).join(", ") || "no inputs declared" : "missing contract",
    },
    {
      question: "What is the first action and what is forbidden?",
      pass: !!c && c.process.length > 0 && c.never.length > 0,
      evidence: c ? `first: ${c.process[0]}; never: ${c.never.join("; ")}` : "missing process/never",
    },
    {
      question: "What check proves done and where does status live?",
      pass: !!c && c.checks.length > 0 && !!c.statusFile,
      evidence: c ? `${c.checks.map((x) => x.name).join(", ")}; status: ${c.statusFile}` : "missing check/status",
    },
    {
      question: "Can a cold agent orient within entry + two reads?",
      pass: links.length <= 2,
      evidence: `${links.length} local link(s) in entry file`,
    },
  ];
  return { pass: questions.every((q) => q.pass), questions, reads, issues: parsed.issues };
}

export interface ContractIndexEntry {
  id: string;
  version: string;
  scope: string;
  purpose: string;
  path: string;
  summaryTokens: number;
}

export function buildContractIndex(root: string, options: { commercial?: boolean } = {}): {
  entries: ContractIndexEntry[];
  issues: Array<{ path: string; issues: ContractIssue[] }>;
  markdown: string;
} {
  const entries: ContractIndexEntry[] = [];
  const issues: Array<{ path: string; issues: ContractIssue[] }> = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".git") continue;
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (name === "CONTEXT.md") {
        const parsed = readContract(path, options);
        if (!parsed.contract) issues.push({ path, issues: parsed.issues });
        else {
          entries.push({
            id: parsed.contract.id,
            version: parsed.contract.version,
            scope: parsed.contract.scope,
            purpose: parsed.contract.purpose,
            path,
            summaryTokens: estimateContractTokens(parsed.contract),
          });
        }
      }
    }
  };
  if (existsSync(root)) walk(root);
  entries.sort((a, b) => a.scope.localeCompare(b.scope) || a.id.localeCompare(b.id));
  const markdown = [
    "<!-- generated by Harbor contract index — do not hand-edit -->",
    "# Contract index",
    "",
    "| Scope | Id | Version | Purpose | Summary tokens |",
    "|---|---|---|---|---:|",
    ...entries.map((e) => `| ${e.scope} | ${e.id} | ${e.version} | ${e.purpose.replace(/\|/g, "\\|")} | ${e.summaryTokens} |`),
    "",
  ].join("\n");
  return { entries, issues, markdown };
}

export function checkContractLinks(root: string): Array<{ file: string; link: string; message: string }> {
  const broken: Array<{ file: string; link: string; message: string }> = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".git") continue;
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (name.endsWith(".md")) {
        const text = readFileSync(path, "utf8");
        for (const m of text.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/g)) {
          const link = m[1]!;
          if (/^(https?:|mailto:)/i.test(link)) continue;
          const target = resolve(dirname(path), decodeURIComponent(link));
          if (!existsSync(target)) broken.push({ file: path, link, message: "linked file does not exist" });
        }
      }
    }
  };
  if (existsSync(root)) walk(root);
  return broken;
}
