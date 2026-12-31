# Change Flow

The agent collects information and proposes. A human decides. This document
describes the one change the server supports, an exact group-membership change,
and what the reference implementation does and does not prove.

```text
inspect -> propose structured diff -> human approves exact diff hash -> execute -> verify
```

## Steps

| Step | Who | What happens |
| --- | --- | --- |
| Propose | Agent, `workspace_group_membership_change_propose` | The server reads current membership. A proposal that would change nothing is refused. Otherwise it stores one record and returns an operation ID, the diff, an expiry, and a SHA-256 hash. Workspace is not changed. |
| Approve | Human, outside MCP | `npm run approve -- <operationId> <diffHash>` prints the stored change, then asks the human to type `approve`. It refuses to run without an interactive terminal, and a wrong hash is rejected. |
| Execute | Agent, `workspace_group_membership_change_execute` | The server takes only an operation ID. It checks the conditions below, performs the single change, then reads membership back. |
| Verify | Server | The result reports `verified: true` only if the read-back matches the approved diff. |

There is no approve tool. Approval is not reachable from MCP.

The reason shown to the approver is free text written by the proposing agent. It
is labelled as unverified, it is not covered by the hash, and control characters
are refused at proposal and replaced on display. Approve the change line, not
the reason.

## What the Hash Binds

The hash covers the tenant, the proposing principal, the operation ID, the
action, the group, the user, and the expiry. Execution recomputes it from the
stored record and compares it with the hash the human approved, so a record
edited after approval no longer matches.

## Execution Refuses

| Reason | Condition |
| --- | --- |
| `UNKNOWN_OPERATION` | No such proposal. |
| `APPROVAL_REQUIRED` | No human approval is recorded. |
| `APPROVAL_HASH_MISMATCH` | The stored diff, principal, tenant, or expiry differs from what was approved. |
| `PROPOSAL_EXPIRED` | The proposal is older than its expiry (10 minutes by default). |
| `ALREADY_EXECUTED` | The operation has run. It is marked executed before the provider call, so a crash cannot become a silent replay. |
| `PRECONDITION_CHANGED` | Membership changed between approval and execution, so the approved diff no longer describes a change. |
| `PRINCIPAL_MISMATCH` | The proposal belongs to a different principal or tenant. |

Each refusal is a structured result, and none performs a write. `test/changeController.test.ts`
asserts the provider write count for every case.

## Limits

This is a reference implementation of the approval contract, not a production
change system.

- **Synthetic only.** The change scopes have no Google mapping, the Google
  client has no write methods, and the HTTP service refuses the `change` profile.
- **The approval channel is not isolated.** Proposals are JSON files in a local
  directory (`WORKSPACE_MCP_CHANGE_DIR`). An agent with shell or file access on
  the same host can edit the records, and the interactive-terminal check on the
  approval command only raises the cost of running it: a process can allocate a
  terminal. A real deployment needs approval under an identity the agent cannot use.
- **The hash is a checksum, not a signature.** It has no key. It proves the
  record that executes is the record that was approved; it does not prove who
  approved it. The approver name is the local OS username, unverified.
- **No failed state.** A provider error after the record is marked executed
  leaves it marked executed, and the tool call fails with a reference ID.
- **The principal is fixed.** Stdio has no authenticated caller, so proposals are
  bound to a configured synthetic operator.
- **Marking before writing avoids replay, not ambiguity.** If the provider call
  fails after the record is marked executed, the outcome must be reconciled by
  reading provider state. An idempotency record does not guarantee exactly-once
  execution against a real API.
- **One diff.** One user, one group, add or remove. User suspension, role
  assignment, and bulk changes are out of scope.
