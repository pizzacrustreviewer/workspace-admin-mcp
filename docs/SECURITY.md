# Security

## Current Posture

- Read-only Google scopes. No Google write scope can be derived, and the only mutation path is the approval-gated synthetic change flow
- Restricted default tool catalog
- Tool discovery and invocation checks enforced by server policy
- Google scopes narrowed to the final exposed tools
- Dedicated scope for group membership reads
- Bounded pages and subject-scoped audit windows
- Audit parameters excluded by default
- Structured outputs with completeness markers and explicit evidence gaps
- Redacted JSON logs
- Content-free OpenTelemetry attributes
- Inbound `tracestate` and baggage dropped
- Zod validation for every MCP input and output
- Synthetic-only stdio, without Google authentication
- HTTP JWT access-token verification and scope intersection on every request
- Explicit trusted issuer, JWKS, audience, subject list, Host and Origin

## Required Google Scopes

Authorize only the scopes required by the selected profile:

```text
https://www.googleapis.com/auth/admin.directory.user.readonly
https://www.googleapis.com/auth/admin.directory.group.readonly
https://www.googleapis.com/auth/admin.directory.group.member.readonly
https://www.googleapis.com/auth/admin.reports.audit.readonly
https://www.googleapis.com/auth/admin.directory.device.chromeos.readonly
```

The `risk` profile does not require the group-member scope because its membership lookup uses `groups.list` for one user.

## Threat Model

| Risk | Current mitigation |
| --- | --- |
| Model attempts an identity or access change | Read profiles have no write tools. Under `change`, execution requires a human approval bound to the exact diff hash. |
| Planted text in Workspace data steers the model | Named tools outside the catalog are refused before the provider is called; no tool grants approval. Demonstrated by `npm run demo`. |
| An empty findings list is read as a clean account | Reviews list evidence gaps, including that actions affecting the subject were not searched. |
| Broad catalog increases accidental tool use | Profile-disallowed tools are absent from discovery. |
| Config grants unnecessary provider scopes | Scopes are recalculated from the final exposed catalog. |
| Google data leaks through logs or traces | Logs redact emails and credentials; spans contain allowlisted operational metadata only. |
| Trace metadata changes authorization | Trace context is correlation-only; only `traceparent` is accepted. |
| A whole-tenant read becomes an unbounded export | The assessment reads within server-set budgets and returns counts with capped samples. |
| Audit search becomes a bulk export | A subject and maximum 31-day window are required; page size is capped. |
| Partial provider data is mistaken for complete | Results expose `nextPageToken` and `complete`. |
| Model invents security severity | Findings use deterministic provider evidence. |

## Identity Limitation

Local stdio is a synthetic demo only. The HTTP service uses one configured Google
delegated administrator and one tenant. It validates incoming access tokens, but
does not yet restrict each approved caller to an individual investigation target
or persist principal audit records. Do not expose it as a general multi-user service.

A production deployment must isolate the service credentials from the agent's OS
and signing authority and record the initiating principal in protected audit storage.
Neither property is established merely by running HTTP. Inbound MCP tokens are
never passed to Google. See [HTTP Deployment](HTTP_DEPLOYMENT.md).

## Data Handling

All tool outputs are sensitive Workspace administration data. Do not send them to public logs, public model evaluation datasets, or telemetry exporters.
