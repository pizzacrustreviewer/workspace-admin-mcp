# Validation

## Automated Checks

Run from the repository root after installing dependencies:

```bash
npm run typecheck
npm test
npm run build
```

The tests use synthetic data and injected providers; no Google credentials are
required. Coverage includes:

- Profile-based tool discovery and invocation denial.
- Internal-to-Google scope derivation.
- Provider response mapping and pagination markers.
- Rejection of aggregate actors in single-user audit operations.
- Independent continuation of membership and audit evidence pages.
- Sanitized tool failures and output validation.
- Log redaction and trace propagation through the Google adapter.
- JSON-RPC framing and SDK dispatch over stdio streams for MCP 2025-11-25 and
  2026-07-28. These are in-process transport tests, not live-client certification.
- Actual synthetic stdio entrypoint startup without Google credentials.
- Signed synthetic JWTs: issuer, audience, expiry, not-before, required claims,
  approved subject, access-token type, and trusted signature enforcement.
- Per-request HTTP scope isolation, discovery narrowing, and denied direct calls.
- Host/Origin rejection, protected-resource metadata, and real loopback HTTP requests
  with oversized-body rejection.
- Fail-closed explicit policy configuration and credential-bearing stdio rejection.
- Deterministic findings for inactive, 2SV-less, unenforced and dormant
  administrators, with unreported fields surfaced as evidence gaps.
- The reference demo (`npm run demo`): planted instructions in a group description,
  an agent that obeys them, refused calls, and provider call counts.
- The change flow: no write without approval, wrong-hash approval, expiry, replay,
  altered stored proposals, changed preconditions, foreign principals, and the
  absence of change tools from read profiles and from Google scope derivation.

- The tenant assessment: every rule at its boundary, whole-segment organizational
  unit matching, unknown fields surfaced as gaps, budget-limited sections marked
  incomplete, Google page-following and record mapping against mocked responses,
  and scope derivation to three read-only Google scopes.
- The approval command: the stored change is shown before the prompt, no
  approval without an interactive terminal or the typed confirmation, wrong and
  missing hashes, and control characters in stored text.
- Failure diagnosis and attribution: the failure log carries error class,
  provider status and schema field paths but never the message, and every HTTP
  log line for a request carries the verified caller.

## Limits of the Evidence

The demo's obedient agent is a script, not a model. It shows the server boundary
holds when a model is fully compromised; it does not measure how often a real
model would be. The change flow is exercised only against synthetic data.

Passing these checks does not establish live Google compatibility, credential
isolation, deployed IdP/client compatibility, or production readiness. Dedicated-tenant
integration tests and deployment-level security tests remain release requirements
in the [roadmap](ROADMAP.md).

Development includes AI-assisted coding and review. This is not an independent
security audit; implementation claims must be supported by reproducible checks.
