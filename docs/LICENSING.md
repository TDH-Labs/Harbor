# Harbor licensing — Apache-2.0 open core

Decision: **Apache-2.0 open core, paid packs/hosting.**

## Open core

Harbor core in this repository is licensed under Apache License 2.0.
That includes the control plane, tenant registry, contract/pack validation,
entitlement enforcement, gateway policy, adapter interfaces, concrete
adapter code in this repo, CLI, MCP server, backup/restore and audit code,
unless a file expressly states a different license.

Apache-2.0 permits use, copying, modification, distribution, sublicensing
and sale of the core, subject to license/NOTICE preservation, change notices,
patent terms and trademark limits in the license.

## Paid/proprietary boundary

Not granted by Apache-2.0:

- paid workflow packs and their skills, contracts, templates, checks, evals
  and data;
- hosted Harbor services, operations, support, SLAs and managed updates;
- client-specific packs, tenant data, credentials, connector accounts and
  confidential material;
- Harbor/VibeHard trademarks, logos and product names;
- third-party skills or library material whose provenance/license has not
  been audited and cleared for the use in question.

A pack's own `pack.json` license/provenance controls that pack. Commercial
pack validation requires owned or permissive material with notices, or a
client contract expressly permitting the use. Unknown-provenance skill
library material must not be sold, exposed to tenants, or represented as
Apache-2.0 Harbor core.

## Hosting and adapters

Anyone may self-host the Apache-2.0 core. Paid hosting sells operations,
support, governed packs, connector configuration, approvals, audit,
backups, updates and accountability — not permission to use the core.

Vendor adapters do not relicense vendor services. Frappe Framework is MIT;
ERPNext and other Frappe apps have their own licenses. Composio, Windmill,
n8n, Temporal Cloud and model providers have separate terms. Harbor's
adapter code is Apache-2.0; using a vendor service still requires complying
with that vendor's license/terms, especially where clients build, configure,
white-label or resell through that vendor.

## Contributions

Unless expressly stated otherwise, contributions intentionally submitted for
inclusion in Harbor core are under Apache-2.0, consistent with Section 5 of
the license. Do not submit client-confidential, unknown-provenance, or
incompatibly licensed material.
