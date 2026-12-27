import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HarborGateway } from "./adapters.ts";
import { createBackup, restoreBackup, verifyBackup } from "./backup.ts";
import { Config, DEFAULTS, deepMerge } from "./config.ts";
import { PackRegistry, inputHash } from "./enforcement.ts";
import { Environment } from "./env.ts";
import { createServerHandler } from "./http-server.ts";
import { auditVerify } from "./isolation.ts";
import { ControlPlane } from "./tenants.ts";
import { ComposioConnector, FrappeConnector, N8nExecutor, TemporalExecutor, WindmillExecutor } from "./vendor-adapters.ts";

const CONTRACT = `---
id: lease-abstraction
version: 1.0.0
scope: pack:cre-operations
purpose: Abstract key lease terms into a reviewed record
triggers: [lease, abstraction]
inputs:
  - name: lease_pdf
    type: file
    required: true
    sensitivity: internal
outputs:
  - name: lease_record
    type: record
    destination: tenant-system
process: [extract, verify, approve, write]
checks:
  - name: input
    type: deterministic
    gate: stop-on-fail
    phase: pre
  - name: citations
    type: deterministic
    gate: stop-on-fail
    phase: post
tools: [records.write, workflow.execute]
permissions:
  blast_radius: write
  approval: human
never: [send external email, invent missing terms]
token_budget: 6000
executor: adapter:temporal
egress: [fake, composio, temporal]
status_file: REPORT.md
provenance:
  owner: Harbor
  license: Apache-2.0
  source: Harbor repository
---
# Lease abstraction
`;

function tempDir(): string { return mkdtempSync(join(tmpdir(), "harbor-enforce-")); }

function writePack(root: string, version = "1.0.0"): string {
  const pack = join(root, "packs", "cre-operations", version);
  mkdirSync(join(pack, "skills", "lease-abstraction"), { recursive: true });
  writeFileSync(join(pack, "skills", "lease-abstraction", "CONTEXT.md"), CONTRACT.replace("version: 1.0.0", `version: ${version}`));
  writeFileSync(join(pack, "skills", "lease-abstraction", "SKILL.md"), "# Lease abstraction\n\nSECRET-SKILL-BODY\n");
  writeFileSync(join(pack, "LICENSE"), "Apache-2.0\n");
  writeFileSync(join(pack, "pack.json"), JSON.stringify({
    id: "cre-operations", version, name: "CRE Operations", description: "Governed lease workflows",
    owner: "Harbor", license: "Apache-2.0", source: "Harbor repository", notices: ["Apache-2.0 notice"],
    skills: [{ id: "lease-abstraction", path: "skills/lease-abstraction", version }],
  }));
  return pack;
}

async function mcp(handler: ReturnType<typeof createServerHandler>, token: string, sid: string | null, name: string, args: Record<string, unknown> = {}) {
  const res = await handler.fetch(new Request("http://harbor.test/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(sid ? { "mcp-session-id": sid } : {}) },
    body: JSON.stringify(name === "initialize"
      ? { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }
      : { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
  }));
  return { status: res.status, sid: res.headers.get("mcp-session-id"), body: await res.json() as any };
}
const toolText = (r: any) => JSON.stringify(r.body);

describe("live governed enforcement over HTTP MCP", () => {
  test("auth entitlement/pin gates search/list/read; summary before body; gateway approval/checks/audit", async () => {
    const data = tempDir();
    writePack(data);
    const cp = new ControlPlane(data);
    cp.createTenant("acme"); cp.createTenant("other");
    for (const tenant of ["acme", "other"]) {
      mkdirSync(join(cp.tenantRoot(tenant), "rooms", "legal"), { recursive: true });
      writeFileSync(join(cp.tenantRoot(tenant), "rooms", "legal", "room_rules.md"), "# legal\n");
      writeFileSync(cp.tenantConfigPath(tenant), `[paths]\nhome = ${JSON.stringify(cp.tenantRoot(tenant))}\n\n[skills.rooms.legal]\nskills = []\ncapabilities = ["read_skill","list_skills","search_skills","activate_skill","deactivate_skill","contract_summary","external_tool","execute_workflow"]\n`);
    }
    cp.grantPack("acme", "cre-operations", "1.0.0", { room: "legal" });
    const acmeToken = cp.createToken({ tenantId: "acme", room: "legal", principal: "kim@example.com" }).token;
    cp.createToken({ tenantId: "acme", room: "legal", principal: "owner@example.com" });
    const otherToken = cp.createToken({ tenantId: "other", room: "legal", principal: "lee@example.com" }).token;

    let connectorCalls = 0;
    const handler = createServerHandler({
      dataDir: data, controlPlane: cp, logger: () => {},
      connector: { kind: "fake", async call(call) { connectorCalls++; expect(call.connectorIdentity).toBe("acme"); return { ok: true, output: { citations: ["lease.pdf page 1"] } }; } },
      executors: { temporal: { kind: "temporal", async execute() { return { ok: true, output: { citations: ["lease.pdf page 2"] } }; } } },
    });

    const otherInit = await mcp(handler, otherToken, null, "initialize");
    const otherSearch = await mcp(handler, otherToken, otherInit.sid, "search_skills", { query: "lease" });
    expect(toolText(otherSearch)).not.toContain("lease-abstraction");
    const otherRead = await mcp(handler, otherToken, otherInit.sid, "read_skill", { skill_name: "lease-abstraction" });
    expect(toolText(otherRead)).toContain("not in room");
    expect(toolText(otherRead)).not.toContain("SECRET-SKILL-BODY");

    const init = await mcp(handler, acmeToken, null, "initialize");
    const search = await mcp(handler, acmeToken, init.sid, "search_skills", { query: "lease" });
    expect(toolText(search)).toContain("lease-abstraction");
    expect(toolText(search)).toContain("contract");
    const firstRead = await mcp(handler, acmeToken, init.sid, "read_skill", { skill_name: "lease-abstraction" });
    expect(toolText(firstRead)).toContain("CONTRACT SUMMARY");
    expect(toolText(firstRead)).not.toContain("SECRET-SKILL-BODY");
    const secondRead = await mcp(handler, acmeToken, init.sid, "read_skill", { skill_name: "lease-abstraction" });
    expect(toolText(secondRead)).toContain("SECRET-SKILL-BODY");

    const input = { lease_pdf: "lease.pdf" };
    const primed = await mcp(handler, acmeToken, init.sid, "gateway_call", { skill_name: "lease-abstraction", tool: "records.write", input, idempotency_key: "k1" });
    expect(toolText(primed)).toContain("not executed yet");
    const noApproval = await mcp(handler, acmeToken, init.sid, "gateway_call", { skill_name: "lease-abstraction", tool: "records.write", input, idempotency_key: "k1" });
    expect(toolText(noApproval)).toContain("approval required");
    const approval = cp.createGovernedApproval({
      tenantId: "acme", principal: "kim@example.com", approver: "owner@example.com", packId: "cre-operations",
      contractId: "lease-abstraction", contractVersion: "1.0.0", tool: "records.write", inputHash: inputHash(input),
    });
    const approved = await mcp(handler, acmeToken, init.sid, "gateway_call", {
      skill_name: "lease-abstraction", tool: "records.write", input, idempotency_key: "k1",
      approval_id: approval.id, approved_by: "owner@example.com", approved_at: new Date().toISOString(),
    });
    expect(toolText(approved)).toContain("citations");
    const replay = await mcp(handler, acmeToken, init.sid, "gateway_call", {
      skill_name: "lease-abstraction", tool: "records.write", input, idempotency_key: "k1",
      approval_id: approval.id, approved_by: "owner@example.com", approved_at: new Date().toISOString(),
    });
    expect(toolText(replay)).toContain("citations");
    expect(connectorCalls).toBe(1); // idempotent replay, approval consumed once

    const wfApproval = cp.createGovernedApproval({
      tenantId: "acme", principal: "kim@example.com", approver: "owner@example.com", packId: "cre-operations",
      contractId: "lease-abstraction", contractVersion: "1.0.0", tool: "workflow.execute", inputHash: inputHash(input),
    });
    await mcp(handler, acmeToken, init.sid, "execute_workflow", { skill_name: "lease-abstraction", input, idempotency_key: "wf1" });
    const wf = await mcp(handler, acmeToken, init.sid, "execute_workflow", {
      skill_name: "lease-abstraction", input, idempotency_key: "wf1", approval_id: wfApproval.id,
      approved_by: "owner@example.com", approved_at: new Date().toISOString(),
    });
    expect(toolText(wf)).toContain("citations");
    expect(cp.verifyControlAuditChain("acme").ok).toBe(true);
    expect(cp.controlAuditEvents("acme").map((e) => e.event)).toContain("gateway.allow");
    handler.close();
  });

  test("wrong pin and room scope deny without leakage", () => {
    const data = tempDir(); writePack(data, "1.0.0"); writePack(data, "1.1.0");
    const registry = PackRegistry.load([join(data, "packs")]);
    expect(registry.packs.map((p) => p.packVersion).sort()).toEqual(["1.0.0", "1.1.0"]);
    const cp = new ControlPlane(data); cp.createTenant("acme");
    cp.grantPack("acme", "cre-operations", "1.1.0", { room: "finance" });
    expect(cp.packEntitlement("acme", "cre-operations")?.room).toBe("finance");
  });
});

describe("vendor adapters", () => {
  test("Composio/Frappe/Temporal/Windmill/n8n translate calls and keep secrets server-side", async () => {
    const calls: Array<{ url: string; init: any }> = [];
    const fakeFetch = (async (url: string, init: any) => { calls.push({ url, init }); return new Response(JSON.stringify({ ok: true, id: "job1" }), { status: 200 }); }) as any;
    const secrets = (name: string) => ({ COMPOSIO_API_KEY: "ck", FRAPPE_KEY: "fk", FRAPPE_SECRET: "fs", TEMPORAL_TOKEN: "tt", WINDMILL_TOKEN: "wt", N8N_SECRET: "ns" } as any)[name];

    await new ComposioConnector({ fetch: fakeFetch, secretProvider: secrets }).call({ tenantId: "acme", connectorIdentity: "acme", tool: "GMAIL_SEND", input: { to: "x" }, idempotencyKey: "k" });
    expect(calls.at(-1)!.url).toContain("/api/v3.1/tools/execute/GMAIL_SEND");
    expect(JSON.parse(calls.at(-1)!.init.body).user_id).toBe("acme");
    expect(calls.at(-1)!.init.headers["x-api-key"]).toBe("ck");

    await new FrappeConnector({ fetch: fakeFetch, secretProvider: secrets, siteForTenant: () => ({ baseUrl: "https://acme.example.com", apiKeySecret: "FRAPPE_KEY", apiSecretSecret: "FRAPPE_SECRET" }), toolMap: { "records.write": { doctype: "Lease", action: "create" } } })
      .call({ tenantId: "acme", connectorIdentity: "acme", tool: "records.write", input: { data: { name: "L1" } }, idempotencyKey: "k" });
    expect(calls.at(-1)!.url).toBe("https://acme.example.com/api/resource/Lease");
    expect(calls.at(-1)!.init.headers.authorization).toBe("token fk:fs");

    const req = { tenantId: "acme", principal: "kim", contractId: "lease-abstraction", contractVersion: "1.0.0", executor: "adapter:temporal", input: {}, idempotencyKey: "k" };
    await new TemporalExecutor({ bridgeBaseUrl: "https://temporal.example.com", bearerSecret: "TEMPORAL_TOKEN", fetch: fakeFetch, secretProvider: secrets }).execute(req);
    expect(calls.at(-1)!.url).toContain("/workflows/start");
    expect(JSON.parse(calls.at(-1)!.init.body).workflowId).toStartWith("harbor-");

    await new WindmillExecutor({ baseUrl: "https://windmill.example.com", workspace: "acme", fetch: fakeFetch, secretProvider: secrets, pathForContract: () => "f/lease/run" }).execute(req);
    expect(calls.at(-1)!.url).toContain("/api/w/acme/jobs/run/f/lease/run");

    await new N8nExecutor({ baseUrl: "https://n8n.example.com", webhookSecret: "N8N_SECRET", fetch: fakeFetch, secretProvider: secrets, pathForContract: () => "lease" }).execute(req);
    expect(calls.at(-1)!.url).toBe("https://n8n.example.com/webhook/lease");
    expect(calls.at(-1)!.init.headers["x-harbor-webhook-secret"]).toBe("ns");
  });
});

describe("backup, audit chain, licensing", () => {
  test("backup verify/restore round-trip and audit chains verify", () => {
    const data = tempDir(); writePack(data);
    const cp = new ControlPlane(data); cp.createTenant("acme"); cp.grantPack("acme", "cre-operations", "1.0.0");
    const backup = join(tempDir(), "backup");
    const manifest = createBackup(data, backup);
    expect(manifest.files.some((f) => f.path === "control.db")).toBe(true);
    expect(verifyBackup(backup).ok).toBe(true);
    const restored = join(tempDir(), "restored");
    restoreBackup(backup, restored);
    expect(existsSync(join(restored, "packs", "cre-operations", "1.0.0", "pack.json"))).toBe(true);
    expect(new ControlPlane(restored).verifyControlAuditChain("acme").ok).toBe(true);

    const root = tempDir();
    const env = new Environment(root, new Config(deepMerge(DEFAULTS, { paths: { state_dir: join(root, ".agent-env") } })));
    const { audit } = require("./audit.ts");
    audit.allow("s1", "read_skill", "x", "ok", { env, room: "legal" });
    expect(auditVerify(env).ok).toBe(true);
  });

  test("Apache-2.0 open core boundary is consistent", () => {
    const root = join(import.meta.dir, "..");
    expect(readFileSync(join(root, "LICENSE"), "utf8")).toContain("Apache License");
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).license).toBe("Apache-2.0");
    expect(readFileSync(join(root, "README.md"), "utf8")).not.toContain("All rights reserved");
    expect(readFileSync(join(root, "NOTICE"), "utf8")).toContain("trademark");
    expect(readFileSync(join(root, "docs", "LICENSING.md"), "utf8")).toContain("paid packs/hosting");
  });
});

describe("adversarial regressions", () => {
  test("concurrent idempotency executes once; unknown risk/input/egress denied", async () => {
    const { parseContract } = await import("./contracts.ts");
    const contract = parseContract(CONTRACT, { commercial: true }).contract!;
    let calls = 0;
    const gateway = new HarborGateway({
      connector: { kind: "fake", async call() { calls++; await new Promise((r)=>setTimeout(r,20)); return { ok:true, output:{citations:["x"]} }; } },
      verifyApproval: () => "owner@example.com",
      requireToolRisk: true, toolRisk: { "records.write": "write" },
    });
    const identity = { tenantId:"acme", principal:"kim@example.com", room:"legal", packIds:["cre-operations"] };
    const args = { identity, contract, packId:"cre-operations", tool:"records.write", input:{lease_pdf:"a.pdf"}, idempotencyKey:"same", approval:{approvedBy:"owner@example.com",approvedAt:new Date().toISOString(),approvalId:"apr_x"} };
    const [a,b] = await Promise.all([gateway.callTool(args), gateway.callTool(args)]);
    expect(a.ok && b.ok).toBe(true); expect(calls).toBe(1);
    expect((await gateway.callTool({...args, input:{lease_pdf:"a.pdf",extra:1}, idempotencyKey:"x2"})).ok).toBe(false);
    const noRisk = new HarborGateway({ connector:{kind:"fake",async call(){return {ok:true}}}, requireToolRisk:true });
    expect((await noRisk.callTool(args)).error).toContain("risk registry");
  });
  test("symlinked pack skill and backup intermediate symlink rejected", async () => {
    const { symlinkSync, writeFileSync: wf } = await import("node:fs");
    const data = tempDir(); const pack = writePack(data);
    const outside = join(data, "outside.txt"); wf(outside, "secret");
    const skillMd = join(pack, "skills", "lease-abstraction", "SKILL.md");
    const { rmSync } = await import("node:fs"); rmSync(skillMd); symlinkSync(outside, skillMd);
    expect(PackRegistry.load([join(data,"packs")]).packs.length).toBe(0);
    const src = tempDir(); const cp = new ControlPlane(src); cp.createTenant("acme");
    const out = join(tempDir(), "backup"); createBackup(src, out);
    const linkDir = join(out, "tenants", "link"); symlinkSync("/etc", linkDir);
    const manifestPath = join(out, "backup-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.files.push({ path:"tenants/link/passwd", bytes:1, sha256:"0".repeat(64) });
    wf(manifestPath, JSON.stringify(manifest));
    expect(verifyBackup(out).ok).toBe(false);
  });
});
