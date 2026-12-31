# Architecture

## System Boundary

The server exposes a synthetic stdio demo, including an approval-gated change
flow against synthetic data, and an experimental read-only authenticated HTTP service. The service can retrieve Google Workspace data through a separate
credential; handlers normalize provider responses into structured MCP results.

```text
MCP client
  -> HTTP JWT verification + scope intersection (or synthetic stdio negotiation)
  -> tools/call span
  -> server-side tool policy span
  -> thin MCP handler
  -> WorkspaceAdminClient
  -> synthetic fixtures OR Google API client span
  -> Directory API / Reports API (HTTP service only)
```

## Control Flow

`serveStdio` creates one MCP server for the negotiated connection era. Startup policy determines which tools are registered. Every handler repeats the authorization check before calling the provider client.

HTTP creates a fresh server per request after validating the access token and
intersecting its scopes with configured policy. The Google factory sees only that
policy, never the inbound token. Tenant and delegated administrator are fixed by
service configuration. Per-investigation grants and durable principal audit remain
unimplemented. Stdio does not instantiate Google authentication.

## Provider Boundary

`WorkspaceAdminClient` owns Google behavior. MCP handlers do not construct Google requests or interpret raw provider schemas. This keeps authorization and protocol code separate from provider mapping and allows fixture-based tests to exercise pagination, event normalization, and tracing without live credentials.

All list calls return:

```text
items + resultCount + nextPageToken + complete
```

No sampled result is described as a domain-wide total.

## Privileged-User Review

The default `risk` profile exposes one composed investigation tool. It retrieves an exact user, that user's group memberships, and a bounded Admin audit window. Findings come from four fixed rules over provider fields: administrator rights on a suspended or archived account, an administrator without 2-Step Verification, 2-Step Verification not enforced for an administrator, and a dormant or never-used administrator. Every review also lists the evidence it could not collect.

The server does not infer risk from group names or broad event-name regular expressions. The single-user review does not count administrators. The tenant assessment does, with two rules against stated thresholds (one super administrator, or more than four); see [Tenant Assessment](TENANT_ASSESSMENT.md).

## Trace Context

The server accepts W3C `traceparent` from MCP request metadata and starts nested tool, policy, and Google API spans. `tracestate` and baggage are dropped at the trust boundary. Prompts, arguments, Workspace records, emails, tokens, page tokens, and response bodies are never span attributes.

## Future Remote Layer

Before remote deployment or write operations, add:

- deployment verification of the implemented HTTP and JWT authorization boundary
- per-investigation target, field, time, and budget grants
- protected audit records and independently isolated Google credentials
- gateway policy on authenticated method and tool metadata
- bounded retries with deadlines
- durable operation and idempotency records
- exact-diff approval and post-change verification

See [Enterprise Runtime](ENTERPRISE_RUNTIME.md).
