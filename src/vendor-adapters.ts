/**
 * vendor-adapters.ts — concrete Frappe/Composio/Temporal/Windmill/n8n adapters.
 *
 * Core contracts stay vendor-neutral. These classes translate Harbor's
 * connector/executor calls to vendor HTTP APIs. Secrets are resolved
 * server-side through a SecretProvider (environment/secret store) and are
 * never accepted from skills, contracts, tenant sites or client input.
 */
import { createHash } from "node:crypto";

import { redactSecrets, type ConnectorAdapter, type ConnectorCall, type ExecutionRequest, type ExecutionResult, type ExecutorAdapter } from "./adapters.ts";

export type SecretProvider = (name: string) => string | undefined;
export const envSecretProvider: SecretProvider = (name) => process.env[name];

export interface HttpAdapterOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  secretProvider?: SecretProvider;
  /** Allow http:// for localhost/private test endpoints. Default false except localhost. */
  allowInsecureHttp?: boolean;
  allowPrivateHosts?: boolean;
  maxResponseBytes?: number;
}

function assertBaseUrl(raw: string, allowInsecure = false, allowPrivate = false): string {
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash) throw new Error("adapter base URL must not contain credentials, query or fragment");
  const host = url.hostname.toLowerCase();
  const local = ["localhost", "127.0.0.1", "::1"].includes(host);
  const privateIp = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.)/.test(host) || host === "metadata.google.internal";
  if (privateIp && !allowPrivate) throw new Error(`adapter base URL host is private/link-local: ${host}`);
  if (url.protocol !== "https:" && !(local || allowInsecure)) throw new Error(`adapter base URL must be https: ${raw}`);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
function safePath(path: string): string {
  const clean = path.replace(/^\/+/, "");
  if (!/^[A-Za-z0-9._~/-]+$/.test(clean) || clean.split("/").some((x)=>x===".."||x==="."||!x)) throw new Error(`invalid adapter path: ${path}`);
  return clean.split("/").map(encodeURIComponent).join("/");
}

async function httpJson(
  options: HttpAdapterOptions,
  url: string,
  init: RequestInit & { headers?: Record<string, string> },
): Promise<ExecutionResult> {
  const fetchFn = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...init, redirect: "manual", signal: controller.signal });
    if (res.status >= 300 && res.status < 400) return { ok:false, error:`adapter redirect refused: HTTP ${res.status}` };
    const buf = await res.arrayBuffer();
    if (buf.byteLength > (options.maxResponseBytes ?? 1_000_000)) return { ok:false, error:"adapter response too large" };
    const text = new TextDecoder().decode(buf);
    let body: unknown = text;
    try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${String(redactSecrets(typeof body === "string" ? body : JSON.stringify(body))).slice(0, 500)}` };
    return { ok: true, output: redactSecrets(body) };
  } catch (err) {
    return { ok: false, error: String(redactSecrets(err instanceof Error ? err.message : String(err))) };
  } finally {
    clearTimeout(timer);
  }
}

function secret(options: HttpAdapterOptions, name: string): string {
  const value = (options.secretProvider ?? envSecretProvider)(name);
  if (!value) throw new Error(`missing adapter secret: ${name}`);
  return value;
}

// ── Composio connector ──────────────────────────────────────────────────────

export interface ComposioOptions extends HttpAdapterOptions {
  baseUrl?: string;
  apiKeySecret?: string;
  /** tenantId -> connected account id, optionally per tool slug. */
  connectedAccountId?: (tenantId: string, tool: string) => string | undefined;
}

export class ComposioConnector implements ConnectorAdapter {
  readonly kind = "composio";
  private readonly baseUrl: string;
  constructor(private readonly options: ComposioOptions = {}) {
    this.baseUrl = assertBaseUrl(options.baseUrl ?? "https://backend.composio.dev", options.allowInsecureHttp, options.allowPrivateHosts);
  }
  async call(call: ConnectorCall): Promise<ExecutionResult> {
    try {
      const connected = this.options.connectedAccountId?.(call.tenantId, call.tool);
      return await httpJson(this.options, `${this.baseUrl}/api/v3.1/tools/execute/${encodeURIComponent(call.tool)}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": secret(this.options, this.options.apiKeySecret ?? "COMPOSIO_API_KEY"),
          ...(call.idempotencyKey ? { "idempotency-key": call.idempotencyKey } : {}),
        },
        body: JSON.stringify({
          user_id: call.connectorIdentity,
          arguments: call.input ?? {},
          ...(connected ? { connected_account_id: connected } : {}),
        }),
      });
    } catch (err) {
      return { ok: false, error: String(redactSecrets(err instanceof Error ? err.message : String(err))) };
    }
  }
}

// ── Frappe connector/executor ───────────────────────────────────────────────

export interface FrappeSiteConfig {
  baseUrl: string;
  apiKeySecret: string;
  apiSecretSecret: string;
}
export interface FrappeOptions extends HttpAdapterOptions {
  /** Tenant -> Frappe site. Site-per-tenant is the isolation boundary. */
  siteForTenant: (tenantId: string) => FrappeSiteConfig | undefined;
  /** Harbor tool -> Frappe method/doctype mapping. */
  toolMap?: Record<string, { method?: string; doctype?: string; action?: "create" | "read" | "update" | "list" | "workflow" }>;
}

export class FrappeConnector implements ConnectorAdapter, ExecutorAdapter {
  readonly kind = "frappe";
  constructor(private readonly options: FrappeOptions) {}

  private site(tenantId: string): { baseUrl: string; headers: Record<string, string> } {
    const cfg = this.options.siteForTenant(tenantId);
    if (!cfg) throw new Error(`no Frappe site configured for tenant ${tenantId}`);
    return {
      baseUrl: assertBaseUrl(cfg.baseUrl, this.options.allowInsecureHttp, this.options.allowPrivateHosts),
      headers: {
        "content-type": "application/json",
        authorization: `token ${secret(this.options, cfg.apiKeySecret)}:${secret(this.options, cfg.apiSecretSecret)}`,
      },
    };
  }

  async call(call: ConnectorCall): Promise<ExecutionResult> {
    try {
      const site = this.site(call.tenantId);
      const mapped = this.options.toolMap?.[call.tool];
      const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
      const headers = { ...site.headers, ...(call.idempotencyKey ? { "idempotency-key": call.idempotencyKey } : {}) };
      if (!mapped) return { ok: false, error: `no Frappe mapping for tool ${call.tool}` };
      if (mapped.method) {
        const method = mapped.method;
        if (!/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/.test(method)) return { ok: false, error: "invalid Frappe method" };
        return httpJson(this.options, `${site.baseUrl}/api/method/${method}`, {
          method: "POST", headers, body: JSON.stringify(input.args ?? input),
        });
      }
      const doctype = mapped.doctype ?? "";
      if (!doctype) return { ok: false, error: `no Frappe doctype mapping for tool ${call.tool}` };
      const action = mapped.action ?? (call.tool.endsWith(".read") ? "read" : call.tool.endsWith(".update") ? "update" : call.tool.endsWith(".list") ? "list" : "create");
      const encoded = encodeURIComponent(doctype);
      if (action === "read") {
        const name = String(input.name ?? "");
        if (!name) return { ok: false, error: "Frappe read requires name" };
        return httpJson(this.options, `${site.baseUrl}/api/resource/${encoded}/${encodeURIComponent(name)}`, { method: "GET", headers });
      }
      if (action === "list") {
        const qs = new URLSearchParams();
        if (input.filters) qs.set("filters", JSON.stringify(input.filters));
        if (input.fields) qs.set("fields", JSON.stringify(input.fields));
        qs.set("limit_page_length", String(Math.min(100, Math.max(1, Number(input.limit) || 20))));
        return httpJson(this.options, `${site.baseUrl}/api/resource/${encoded}?${qs}`, { method: "GET", headers });
      }
      if (action === "update") {
        const name = String(input.name ?? "");
        if (!name) return { ok: false, error: "Frappe update requires name" };
        return httpJson(this.options, `${site.baseUrl}/api/resource/${encoded}/${encodeURIComponent(name)}`, {
          method: "PUT", headers, body: JSON.stringify(input.data ?? input),
        });
      }
      if (action === "workflow") {
        return httpJson(this.options, `${site.baseUrl}/api/method/frappe.model.workflow.apply_workflow`, {
          method: "POST", headers, body: JSON.stringify({ doc: input.doc ?? input, action: input.action }),
        });
      }
      return httpJson(this.options, `${site.baseUrl}/api/resource/${encoded}`, {
        method: "POST", headers, body: JSON.stringify(input.data ?? input),
      });
    } catch (err) {
      return { ok: false, error: String(redactSecrets(err instanceof Error ? err.message : String(err))) };
    }
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    return this.call({
      tenantId: request.tenantId, connectorIdentity: request.tenantId, tool: "workflow.execute",
      input: request.input, idempotencyKey: request.idempotencyKey,
    });
  }
}

// ── Temporal executor (operator bridge / HTTP API) ──────────────────────────

export interface TemporalOptions extends HttpAdapterOptions {
  /** Operator-run Temporal bridge base URL. Temporal OSS has no simple public REST start-workflow API. */
  bridgeBaseUrl: string;
  bearerSecret?: string;
  namespace?: string;
  taskQueue?: string;
  workflowTypeForContract?: (contractId: string) => string;
}

export class TemporalExecutor implements ExecutorAdapter {
  readonly kind = "temporal";
  private readonly baseUrl: string;
  constructor(private readonly options: TemporalOptions) {
    this.baseUrl = assertBaseUrl(options.bridgeBaseUrl, options.allowInsecureHttp, options.allowPrivateHosts);
  }
  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    try {
      const workflowId = `harbor-${createHash("sha256").update(`${request.tenantId}:${request.principal}:${request.contractId}@${request.contractVersion}:${request.idempotencyKey}:${createHash("sha256").update(JSON.stringify(request.input ?? null)).digest("hex")}`).digest("hex").slice(0, 32)}`;
      return await httpJson(this.options, `${this.baseUrl}/workflows/start`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.bearerSecret ? { authorization: `Bearer ${secret(this.options, this.options.bearerSecret)}` } : {}),
          "idempotency-key": request.idempotencyKey,
        },
        body: JSON.stringify({
          namespace: this.options.namespace ?? "default",
          taskQueue: this.options.taskQueue ?? "harbor",
          workflowType: this.options.workflowTypeForContract?.(request.contractId) ?? request.contractId,
          workflowId,
          input: request.input,
          tenantId: request.tenantId,
          contractId: request.contractId,
          contractVersion: request.contractVersion,
        }),
      });
    } catch (err) {
      return { ok: false, error: String(redactSecrets(err instanceof Error ? err.message : String(err))) };
    }
  }
}

// ── Windmill executor ───────────────────────────────────────────────────────

export interface WindmillOptions extends HttpAdapterOptions {
  baseUrl: string;
  workspace: string;
  tokenSecret?: string;
  /** contractId -> script/flow path. Prefix f/ for flows, p/ for scripts in mapping values. */
  pathForContract: (contractId: string) => string | undefined;
  waitForResult?: boolean;
}

export class WindmillExecutor implements ExecutorAdapter {
  readonly kind = "windmill";
  private readonly baseUrl: string;
  constructor(private readonly options: WindmillOptions) {
    this.baseUrl = assertBaseUrl(options.baseUrl, options.allowInsecureHttp, options.allowPrivateHosts);
  }
  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    try {
      const path = this.options.pathForContract(request.contractId);
      if (!path) return { ok: false, error: `no Windmill path mapped for contract ${request.contractId}` };
      const headers = {
        "content-type": "application/json",
        authorization: `Bearer ${secret(this.options, this.options.tokenSecret ?? "WINDMILL_TOKEN")}`,
        "idempotency-key": request.idempotencyKey,
      };
      const started = await httpJson(this.options, `${this.baseUrl}/api/w/${encodeURIComponent(this.options.workspace)}/jobs/run/${safePath(path)}`, {
        method: "POST", headers, body: JSON.stringify(request.input ?? {}),
      });
      if (!started.ok || !this.options.waitForResult) return started;
      const jobId = typeof started.output === "string" ? started.output : (started.output as any)?.id;
      if (!jobId) return started;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const result = await httpJson(this.options, `${this.baseUrl}/api/w/${encodeURIComponent(this.options.workspace)}/jobs_u/completed/get_result/${encodeURIComponent(String(jobId))}`, { method: "GET", headers });
        if (result.ok) return result;
        await new Promise((r)=>setTimeout(r, 500));
      }
      return { ok: true, output: { jobId, status: "accepted" } };
    } catch (err) {
      return { ok: false, error: String(redactSecrets(err instanceof Error ? err.message : String(err))) };
    }
  }
}

// ── n8n executor (webhook) ──────────────────────────────────────────────────

export interface N8nOptions extends HttpAdapterOptions {
  baseUrl: string;
  webhookSecret?: string;
  webhookHeader?: string;
  pathForContract: (contractId: string) => string | undefined;
}

export class N8nExecutor implements ExecutorAdapter {
  readonly kind = "n8n";
  private readonly baseUrl: string;
  constructor(private readonly options: N8nOptions) {
    this.baseUrl = assertBaseUrl(options.baseUrl, options.allowInsecureHttp, options.allowPrivateHosts);
  }
  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    try {
      const path = this.options.pathForContract(request.contractId);
      if (!path) return { ok: false, error: `no n8n webhook mapped for contract ${request.contractId}` };
      const cleanPath = safePath(path);
      return await httpJson(this.options, `${this.baseUrl}/webhook/${cleanPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": request.idempotencyKey,
          ...(this.options.webhookSecret ? { [/^x-[a-z0-9-]+$/i.test(this.options.webhookHeader ?? "x-harbor-webhook-secret") ? (this.options.webhookHeader ?? "x-harbor-webhook-secret") : "x-harbor-webhook-secret"]: secret(this.options, this.options.webhookSecret) } : {}),
        },
        body: JSON.stringify({
          tenantId: request.tenantId, contractId: request.contractId, contractVersion: request.contractVersion,
          input: request.input, idempotencyKey: request.idempotencyKey,
        }),
      });
    } catch (err) {
      return { ok: false, error: String(redactSecrets(err instanceof Error ? err.message : String(err))) };
    }
  }
}
