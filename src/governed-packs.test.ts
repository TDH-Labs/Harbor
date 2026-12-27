import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HarborGateway, redactSecrets } from "./adapters.ts";
import { buildContractIndex, checkContractLinks, contractSummary, parseContract, walkTest } from "./contracts.ts";
import { searchEntitledContracts, validatePack } from "./packs.ts";
import { ControlPlane } from "./tenants.ts";
import { Config, DEFAULTS, deepMerge } from "./config.ts";
import { Environment } from "./env.ts";
import { createSession } from "./isolation.ts";
import { createMcpServer } from "../integrations/mcp-server.ts";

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
    sensitivity: restricted
outputs:
  - name: lease_record
    type: record
    destination: tenant-system
process: [extract, verify against source, request approval, write record]
checks:
  - name: citations
    type: deterministic
    gate: stop-on-fail
tools: [document.extract, records.write]
permissions:
  blast_radius: write
  approval: human
never: [send external email, invent missing terms]
token_budget: 6000
executor: agent
egress: [fake, composio, temporal]
status_file: REPORT.md
provenance:
  owner: Harbor
  license: MIT
  source: Harbor repository
---
# Lease abstraction
`;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "harbor-governed-"));
}

describe("contracts", () => {
  test("parses and validates a commercial contract; summary is contract-first", () => {
    const parsed = parseContract(CONTRACT, { commercial: true });
    expect(parsed.issues).toEqual([]);
    expect(parsed.contract?.id).toBe("lease-abstraction");
    expect(parsed.contract?.inputs[0]?.sensitivity).toBe("restricted");
    const summary = contractSummary(parsed.contract!);
    expect(summary.blastRadius).toBe("write");
    expect(summary.approval).toBe("human");
    expect(JSON.stringify(summary)).not.toContain("extract, verify");
  });

  test("money/deletion cannot be agent-only or approval-free; secrets rejected", () => {
    const bad = CONTRACT.replace("blast_radius: write", "blast_radius: money").replace("approval: human", "approval: none");
    const parsed = parseContract(bad, { commercial: true });
    expect(parsed.contract).toBeNull();
    expect(parsed.issues.map((i) => i.field)).toContain("permissions.approval");
    expect(parsed.issues.map((i) => i.field)).toContain("executor");
    const secret = parseContract(CONTRACT.replace("owner: Harbor", "owner: Harbor\n  api_key: sk-1234567890abcdefghij"), {
      commercial: true,
    });
    expect(secret.contract).toBeNull();
  });

  test("walk test passes a navigable contract and fails a link maze", () => {
    expect(walkTest("# Entry\n\n[Contract](CONTEXT.md)\n", CONTRACT, { commercial: true }).pass).toBe(true);
    const maze = walkTest("[a](a.md) [b](b.md) [c](c.md)", CONTRACT, { commercial: true });
    expect(maze.pass).toBe(false);
  });

  test("generated index and link checker find contracts and broken links", () => {
    const root = tempDir();
    mkdirSync(join(root, "lease"), { recursive: true });
    writeFileSync(join(root, "lease", "CONTEXT.md"), CONTRACT);
    writeFileSync(join(root, "README.md"), "[ok](lease/CONTEXT.md) [bad](missing.md)\n");
    const index = buildContractIndex(root, { commercial: true });
    expect(index.entries.map((e) => e.id)).toEqual(["lease-abstraction"]);
    expect(index.markdown).toContain("do not hand-edit");
    expect(checkContractLinks(root).map((b) => b.link)).toEqual(["missing.md"]);
  });
});

describe("packs and entitlements", () => {
  test("commercial pack validation enforces provenance and contract ids", () => {
    const root = tempDir();
    mkdirSync(join(root, "skills", "lease-abstraction"), { recursive: true });
    writeFileSync(join(root, "skills", "lease-abstraction", "CONTEXT.md"), CONTRACT);
    writeFileSync(join(root, "skills", "lease-abstraction", "SKILL.md"), "# Lease abstraction\n");
    writeFileSync(join(root, "LICENSE"), "MIT\n");
    writeFileSync(
      join(root, "pack.json"),
      JSON.stringify({
        id: "cre-operations",
        version: "1.0.0",
        name: "CRE Operations",
        description: "Governed lease and vendor workflows",
        owner: "Harbor",
        license: "MIT",
        source: "Harbor repository",
        notices: ["MIT notice"],
        skills: [{ id: "lease-abstraction", path: "skills/lease-abstraction" }],
      }),
    );
    expect(validatePack(root, { commercial: true }).issues).toEqual([]);
    writeFileSync(
      join(root, "pack.json"),
      JSON.stringify({
        id: "cre-operations",
        version: "1.0.0",
        name: "CRE Operations",
        description: "Governed lease and vendor workflows",
        owner: "",
        license: "unknown",
        clientConfidential: true,
        skills: [{ id: "lease-abstraction", path: "skills/lease-abstraction" }],
      }),
    );
    expect(validatePack(root, { commercial: true }).manifest).toBeNull();
  });

  test("search filters by entitlement before ranking — no leakage", () => {
    const contract = parseContract(CONTRACT, { commercial: true }).contract!;
    const packs = [
      { packId: "cre-operations", version: "1.0.0", contracts: [contract] },
      { packId: "secret-pack", version: "1.0.0", contracts: [{ ...contract, id: "secret-lease", purpose: "Secret lease workflow" }] },
    ];
    const results = searchEntitledContracts(packs, new Set(["cre-operations"]), "lease");
    expect(results.map((r) => r.packId)).toEqual(["cre-operations"]);
    expect(JSON.stringify(results)).not.toContain("secret");
  });

  test("control plane pack grant/pin/rollback/revoke is default-deny and audited", () => {
    const cp = new ControlPlane(tempDir());
    cp.createTenant("acme");
    expect(cp.entitledPackIds("acme").size).toBe(0);
    expect(cp.grantPack("acme", "cre-operations", "1.0.0").version).toBe("1.0.0");
    expect(cp.grantPack("acme", "cre-operations", "1.1.0").previousVersion).toBe("1.0.0");
    expect(cp.rollbackPack("acme", "cre-operations")?.version).toBe("1.0.0");
    expect(cp.entitledPackIds("acme")).toEqual(new Set(["cre-operations"]));
    expect(cp.exportTenant("acme").format).toBe("harbor-tenant-export/v1");
    expect(cp.revokePack("acme", "cre-operations")).toBe(true);
    expect(cp.entitledPackIds("acme").size).toBe(0);
    expect(cp.controlAuditEvents("acme").map((e) => e.event)).toContain("pack.rollback");
  });
});

describe("gateway", () => {
  test("enforces entitlement, allowlist, approval, idempotency, mapping and redaction", async () => {
    const contract = parseContract(CONTRACT, { commercial: true }).contract!;
    let calls = 0;
    const audits: string[] = [];
    const gateway = new HarborGateway({
      connector: {
        kind: "fake",
        async call(call) {
          calls++;
          expect(call.connectorIdentity).toBe("acme");
          return { ok: true, output: { token: "sk-1234567890abcdefghij", value: 42, citations: ["lease.pdf page 1"] } };
        },
      },
      audit: (e) => audits.push(`${e.decision}:${e.reason}`),
      verifyApproval: () => true,
    });
    const identity = { tenantId: "acme", principal: "kim@example.com", packIds: ["cre-operations"] };
    expect(
      (await gateway.callTool({ identity, contract, packId: "other", tool: "records.write", input: {}, idempotencyKey: "k1" })).ok,
    ).toBe(false);
    expect(
      (await gateway.callTool({ identity, contract, packId: "cre-operations", tool: "email.send", input: {}, idempotencyKey: "k1" })).ok,
    ).toBe(false);
    expect(
      (await gateway.callTool({ identity, contract, packId: "cre-operations", tool: "records.write", input: { lease_pdf: "lease.pdf" }, idempotencyKey: "k1" })).ok,
    ).toBe(false); // approval required
    const approved = { approvedBy: "owner@example.com", approvedAt: new Date().toISOString() };
    const first = await gateway.callTool({
      identity,
      contract,
      packId: "cre-operations",
      tool: "records.write",
      input: { lease_pdf: "lease.pdf" },
      idempotencyKey: "k1",
      approval: { ...approved, approvalId: "apr_test" },
    });
    const replay = await gateway.callTool({
      identity,
      contract,
      packId: "cre-operations",
      tool: "records.write",
      input: { lease_pdf: "lease.pdf" },
      idempotencyKey: "k1",
      approval: { ...approved, approvalId: "apr_test" },
    });
    expect(first.ok).toBe(true);
    expect(replay).toEqual(first);
    expect(calls).toBe(1);
    expect(JSON.stringify(first)).not.toContain("sk-");
    expect(audits.some((a) => a.includes("idempotent replay"))).toBe(true);
  });

  test("redactSecrets strips bearer and key-shaped values", () => {
    expect(JSON.stringify(redactSecrets({ authorization: "Bearer abc.def", nested: "sk-1234567890abcdefghij" }))).not.toContain("abc.def");
  });
});

describe("server isolation regressions", () => {
  test("strict session cannot see/call operator-host agy tools or ungranted skills", async () => {
    const root = tempDir();
    const skillsDir = join(root, ".agents", "skills");
    for (const name of ["allowed", "ungranted"]) {
      mkdirSync(join(skillsDir, name), { recursive: true });
      writeFileSync(join(skillsDir, name, "SKILL.md"), `---\nname: ${name}\ndescription: lease ${name}\n---\n# ${name}\n`);
    }
    const cfg = new Config(
      deepMerge(DEFAULTS, {
        paths: { state_dir: join(root, ".agent-env"), skills_dir: skillsDir },
        skills: {
          default_room: "general",
          rooms: {
            legal: {
              skills: ["allowed"],
              capabilities: ["read_skill", "list_skills", "search_skills", "activate_skill", "deactivate_skill"],
              budget: 100000,
            },
          },
        },
      }),
    );
    const env = new Environment(root, cfg);
    const session = createSession({ room: "legal", env, strictRoom: true, sessionId: "strict-1" });
    const server = createMcpServer({ env, resolveContext: () => ({ env, session }) });
    const list = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = (list!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("agy_"))).toBe(false);
    const agy = await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "agy_session_search", arguments: { query: "lease" } },
    });
    expect(JSON.stringify(agy)).toContain("operator-host tools require");
    const search = await server.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "search_skills", arguments: { query: "lease" } },
    });
    expect(JSON.stringify(search)).toContain("allowed");
    expect(JSON.stringify(search)).not.toContain("ungranted");
  });
});
