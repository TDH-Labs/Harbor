/**
 * adapters.ts — vendor-neutral executor/connector/identity/storage seams and
 * the Harbor gateway policy.
 *
 * Core owns contracts, entitlements, approval and audit format. Vendors are
 * replaceable adapters: Frappe/Temporal/Activepieces/Windmill/n8n execute,
 * Composio/MCP/direct APIs connect, API keys/OIDC identify, Git/SQLite/
 * Postgres/object storage persist. No vendor credential or type belongs in a
 * skill, contract, tenant site or client bundle.
 */
import { createHash } from "node:crypto";

import type { Approval, BlastRadius, ContractCheck, SkillContract } from "./contracts.ts";

export interface VerifiedIdentity {
  tenantId: string;
  principal: string;
  room?: string;
  packIds: string[];
  sensitivityCeiling?: string;
}
export interface IdentityAdapter {
  readonly kind: string;
  verify(credential: string): Promise<VerifiedIdentity | null>;
}

export interface ExecutionRequest {
  tenantId: string;
  principal: string;
  contractId: string;
  contractVersion: string;
  executor: string;
  input: unknown;
  idempotencyKey: string;
  approval?: { approvedBy: string; approvedAt: string; approvalId?: string };
}
export interface ExecutionResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  costClass?: string;
  egress?: string[];
}
export interface ExecutorAdapter {
  readonly kind: string;
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
}

export interface ConnectorCall {
  tenantId: string;
  /** Provider-side tenant identity, resolved server-side (e.g. Composio user_id = tenant slug). */
  connectorIdentity: string;
  tool: string;
  input: unknown;
  idempotencyKey: string;
}
export interface ConnectorAdapter {
  readonly kind: string;
  call(call: ConnectorCall): Promise<ExecutionResult>;
}

export interface StorageAdapter {
  readonly kind: string;
  exportTenant(tenantId: string): Promise<Record<string, unknown>>;
}

export interface GatewayAuditEvent {
  at: string;
  tenantId: string;
  principal: string;
  contractId: string;
  tool: string;
  decision: "allow" | "deny";
  reason: string;
  idempotencyKeyHash: string;
  egress: string[];
}

export interface CheckContext {
  identity: VerifiedIdentity;
  contract: SkillContract;
  packId: string;
  tool: string;
  input: unknown;
  output?: unknown;
  idempotencyKey: string;
  approval?: { approvedBy: string; approvedAt: string; approvalId?: string };
}
export type CheckRunner = (check: ContractCheck, ctx: CheckContext) => Promise<{ok:boolean;detail?:string}> | {ok:boolean;detail?:string};

export interface GatewayOptions {
  connector?: ConnectorAdapter;
  executors?: Record<string, ExecutorAdapter>;
  checkRunner?: CheckRunner;
  /** Map Harbor tenant to provider identity. Default: tenant slug itself. */
  connectorIdentity?: (tenantId: string) => string;
  audit?: (event: GatewayAuditEvent) => void;
  /** Approval verifier for contracts that require it. */
  verifyApproval?: (request: ExecutionRequest & { packId: string; tool: string; approvalId?: string; inputHash: string }, contract: SkillContract) => Promise<boolean|string> | boolean|string;
  toolRisk?: Record<string, BlastRadius>;
  requireToolRisk?: boolean;
  packBindings?: Record<string, { connectorKind?: string; executors?: string[] }>;
  idempotencyStore?: {
    reserve: (key: string, inputHash: string) => { state: "new"|"existing"|"conflict"; result?: ExecutionResult };
    complete: (key: string, result: ExecutionResult) => void;
    release: (key: string) => void;
  };
  pinnedVersion?: (tenantId: string, packId: string) => string | null;
}

const SECRET_KEY_RE = /(api[_-]?key|secret|password|authorization|bearer|token|auth|credential|private[_-]?key|cookie|session)/i;

export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, "$1[redacted]").replace(/\bsk-[A-Za-z0-9]{16,}\b/g, "[redacted]").replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, "[redacted]").replace(/(password|token|secret|api_key|apikey|cookie)=[^\s&]+/gi, "$1=[redacted]").replace(/token\s+[A-Za-z0-9._-]+:[^\s]+/gi, "token [redacted]").replace(/(https?:\/\/)[^/@\s]+@/g, "$1[redacted]@");
  }
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEY_RE.test(k) ? "[redacted]" : redactSecrets(v)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value as Record<string,unknown>).sort().map((k)=>`${JSON.stringify(k)}:${canonicalJson((value as Record<string,unknown>)[k])}`).join(",")}}`;
}
const BLAST_RANK: Record<BlastRadius, number> = { read:0, write:1, "external-send":2, money:3, deletion:4 };
function approvalRequired(approval: Approval, blastRadius: BlastRadius): boolean {
  return approval !== "none" || ["external-send", "money", "deletion"].includes(blastRadius);
}

export function defaultCheck(check: ContractCheck, ctx: CheckContext): {ok:boolean;detail?:string} {
  if (check.type !== "deterministic") return { ok:false, detail:`no check runner configured for ${check.type} check '${check.name}'` };
  const name = check.name.toLowerCase().trim();
  if (name === "citation" || name === "citations" || name === "source" || name === "sources") {
    const out = ctx.output as any;
    const ok = !!out && (Array.isArray(out.citations) && out.citations.length > 0 || Array.isArray(out.sources) && out.sources.length > 0 || typeof out.citation === "string" && out.citation.length > 0);
    return { ok, detail: "output must carry structured citations/sources" };
  }
  if (name === "output" || name === "result") return { ok: ctx.output !== undefined && ctx.output !== null && ctx.output !== "", detail: "output present" };
  if (name === "idempotency") return { ok: !!ctx.idempotencyKey, detail: "idempotency key present" };
  if (name === "approval") return { ok: !!ctx.approval?.approvalId, detail: "approval present" };
  if (name === "input") return { ok: ctx.input !== undefined && ctx.input !== null, detail: "input present" };
  return { ok: false, detail: `unknown deterministic check '${check.name}'` };
}

/**
 * Gateway policy for every external tool call: entitlement, allowlist,
 * approval, idempotency, tenant mapping, egress disclosure, audit, redaction.
 * Untrusted model/router advice cannot widen any of these.
 */
export class HarborGateway {
  private readonly seen = new Map<string, { inputHash: string; result: Promise<ExecutionResult> }>();
  constructor(private readonly options: GatewayOptions) {}

  private async runChecks(phase: "pre"|"post", ctx: CheckContext, audit: (d:"allow"|"deny",r:string)=>void): Promise<ExecutionResult|null> {
    for (const check of ctx.contract.checks.filter((c)=>c.phase===phase)) {
      let result: {ok:boolean;detail?:string};
      try {
        result = this.options.checkRunner ? await this.options.checkRunner(check, ctx) : defaultCheck(check, ctx);
      } catch (err) { result = { ok:false, detail: err instanceof Error ? err.message : String(err) }; }
      audit(result.ok ? "allow" : "deny", `check ${phase} ${check.name}: ${result.ok ? "pass" : "fail"}${result.detail ? ` (${String(redactSecrets(result.detail)).slice(0,200)})` : ""}`);
      if (!result.ok && check.gate === "stop-on-fail") return { ok:false, error:`check failed: ${check.name}`, egress: ctx.contract.egress };
    }
    return null;
  }

  async executeWorkflow(args: {
    identity: VerifiedIdentity; contract: SkillContract; packId: string; input: unknown;
    idempotencyKey?: string; approval?: { approvedBy: string; approvedAt: string; approvalId?: string };
  }): Promise<ExecutionResult> {
    if (!args.contract.executor.startsWith("adapter:")) return { ok:false, error:`gateway workflow execution requires adapter:<name> executor, got ${args.contract.executor}`, egress: args.contract.egress };
    const executorName = args.contract.executor.slice(8);
    const executor = this.options.executors?.[executorName];
    if (!executor) return { ok:false, error:`no executor adapter configured for ${args.contract.executor}`, egress: args.contract.egress };
    return this.callTool({ ...args, tool: "workflow.execute", connectorOverride: {
      kind: executor.kind,
      call: async (call) => executor.execute({
        tenantId: call.tenantId, principal: args.identity.principal, contractId: args.contract.id,
        contractVersion: args.contract.version, executor: args.contract.executor, input: call.input,
        idempotencyKey: call.idempotencyKey, ...(args.approval ? {approval: args.approval} : {}),
      }),
    }});
  }

  async callTool(args: {
    identity: VerifiedIdentity;
    contract: SkillContract;
    packId: string;
    tool: string;
    input: unknown;
    idempotencyKey?: string;
    approval?: { approvedBy: string; approvedAt: string; approvalId?: string };
    connectorOverride?: ConnectorAdapter;
  }): Promise<ExecutionResult> {
    const { identity, contract, packId, tool } = args;
    const idempotencyKey = args.idempotencyKey?.trim() || "";
    const audit = (decision: "allow" | "deny", reason: string) =>
      this.options.audit?.({
        at: new Date().toISOString(),
        tenantId: identity.tenantId,
        principal: identity.principal,
        contractId: contract.id,
        tool,
        decision,
        reason,
        idempotencyKeyHash: createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 16),
        egress: contract.egress,
      });
    const deny = (reason: string): ExecutionResult => {
      audit("deny", reason);
      return { ok: false, error: reason };
    };

    if (!identity.packIds.includes(packId)) return deny("tenant is not entitled to this pack");
    if (contract.scope !== `pack:${packId}`) return deny("contract does not belong to this pack");
    const pin = this.options.pinnedVersion?.(identity.tenantId, packId);
    if (pin && pin !== contract.version) return deny("contract version does not match tenant pin");
    if (!contract.tools.includes(tool)) return deny("tool is not in the contract allowlist");
    const registeredRisk = this.options.toolRisk?.[tool];
    if (this.options.requireToolRisk && !registeredRisk) return deny(`tool is not in operator risk registry: ${tool}`);
    const effectiveBlast = registeredRisk && BLAST_RANK[registeredRisk] > BLAST_RANK[contract.permissions.blastRadius] ? registeredRisk : contract.permissions.blastRadius;
    const writeLike = effectiveBlast !== "read";
    if (writeLike && !idempotencyKey) return deny("write-like calls require an idempotency key");
    // Input schema: declared inputs only, required present, basic types.
    if (contract.inputs.length) {
      if (!args.input || typeof args.input !== "object" || Array.isArray(args.input)) return deny("input must be an object matching contract inputs");
      const input = args.input as Record<string, unknown>;
      const declared = new Set(contract.inputs.map((i)=>i.name));
      for (const key of Object.keys(input)) if (!declared.has(key)) return deny(`undeclared input field: ${key}`);
      for (const spec of contract.inputs) {
        const v = input[spec.name];
        if (spec.required && (v === undefined || v === null || v === "")) return deny(`missing required input: ${spec.name}`);
        if (v !== undefined && spec.type === "number" && typeof v !== "number") return deny(`input ${spec.name} must be number`);
        if (v !== undefined && spec.type === "boolean" && typeof v !== "boolean") return deny(`input ${spec.name} must be boolean`);
        if (v !== undefined && ["text","string","date","url","email"].includes(spec.type) && typeof v !== "string") return deny(`input ${spec.name} must be text`);
      }
    }
    const connector = args.connectorOverride ?? this.options.connector;
    if (!connector) return deny("no connector adapter configured");
    const binding = this.options.packBindings?.[packId];
    if (binding?.connectorKind && tool !== "workflow.execute" && binding.connectorKind !== connector.kind) return deny("pack is not bound to this connector");
    if (binding?.executors && tool === "workflow.execute" && !binding.executors.includes(contract.executor)) return deny("pack is not bound to this executor");
    if ((contract as any).connector && (contract as any).connector !== connector.kind) return deny("contract connector does not match configured connector");
    const actualEgress = [connector.kind];
    if (contract.egress.length && !contract.egress.includes("none") && !contract.egress.some((e)=>actualEgress.includes(e) || e.startsWith(connector.kind + ":"))) return deny(`actual egress ${connector.kind} is not declared in contract egress`);
    if (contract.egress.includes("none")) return deny("contract declares no egress but a connector call was requested");
    const inputHash = createHash("sha256").update(canonicalJson(args.input ?? null)).digest("hex");
    const dedupeKey = `${identity.tenantId}:${identity.principal}:${identity.room ?? ""}:${packId}:${contract.id}@${contract.version}:${tool}:${connector.kind}:${idempotencyKey}`;
    // Reserve synchronously before any await: concurrent duplicates share one run.
    let resolveReserved: ((r: ExecutionResult) => void) | null = null;
    if (idempotencyKey) {
      const prior = this.seen.get(dedupeKey);
      if (prior) {
        if (prior.inputHash !== inputHash) return deny("idempotency key reused with different input");
        audit("allow", "idempotent replay");
        return prior.result;
      }
      const stored = this.options.idempotencyStore?.reserve(dedupeKey, inputHash);
      if (stored?.state === "conflict") return deny("idempotency key reused with different input");
      if (stored?.state === "existing" && stored.result) { audit("allow", "idempotent replay (persisted)"); return stored.result; }
      if (stored?.state === "existing") return deny("idempotent call already in progress or unknown; operator reconciliation required");
      const reserved = new Promise<ExecutionResult>((resolve) => { resolveReserved = resolve; });
      if (this.seen.size > 10000) {
        for (const [k,v] of this.seen) { if (this.seen.size <= 9000) break; void v.result.then(()=>this.seen.delete(k)); }
      }
      this.seen.set(dedupeKey, { inputHash, result: reserved });
    }
    const finish = (result: ExecutionResult, release = false): ExecutionResult => {
      if (idempotencyKey) {
        if (release) { this.seen.delete(dedupeKey); this.options.idempotencyStore?.release(dedupeKey); }
        else this.options.idempotencyStore?.complete(dedupeKey, result);
        resolveReserved?.(result);
      }
      return result;
    };
    const checkCtx: CheckContext = { identity, contract, packId, tool, input: args.input, idempotencyKey, ...(args.approval ? {approval: args.approval} : {}) };
    const preCheck = await this.runChecks("pre", checkCtx, audit);
    if (preCheck) return finish(preCheck, true);
    if (approvalRequired(contract.permissions.approval, effectiveBlast)) {
      const request: ExecutionRequest = {
        tenantId: identity.tenantId, principal: identity.principal, contractId: contract.id,
        contractVersion: contract.version, executor: contract.executor, input: args.input, idempotencyKey,
        ...(args.approval ? { approval: args.approval } : {}),
      };
      const approvalShapeOk = !!args.approval?.approvalId && args.approval.approvedBy !== identity.principal;
      const verified = approvalShapeOk && this.options.verifyApproval
        ? await this.options.verifyApproval({ ...request, packId, tool, inputHash, approvalId: args.approval!.approvalId }, contract)
        : false;
      if (!verified) return finish(deny("approval required"), true);
    }
    try {
      const result = await connector.call({
        tenantId: identity.tenantId,
        connectorIdentity: this.options.connectorIdentity?.(identity.tenantId) ?? identity.tenantId,
        tool, input: args.input, idempotencyKey,
      });
      const safe: ExecutionResult = {
        ok: result.ok,
        ...(result.output !== undefined ? { output: redactSecrets(result.output) } : {}),
        ...(result.error ? { error: String(redactSecrets(result.error)) } : {}),
        egress: actualEgress,
      };
      if (safe.ok) {
        const postCheck = await this.runChecks("post", { ...checkCtx, output: safe.output }, audit);
        if (postCheck) { audit("deny", "post-check failed after connector call"); return finish(postCheck); }
      }
      audit(safe.ok ? "allow" : "deny", safe.ok ? "connector call completed" : "connector call failed");
      return finish(safe);
    } catch (err) {
      const message = String(redactSecrets(err instanceof Error ? err.message : String(err)));
      audit("deny", "connector call threw");
      return finish({ ok: false, error: message, egress: actualEgress });
    }
  }
}
