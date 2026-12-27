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

import type { Approval, BlastRadius, SkillContract } from "./contracts.ts";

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
  approval?: { approvedBy: string; approvedAt: string };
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

export interface GatewayOptions {
  connector: ConnectorAdapter;
  /** Map Harbor tenant to provider identity. Default: tenant slug itself. */
  connectorIdentity?: (tenantId: string) => string;
  audit?: (event: GatewayAuditEvent) => void;
  /** Approval verifier for contracts that require it. */
  verifyApproval?: (request: ExecutionRequest, contract: SkillContract) => Promise<boolean> | boolean;
  toolRisk?: Record<string, BlastRadius>;
  pinnedVersion?: (tenantId: string, packId: string) => string | null;
}

const SECRET_KEY_RE = /(api[_-]?key|secret|password|authorization|bearer|token|auth|credential|private[_-]?key)/i;

export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(/(bearer\s+)[A-Za-z0-9._-]+/gi, "$1[redacted]").replace(/\bsk-[A-Za-z0-9]{16,}\b/g, "[redacted]").replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, "[redacted]").replace(/(password|token|secret)=[^\s&]+/gi, "$1=[redacted]").replace(/(https?:\/\/)[^/@\s]+@/g, "$1[redacted]@");
  }
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEY_RE.test(k) ? "[redacted]" : redactSecrets(v)]),
    );
  }
  return value;
}

function approvalRequired(approval: Approval, blastRadius: BlastRadius): boolean {
  return approval !== "none" || ["external-send", "money", "deletion"].includes(blastRadius);
}

/**
 * Gateway policy for every external tool call: entitlement, allowlist,
 * approval, idempotency, tenant mapping, egress disclosure, audit, redaction.
 * Untrusted model/router advice cannot widen any of these.
 */
export class HarborGateway {
  private readonly seen = new Map<string, { inputHash: string; result: Promise<ExecutionResult> }>();
  constructor(private readonly options: GatewayOptions) {}

  async callTool(args: {
    identity: VerifiedIdentity;
    contract: SkillContract;
    packId: string;
    tool: string;
    input: unknown;
    idempotencyKey?: string;
    approval?: { approvedBy: string; approvedAt: string };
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
    const effectiveBlast = registeredRisk ?? contract.permissions.blastRadius;
    const writeLike = effectiveBlast !== "read";
    if (writeLike && !idempotencyKey) return deny("write-like calls require an idempotency key");
    if (approvalRequired(contract.permissions.approval, effectiveBlast)) {
      const request: ExecutionRequest = {
        tenantId: identity.tenantId,
        principal: identity.principal,
        contractId: contract.id,
        contractVersion: contract.version,
        executor: contract.executor,
        input: args.input,
        idempotencyKey,
        ...(args.approval ? { approval: args.approval } : {}),
      };
      const approvalShapeOk = !!args.approval && args.approval.approvedBy !== identity.principal && !Number.isNaN(Date.parse(args.approval.approvedAt));
      const approved = approvalShapeOk && !!this.options.verifyApproval && (await this.options.verifyApproval(request, contract));
      if (!approved) return deny("approval required");
    }

    const inputHash = createHash("sha256").update(JSON.stringify(args.input ?? null)).digest("hex");
    const dedupeKey = `${identity.tenantId}:${identity.principal}:${packId}:${contract.id}@${contract.version}:${tool}:${idempotencyKey}`;
    if (idempotencyKey && this.seen.has(dedupeKey)) {
      const prior = this.seen.get(dedupeKey)!;
      if (prior.inputHash !== inputHash) return deny("idempotency key reused with different input");
      audit("allow", "idempotent replay");
      return prior.result;
    }

    const run = async (): Promise<ExecutionResult> => {
      try {
        const result = await this.options.connector.call({
          tenantId: identity.tenantId,
          connectorIdentity: this.options.connectorIdentity?.(identity.tenantId) ?? identity.tenantId,
          tool,
          input: args.input,
          idempotencyKey,
        });
        const safe: ExecutionResult = {
          ok: result.ok,
          ...(result.output !== undefined ? { output: redactSecrets(result.output) } : {}),
          ...(result.error ? { error: String(redactSecrets(result.error)) } : {}),
          egress: result.egress ?? contract.egress,
        };
        audit(safe.ok ? "allow" : "deny", safe.ok ? "connector call completed" : "connector call failed");
        return safe;
      } catch (err) {
        const message = String(redactSecrets(err instanceof Error ? err.message : String(err)));
        audit("deny", "connector call threw");
        return { ok: false, error: message, egress: contract.egress };
      }
    };
    const promise = run();
    if (idempotencyKey) {
      if (this.seen.size > 10000) this.seen.clear();
      this.seen.set(dedupeKey, { inputHash, result: promise });
      const settled = await promise;
      if (!settled.ok) this.seen.delete(dedupeKey);
      return settled;
    }
    return promise;
  }
}
