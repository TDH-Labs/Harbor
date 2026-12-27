# Egress and subprocessor disclosure

Harbor core is vendor-neutral. Data leaves Harbor only through adapters and
model/agent runtimes the operator or tenant configures.

## Egress classes

Contracts declare egress classes such as `model-provider` and
`connector-provider`. Gateway audit events record the declared egress class,
tenant, principal, contract, tool, decision, reason and idempotency-key hash.
Secrets and raw inputs are not written to gateway audit previews.

## Typical subprocessors when configured

| Adapter/runtime | Data that may leave Harbor | Operator control |
|---|---|---|
| Model provider / agent runtime | Contract summary, loaded skill text, task input/output the agent sends | BYOAI provider choice; sensitivity ceilings; contract egress |
| Composio | Connector tool input, tenant `user_id`, connected-account reference | Gateway allowlist, approval, idempotency; agency key server-side only |
| Frappe site | Records/method args sent to tenant site | Site-per-tenant mapping; API key/secret server-side only |
| Temporal bridge | Workflow input, tenant/contract ids, workflow id | Operator bridge; bearer secret server-side only |
| Windmill | Script/flow args | Workspace/token server-side only; license terms for client use |
| n8n webhook | Workflow payload | Webhook secret server-side only; license terms for client use |
| MCP/direct API | Tool input for that server/API | Room/pack allowlist and gateway policy |

## Rules

- Provider keys live in the gateway/secret store only: never in skills,
  contracts, tenant sites, client bundles, logs or audit previews.
- Untrusted content cannot widen entitlements, tool allowlists, approval
  policy or egress.
- Before charging a tenant, publish the tenant's actual configured
  subprocessors, regions, retention and model-training terms. This file is
  the template, not a substitute for that tenant-specific disclosure.
- Backup/restore and audit export are operator actions; protect backup
  directories as tenant data.

Actual egress is derived from the configured adapter kind and checked against contract egress before a call. Unknown tools are denied when adapter config is used unless allowUnregisteredTools is explicitly true.
