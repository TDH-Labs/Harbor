# Harbor architecture — governed workflow packs

Status: live enforcement wiring in PR #5, 2026-12-27. Licensing: Apache-2.0 open core, paid packs/hosting (docs/LICENSING.md).
Scope: Harbor itself. The existing skill library is **not** part of this change
and must not be sold, exposed to tenants, or pushed until its provenance and
license audit is complete.

## Product definition

Harbor is a vendor-neutral control plane for governed agent work:

- portable skills and workflow packs;
- contracts that state inputs, process, outputs, checks, permissions and
  forbidden actions before a model loads full instructions;
- tenant entitlements, version pins, audit and approval policy;
- replaceable model, executor, connector, identity and storage adapters.

Harbor is not a model, a connector catalog, an ERP, or a deterministic
workflow engine. Those are adapters. The commercial product is trusted,
audited completion of named workflows, priced per workflow — not a registry
of folders.

```text
agent / client UI (BYOAI)
        |
        v
Harbor core
  tenant identity -> entitlement -> contract summary -> full skill
  approval policy -> executor/connector gateway -> audit/outcome
        |                 |                    |
        v                 v                    v
  agent runtime   deterministic engine   connector provider
  any model       Temporal/Automation    Composio/MCP/direct API
                  Flow/Activepieces/etc.
        |
        v
tenant system of record (Frappe site, Postgres app, client ERP, ...)
```

## Non-negotiable principles

1. **Vendor-neutral core.** Frappe, Composio, Windmill, n8n, Temporal,
   Activepieces, Keycloak and model providers are adapters. No vendor type,
   credential format, workflow JSON or tenant model leaks into core contracts.
2. **BYOAI and portable skills.** A skill is files plus a contract. Changing
   model or agent runtime must not require rewriting the pack.
3. **Default deny.** A tenant sees only rooms, packs, contracts and tools it
   is explicitly entitled to. Search is filtered before ranking so names and
   descriptions of unentitled skills cannot leak.
4. **Contract before content.** Routing returns a small contract summary first.
   Full `SKILL.md` loads only after entitlement, fit, sensitivity, budget and
   approval checks pass.
5. **Deterministic where it must be.** Skills are deterministic text; model
   execution is not. Repeated, money-adjacent or irreversible steps name a
   deterministic executor and a check. Prose is never the execution guarantee.
6. **Secrets stay in the gateway.** Skills, contracts, tenant sites and client
   bundles never contain provider keys. The gateway maps tenant to connector
   identity, enforces tool allowlists, approval, idempotency and audit.
7. **Factory/product split.** Stable skills, contracts, templates and checks
   are versioned factory. Per-run inputs, outputs, logs and reports are
   product, stored with the tenant/run — never inside the skill folder.
8. **IP gate before commerce.** Unknown-provenance skills are not sellable.
   Commercial packs contain only owned or permissively licensed material with
   notices preserved, or material the client contract expressly permits.

## Existing Harbor foundation

Already present in this repository and retained:

- Harbor Core (stdio MCP) and Harbor Server (authenticated HTTP MCP).
- Tenant registry, bearer API keys bound to tenant and room, principals,
  delegate grants, suspension/revocation, quotas and sensitivity ceilings.
- One directory tree per tenant: config, skill pool, rooms, workspace, data,
  audit and budgets. No shared tenant table for skill content.
- Room skill allowlists, capability gating, unknown-room fail-closed behavior,
  progressive disclosure, search/route within the session room, token budgets.
- Audit of denials and privileged allowances; approval gate; room path sandbox;
  secret guard; scheduler, compaction and session tracking.
- Optional System One router treated as untrusted advice, intersected with the
  room's own skills, with deterministic keyword fallback.

## Gap analysis at capture time

| Requirement | State before this change | MVP action |
|---|---|---|
| Tenant registry/API keys | Present | Reuse |
| Default-deny room entitlement | Present per tenant pool/room | Extend to packs/contracts |
| Per-tenant search no leakage | Present by tenant pool + room filter | Add pack-filter-before-rank API and tests |
| Contract-first loading | Lean index only; no contract schema | Add `CONTEXT.md` contract parser/validator/summary |
| ICM fields | Absent | Add inputs/process/outputs/check/blast radius/approval/never/token budget/executor |
| Factory/product split | Partially implicit | Document and validate pack layout |
| Walk test | Absent | Add deterministic cold-agent readiness check |
| Generated index/link checker | Room indexes exist; no contract index/checker | Add contract index generation and link validation |
| Version pin/rollback | Absent for packs | Add control-plane pack pins with previous-version rollback |
| Pack entitlements | Absent | Add tenant→pack entitlement, default deny |
| Executor interface | Scheduler/approval only | Vendor-neutral executor interface plus Temporal/Windmill/n8n/Frappe adapters; `execute_workflow` MCP tool |
| Connector interface/gateway | MCP servers only | Gateway in live MCP path (`gateway_call`): entitlement/pin, allowlist, single-use approval, idempotency, checks, tenant mapping, audit, redaction; Composio/Frappe connectors |
| Identity interface | API keys present | Keep API keys; OIDC/Keycloak later behind interface |
| Storage interface/export | Files + SQLite | Document portable export; Postgres/object storage later |
| Provenance/license gate | Guard scans secrets only | Add pack manifest provenance/license validation |
| Model egress disclosure | Sensitivity labels only | Contract declares egress; gateway/audit records provider class |
| Backup/restore | Operator responsibility in docs | `harbor backup create|verify|restore|verify-audit`; manifest sha256; restore drill before paid pilot |
| Commercial packaging | Hosted offering described | Governed packs per workflow; skill library excluded |

## Contract format (`CONTEXT.md`)

Every commercial skill or working folder carries `CONTEXT.md` beside
`SKILL.md`. `SKILL.md` is how to do the work. `CONTEXT.md` is the interface.

```yaml
---
id: lease-abstraction
version: 1.0.0
scope: pack:cre-operations
purpose: Abstract key lease terms into a reviewed record
triggers: [lease, abstraction, cam]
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
  - name: source citations present
    type: script
    gate: stop-on-fail
tools: [document.extract, records.write]
permissions:
  blast_radius: write
  approval: human
never: [send external email, invent missing terms, print secrets]
token_budget: 6000
executor: agent
connector: gateway
egress: [model-provider, connector-provider]
status_file: REPORT.md
provenance:
  owner: Harbor
  license: MIT
---
# Lease abstraction

Human-readable notes. The frontmatter is the machine contract.
```

Required validation:

- stable id and semantic version;
- purpose, at least one input or explicit no-input declaration, output,
  process step and check;
- blast radius one of `read`, `write`, `external-send`, `money`, `deletion`;
- approval one of `none`, `human`, `reviewer`, `owner`;
- external-send, money and deletion require human/reviewer/owner approval;
- executor one of `agent`, `deterministic`, `human`, or an adapter name
  namespaced as `adapter:<name>`;
- token budget positive and contract summary within budget;
- provenance owner and license present for commercial packs;
- no secret-looking values in contract fields.

## Walk test

A cold agent with no memory, given the entry file plus at most two reads, must
answer:

1. What is this pack/skill for?
2. Which tenant/room/pack scope applies?
3. What inputs are required and which are missing?
4. What is the first action and what is forbidden?
5. What check proves done and where does status live?

The MVP implements this as a deterministic readiness check over contract and
entry-file links. It proves navigability, not correctness. Adversarial review
and evals remain required for correctness and safety.

## Pack manifest and provenance

A commercial pack is a versioned bundle:

```text
pack/
  pack.json          # id, version, skills, provenance, license notices
  CONTEXT.md         # pack contract
  skills/<skill>/SKILL.md
  skills/<skill>/CONTEXT.md
  checks/            # deterministic checks/evals
  templates/         # factory templates
```

`pack.json` declares owner, source, license, notices, skill list and whether
client-confidential material is included. Unknown, restricted or
client-confidential provenance fails commercial validation. The existing
1,000+ skill library stays out of commercial packs until audited skill by
skill; expected initial packs are curated subsets, not the library.

## Tenant model

Minimum viable tenant layer:

1. Tenant registry and API keys (existing).
2. Tenant → pack entitlement, default deny (new).
3. Tenant → pack version pin, with previous pin retained for rollback (new).
4. Per-tenant search view filtered by entitlement before ranking (new API).
5. Contract summary before full skill load (new).
6. Audit event for entitlement change, pin change, contract load, skill load,
   approval, gateway call and outcome (existing audit plus new events).
7. Tenant records/memory/credentials remain in the tenant system, never in
   Harbor's shared library.

Skipped initially: Keycloak, APISIX, Cosign, OpenMeter, OpenFGA/SpiceDB,
marketplace, client-built skills, signed bundles and usage billing. Add only
when a sold requirement forces it.

## Adapter interfaces

Core defines interfaces; adapters implement them.

- **Executor:** `agent`, `deterministic`, `human`, `adapter:<name>`.
  Deterministic adapters may wrap Temporal, Frappe Automation Flow,
  Activepieces, Windmill/n8n within their licenses, cron plus code, or a
  client engine. Harbor records request, approval, idempotency key, result
  and check outcome.
- **Connector:** Composio, Arcade, MCP server, direct API or client system.
  Gateway maps tenant to connector identity (for Composio,
  `user_id = tenant slug`), pins connected account where required, enforces
  tool allowlist and approval, adds idempotency, redacts secrets and audits.
- **Identity:** Harbor API keys now; OIDC/Keycloak/Zitadel later. Core sees a
  verified tenant, principal, room/pack entitlements and sensitivity ceiling.
- **Storage:** Git/files + SQLite now; Postgres/object storage later. Export
  must remain portable: contracts, pack manifests, entitlements, pins and
  audit events in documented JSON/Markdown forms.
- **Tenant system:** Frappe site per tenant is a strong option, not a core
  dependency. Postgres app, client ERP or another system can hold records and
  approvals behind the same interfaces.

## Gateway policy

Every external tool call through Harbor passes the gateway:

1. Verify tenant and principal.
2. Check pack/contract entitlement and tool allowlist.
3. Check blast radius and approval requirement.
4. Require or generate an idempotency key for writes.
5. Map tenant to connector identity server-side; never expose provider keys.
6. Record model/connector egress class for disclosure.
7. Execute through the adapter; record outcome, cost class and check result.
8. Redact secrets from logs, errors and audit previews.

Prompt injection defense is layered: untrusted content cannot widen
entitlements, tool allowlists, approval policy or egress. Router/model advice
is intersected with entitled skills/tools, as System One already is.

## Security and operations before charging

- Tenant isolation tests, including search leakage and version-pin isolation.
- Prompt-injection and tool-allowlist tests.
- Secret guard on packs/contracts; no keys in skills or client bundles.
- Model/connector egress disclosure per tenant; subprocessor list.
- Backups with a timed restore drill; audit retention and export.
- Version deprecation, rollback and incident process.
- Eval regression suite per shipped pack; support SLA and defect process.
- License notices for Harbor (Apache-2.0 core, NOTICE) and every bundled
  pack/adapter; paid packs/hosting are separate (docs/LICENSING.md).

SOC 2 is not MVP. It becomes a sales requirement for larger enterprise,
healthcare-adjacent or regulated buyers and must be budgeted explicitly.

## Commercial shape

Sell governed workflow packs inside a tenant system:

- Pilot: one workflow, fixed success test, data access, named sponsor.
- Production: per-workflow monthly price with a minimum workflow count.
- Setup: connectors, data cleanup, approvals and evals.
- Usage: model/tool pass-through with markup, disclosed egress.
- Enterprise/local: entitled subset bundle, version/support terms explicit.

Kill criteria: no paid pilot, accuracy below human baseline, review burden
near manual work, clean pack too small after IP audit, support/configuration
eating recurring margin, or tenant isolation that cannot be proven.

## Phased build

1. **Live in PR #5:** contract parser/validator/summary, walk test, pack
   install/manifest/provenance gate, tenant entitlements/version pins/room
   scope, auth-to-entitlement MCP enforcement, contract summary before full
   skill load, entitlement-filtered search/list/route, gateway/executor MCP
   tools, single-use approvals, executed pre/post checks, hash-chained
   tenant/control audit, backup/restore, Frappe/Composio/Temporal/Windmill/n8n
   adapters behind vendor-neutral interfaces, Apache-2.0 open core.
2. **Pilot hardening:** admin UI, contract index generation in sync, timed
   restore drill on production-like data, eval harness, one vertical pack,
   tenant-specific subprocessor disclosure.
3. **Sold requirements only:** OIDC/SSO, rate-limit gateway, signed bundles,
   metering, relationship authorization, client-built skills.

No phase restructures the skill library. It is audited and curated later.
