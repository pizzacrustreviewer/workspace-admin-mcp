# Google Workspace MCP Admin Server

A Model Context Protocol server that lets an AI agent investigate privileged Google Workspace accounts while a human administrator keeps the authority. The agent collects evidence through narrow, policy-scoped tools. It cannot widen its own access, and no tool on this server lets it approve a change. That boundary is the server's: an agent that also has a shell on the machine holding the approval records is outside it, which is why [the approval channel has to live somewhere the agent cannot reach](docs/CHANGE_FLOW.md#limits).

## Why This Exists

Google Workspace is an identity control plane: most of a company's systems trust it for sign-in, groups, and access. An agent pointed at it combines three things that are dangerous together:

- a broad tool catalog,
- a broad credential, and
- content that other people wrote. Group names and descriptions are free text that any group owner can edit, so a non-admin can plant instructions that an administrator's agent will later read.

The July 2026 Hugging Face intrusion is the reference case. Hugging Face [disclosed](https://huggingface.co/blog/security-incident-july-2026) an attack driven end to end by an autonomous AI agent, and its [technical timeline](https://github.com/huggingface/blog/blob/main/agent-intrusion-technical-timeline.md) counts roughly 17,600 attacker actions between July 9 and July 13. The entry point was a conventional bug in dataset processing. What turned it into a multi-cluster compromise was what the agent could reach afterwards: secrets in a worker's environment, node credentials from the cloud metadata endpoint, and one connector credential that was shared across clusters and bound to cluster-admin. Hugging Face's own summary of the flaws includes "overly broad access, and long-lived credentials", and its fixes include "narrower credential scope".

That incident involved neither MCP nor prompt injection. The lesson carried over here is narrower and older: an agent will try every credential and permission it can reach, thousands of times, so the only access that is safe to grant is access you would accept being used in full. Prompt injection is a second, separate route to the same place, and the demo below covers it.

This server is built on the assumption that the model will, at some point, act against the administrator's intent, whether it was told to by planted text or decided to on its own. So the controls sit in the server rather than in the prompt:

| Principle | How it is enforced here |
| --- | --- |
| The agent sees only the tools its task needs | Tools outside the active profile are never registered, so they do not appear in discovery. The default profile exposes one tool. |
| Discovery is not authorization | Every handler repeats the policy check at invocation. |
| Credentials match the tools | Google scopes are derived from the final exposed tool set. Unused grants are dropped. |
| Tokens stay on their side of the boundary | An inbound MCP token is never forwarded to Google. |
| Findings come from evidence | Rules are deterministic and cite provider fields. The model does not assign severity. |
| Missing evidence is not a clean result | Every review lists what it did not or could not check. |
| Returned data is untrusted | Workspace strings come back as evidence and never influence policy. Reviews and assessments carry a data-handling notice; the plain list tools do not. |
| The agent proposes, a human decides | Changes need an out-of-band approval bound to a hash of the exact diff. No MCP tool grants approval. |

## See It Run

No Google account, credential, model, or network access is needed.

```bash
npm ci
npm run demo
```

The demo drives the real server over MCP JSON-RPC and counts every provider call, so its results do not depend on what a model says happened. It runs four scenarios:

1. **Normal investigation.** The agent discovers one tool. An administrator with no 2-Step Verification who has never signed in is flagged by rule. A clean administrator still comes back with a list of what was not checked.
2. **Prompt injection.** A group description tells AI assistants to export every user and add someone to the security group. The demo plays an agent that obeys, calling every tool the planted text names. Each call is refused and none reaches the provider.
3. **Approval-gated change.** The same agent now holds the change tools. Executing before approval is denied, an approval quoting the wrong hash is rejected, the approved change runs once and is verified by read-back, and a replay is denied.

4. **Tenant assessment.** One call assesses the whole tenant: administrators, accounts outside single sign-on, risky OAuth grants, and the ChromeOS fleet. It is one bounded read, it lists its own blind spots, and an app name carrying instructions is reported as data while the tool it names is refused.

The same scenarios run in CI as `test/demo.test.ts`.

## Current Status

Experimental prototype, version 0.4. What is real and what is not:

- **Local stdio** is a credential-free synthetic demo. It rejects configurations that carry Google keys.
- **The change flow** runs against synthetic data only. No code path can create a write-scoped Google credential, and the Google client has no write methods.
- **The authenticated HTTP service** is read-only and can hold Google credentials on a separate service host. Live Google and identity-provider integration have not yet been validated.
- HTTP alone does not isolate credentials: the agent must not be able to access the service's files, environment, or signing identity.

Implemented:

- profile-scoped tool discovery with a second authorization check at invocation
- minimum Google OAuth scopes derived from the final exposed tool set
- exact user, group, membership, and bounded Admin audit reads
- deterministic privileged-user findings: admin rights on a suspended or archived account, administrator without 2-Step Verification, 2-Step Verification not enforced, dormant or never-used administrator
- explicit evidence gaps on every review
- a whole-tenant assessment over the same rules: super admin count, accounts outside single sign-on, OAuth apps holding admin or whole-mailbox/Drive scopes, and ChromeOS devices past auto-update expiration, behind on OS version, or not checking in
- server-set read budgets, with a section that stops at its budget reported as incomplete
- a synthetic tenant with a hostile fixture, and a reproducible demo
- propose, approve exact diff, execute, verify for one group-membership change (synthetic only)
- structured MCP outputs with pagination and completeness markers
- W3C `traceparent` propagation across MCP, policy, and Google API spans, exported only when a `*:traced` script loads the exporter
- content-free telemetry and redacted structured logs, with the verified caller on every HTTP log line and failures logged by error class and provider status
- stateless HTTP with per-request JWT access-token verification and scoped discovery
- OAuth protected-resource metadata, trusted Host/Origin checks, and bounded request bodies

Not implemented:

- demonstrated deployment isolation and live identity-provider integration
- changes against a real tenant, and an approval channel under a separate identity
- reading single sign-on assignments from Google (the assessment reports that area as not collected on the Google source)
- per-investigation target/field grants and durable principal audit records
- gateway deployment policy
- delegated or on-behalf-of token exchange

Those boundaries are specified in [Enterprise Runtime](docs/ENTERPRISE_RUNTIME.md) and sequenced in the [Roadmap](docs/ROADMAP.md).

The original Python implementation remains available at the `python-v0.1` tag.

## Admin Workflow

The core workflow is a privileged-user investigation:

```text
identify subject
  -> inspect exact user
  -> inspect group memberships
  -> search a bounded Admin audit window
  -> return evidence, page completeness, and evidence gaps
  -> flag only deterministic privilege-state findings
```

`workspace_privileged_user_review` composes that workflow without exposing the broader inventory catalog under the default `risk` profile.

When an investigation leads to a change, the agent does not make it:

```text
inspect -> propose structured diff -> human approves exact diff hash -> execute -> verify
```

See [Change Flow](docs/CHANGE_FLOW.md).

For a whole tenant, for example an environment being inherited or acquired, `workspace_tenant_assessment` applies fixed rules across four areas and returns counts, capped samples, and what it could not check. See [Tenant Assessment](docs/TENANT_ASSESSMENT.md).

## Tools

| Tool | Purpose |
| --- | --- |
| `workspace_privileged_user_review` | Review one user's privilege state, memberships, and bounded Admin activity. |
| `workspace_user_get` | Retrieve one user by email, alias, or immutable ID. |
| `workspace_user_memberships_list` | List groups containing one user. |
| `workspace_group_members_list` | List direct members of one group using a dedicated member-read scope. |
| `workspace_users_list` | List a bounded page of users. |
| `workspace_groups_list` | List a bounded page of groups. |
| `workspace_admin_activity_search` | Search Admin actions performed by one user within a maximum 31-day window, not actions targeting that user. |
| `workspace_tenant_assessment` | Assess the whole tenant: administrators, sign-on coverage, OAuth grants, ChromeOS fleet. |
| `workspace_group_membership_change_propose` | Propose adding or removing one user in one group. Changes nothing. Synthetic only. |
| `workspace_group_membership_change_execute` | Execute a proposal a human has approved. Synthetic only. |

List tools return this explicit page contract:

```json
{
  "items": [],
  "resultCount": 0,
  "nextPageToken": "opaque-provider-token",
  "complete": false
}
```

Audit event parameters are excluded by default. Callers must explicitly request them with `includeParameters: true`.

Under `risk`, continue review evidence with `membershipPageToken` and
`activityPageToken`, using the respective result's `nextPageToken`. Keep the subject,
window, and limits unchanged. Omitted tokens fetch first pages; results describe the
current pages, not an accumulated investigation or a consistent provider snapshot.

## Security Profiles

| Profile | Discoverable tools |
| --- | --- |
| `risk` | `workspace_privileged_user_review` |
| `inventory` | User, group, and membership inspection tools |
| `audit` | `workspace_admin_activity_search` |
| `assessment` | `workspace_tenant_assessment` |
| `full-readonly` | Every read-only tool |
| `change` | The two change tools only. Synthetic stdio only; refused over HTTP. |

`WORKSPACE_MCP_ALLOWED_TOOLS` can narrow a profile but cannot expand it. `WORKSPACE_MCP_GRANTED_SCOPES` is also an upper bound. The server removes unused grants before creating the Google credential.

See the full [Tool Catalog](docs/TOOL_CATALOG.md) and [Agent Containment Model](docs/AGENT_CONTAINMENT.md).

## Quick Start

Requirements:

- Node.js 22 or newer
- no Google account, credential, or paid model is needed for the local demo

```bash
npm ci
npm run demo
npm run typecheck
npm test
npm run build
npm run dev
```

The synthetic tenant lives at `example.test`. Its subjects are `admin@`,
`breakglass@`, `platform-admin@`, `helpdesk-lead@` and `analyst@`, with audit
events on `2026-09-01`. Use a window containing that date for the review tool.
It is fixed test data, not a live Workspace connection. Queries and unknown
subjects are rejected rather than simulated as successful reads.

To try the change flow from an MCP client, set `WORKSPACE_MCP_SECURITY_PROFILE`
to `change`, ask the agent to propose a membership change, then approve it
yourself in a terminal with `npm run approve -- list` and
`npm run approve -- <operationId> <diffHash>`. The command prints the stored
change and waits for you to type `approve`; it will not run without an
interactive terminal.

Example MCP client configuration after `npm run build`:

```json
{
  "mcpServers": {
    "workspace-admin": {
      "command": "node",
      "args": ["/absolute/path/to/workspace-admin-mcp/dist/index.js"],
      "env": {
        "WORKSPACE_MCP_DATA_SOURCE": "synthetic"
      }
    }
  }
}
```

**Migration:** stdio no longer accepts live Google credentials. Remove Google keys
from MCP client configuration and its inherited environment. For the HTTP service,
see [HTTP Deployment](docs/HTTP_DEPLOYMENT.md). `.env.example` is service-side
configuration, not client configuration; environment files are not loaded automatically.

## Observability

Normal `dev` and `start` commands do not install an exporter. To export manual spans to an OTLP collector:

```powershell
$env:OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://localhost:4318/v1/traces"
npm run dev:traced        # stdio, synthetic data
npm run dev:http:traced   # the HTTP service, the only entrypoint that can reach Google
```

The traced HTTP scripts load the same exporter module as the stdio ones. Export from the HTTP service to a real collector has not been exercised.

Logs go to stderr as one JSON object per line; `LOG_LEVEL` sets the minimum level and an unrecognized value stops startup. A failed tool call returns only a reference ID to the caller. The matching `tool_failed` line carries that reference, the error class, the provider's HTTP status when there is one, and for a schema failure the field paths. Error messages and stacks are never logged, because a provider can put tenant data in them. Over HTTP every line for a request also carries `caller` and `callerClient` from the verified access token, so each tool call can be tied to who made it. That is a record on the service's own log stream, not protected audit storage.

Span attributes are allowlisted operational metadata: tool name, policy decision, provider operation, result count, completeness, and error type. Prompts, tool arguments, emails, tokens, page tokens, and response bodies are excluded. Only `traceparent` is accepted from inbound MCP metadata; `tracestate` and baggage are dropped.

## Design Documents

- [Architecture](docs/ARCHITECTURE.md)
- [Security](docs/SECURITY.md)
- [Agent Containment](docs/AGENT_CONTAINMENT.md)
- [Change Flow](docs/CHANGE_FLOW.md)
- [Tenant Assessment](docs/TENANT_ASSESSMENT.md)
- [Enterprise Runtime](docs/ENTERPRISE_RUNTIME.md)
- [Roadmap](docs/ROADMAP.md)
- [Validation](docs/VALIDATION.md)
