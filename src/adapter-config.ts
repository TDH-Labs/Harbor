/**
 * adapter-config.ts — operator adapter configuration for Harbor Server.
 *
 * The config file names vendors, endpoints, mappings and SECRET NAMES only.
 * Secret values come from the environment/secret store at call time.
 */
import { readFileSync } from "node:fs";

import type { ConnectorAdapter, ExecutorAdapter } from "./adapters.ts";
import type { BlastRadius } from "./contracts.ts";
import { ComposioConnector, FrappeConnector, N8nExecutor, TemporalExecutor, WindmillExecutor } from "./vendor-adapters.ts";

export interface AdapterConfigResult {
  connector?: ConnectorAdapter;
  executors?: Record<string, ExecutorAdapter>;
  toolRisk?: Record<string, BlastRadius>;
  requireToolRisk?: boolean;
  packBindings?: Record<string, { connectorKind?: string; executors?: string[] }>;
  connectorIdentity?: (tenantId: string) => string;
}
const SECRET_NAME_RE = /^(HARBOR|COMPOSIO|FRAPPE|TEMPORAL|WINDMILL|N8N)_[A-Z0-9_]+$/;
function checkSecretName(name: unknown): void {
  if (name !== undefined && (typeof name !== "string" || !SECRET_NAME_RE.test(name))) throw new Error(`adapter secret name must match HARBOR_/COMPOSIO_/FRAPPE_/TEMPORAL_/WINDMILL_/N8N_ prefix: ${String(name)}`);
}
function checkKeys(obj: any, allowed: string[], where: string): void {
  for (const k of Object.keys(obj ?? {})) if (!allowed.includes(k)) throw new Error(`unknown adapter config key ${where}.${k}`);
}

export function loadAdapterConfig(path: string): AdapterConfigResult {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
  checkKeys(raw, ["connector","executors","toolRisk","connectorIdentity","packBindings","allowUnregisteredTools"], "adapter");
  const result: AdapterConfigResult = { requireToolRisk: raw.allowUnregisteredTools !== true };
  if (raw.packBindings) result.packBindings = raw.packBindings;
  if (raw.toolRisk) {
    for (const [tool, risk] of Object.entries(raw.toolRisk)) {
      if (!["read","write","external-send","money","deletion"].includes(String(risk))) throw new Error(`invalid toolRisk for ${tool}: ${String(risk)}`);
    }
    result.toolRisk = raw.toolRisk;
  }
  if (raw.connectorIdentity && typeof raw.connectorIdentity === "object") {
    const map = raw.connectorIdentity as Record<string, string>;
    result.connectorIdentity = (tenantId) => map[tenantId] ?? tenantId;
  }
  const connector = raw.connector;
  if (connector) checkKeys(connector, ["kind","baseUrl","apiKeySecret","connectedAccounts","sites","toolMap"], "connector");
  checkSecretName(connector?.apiKeySecret);
  for (const site of Object.values(connector?.sites ?? {}) as any[]) { checkSecretName(site.apiKeySecret); checkSecretName(site.apiSecretSecret); }
  if (connector?.kind === "composio") {
    const accounts = connector.connectedAccounts ?? {};
    result.connector = new ComposioConnector({
      ...(connector.baseUrl ? { baseUrl: connector.baseUrl } : {}),
      ...(connector.apiKeySecret ? { apiKeySecret: connector.apiKeySecret } : {}),
      connectedAccountId: (tenantId, tool) => accounts[`${tenantId}:${tool}`] ?? accounts[tenantId],
    });
  } else if (connector?.kind === "frappe") {
    result.connector = new FrappeConnector({
      siteForTenant: (tenantId) => connector.sites?.[tenantId],
      ...(connector.toolMap ? { toolMap: connector.toolMap } : {}),
    });
  } else if (connector) {
    throw new Error(`unknown connector kind: ${connector.kind}`);
  }

  const executors: Record<string, ExecutorAdapter> = {};
  for (const [name, cfg] of Object.entries(raw.executors ?? {}) as Array<[string, any]>) {
    checkKeys(cfg, ["kind","bridgeBaseUrl","baseUrl","workspace","bearerSecret","tokenSecret","webhookSecret","webhookHeader","namespace","taskQueue","workflowTypes","paths","waitForResult","sites","toolMap"], `executors.${name}`);
    checkSecretName(cfg.bearerSecret); checkSecretName(cfg.tokenSecret); checkSecretName(cfg.webhookSecret);
    if (cfg.webhookHeader && !/^x-[a-z0-9-]+$/i.test(cfg.webhookHeader)) throw new Error("webhookHeader must be x-* header");
    for (const site of Object.values(cfg.sites ?? {}) as any[]) { checkSecretName(site.apiKeySecret); checkSecretName(site.apiSecretSecret); }
    if (cfg.kind === "temporal") {
      executors[name] = new TemporalExecutor({
        bridgeBaseUrl: cfg.bridgeBaseUrl,
        ...(cfg.bearerSecret ? { bearerSecret: cfg.bearerSecret } : {}),
        ...(cfg.namespace ? { namespace: cfg.namespace } : {}),
        ...(cfg.taskQueue ? { taskQueue: cfg.taskQueue } : {}),
        workflowTypeForContract: (contractId) => cfg.workflowTypes?.[contractId] ?? contractId,
      });
    } else if (cfg.kind === "windmill") {
      executors[name] = new WindmillExecutor({
        baseUrl: cfg.baseUrl, workspace: cfg.workspace,
        ...(cfg.tokenSecret ? { tokenSecret: cfg.tokenSecret } : {}),
        ...(cfg.waitForResult ? { waitForResult: true } : {}),
        pathForContract: (contractId) => cfg.paths?.[contractId],
      });
    } else if (cfg.kind === "n8n") {
      executors[name] = new N8nExecutor({
        baseUrl: cfg.baseUrl,
        ...(cfg.webhookSecret ? { webhookSecret: cfg.webhookSecret } : {}),
        ...(cfg.webhookHeader ? { webhookHeader: cfg.webhookHeader } : {}),
        pathForContract: (contractId) => cfg.paths?.[contractId],
      });
    } else if (cfg.kind === "frappe") {
      executors[name] = new FrappeConnector({
        siteForTenant: (tenantId) => cfg.sites?.[tenantId],
        ...(cfg.toolMap ? { toolMap: cfg.toolMap } : {}),
      });
    } else {
      throw new Error(`unknown executor kind for ${name}: ${cfg.kind}`);
    }
  }
  if (Object.keys(executors).length) result.executors = executors;
  return result;
}
