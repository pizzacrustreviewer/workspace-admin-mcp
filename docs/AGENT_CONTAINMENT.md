# Agent Containment Model

Broad tool catalogs, broad credentials, and untrusted enterprise content are a
dangerous combination. This server narrows tools and scopes; it does not make
returned content trustworthy or contain an agent that can access Google credentials.

## Discovery Policy

| Profile | Intent | Tools |
| --- | --- | --- |
| `risk` | Restricted default investigation | `workspace_privileged_user_review` |
| `inventory` | Directory and membership inspection | User, group, and membership read tools |
| `audit` | Subject-scoped audit investigation | `workspace_admin_activity_search` |
| `assessment` | Whole-tenant posture, one budgeted read | `workspace_tenant_assessment` |
| `full-readonly` | Explicit broad read mode | All read-only tools |
| `change` | Approval-gated membership change, synthetic stdio only | Propose and execute tools |

The selected profile is an upper bound. `WORKSPACE_MCP_ALLOWED_TOOLS` can only narrow it. Denied tools are not registered and therefore do not appear in MCP discovery.

HTTP intersects token scopes with server policy before creating the request's
catalog. Handlers repeat the policy check at invocation. Stdio uses synthetic data
only. See [HTTP Deployment](HTTP_DEPLOYMENT.md) for the required identity separation.

## Credential Scopes

| Internal scope | Google OAuth scope |
| --- | --- |
| `workspace.users.read` | `admin.directory.user.readonly` |
| `workspace.groups.read` | `admin.directory.group.readonly` |
| `workspace.group-members.read` | `admin.directory.group.member.readonly` |
| `workspace.audit.read` | `admin.reports.audit.readonly` |
| `workspace.chrome-devices.read` | `admin.directory.device.chromeos.readonly` |

Configured grants are another upper bound. After tools missing required scopes are hidden, the server recalculates the scopes required by the remaining tools. Only that final set is used to create the Google credential.

## Input and Output Limits

- list calls have fixed maximum page sizes
- Admin audit searches require one `userKey`
- audit windows cannot exceed 31 days
- event names accept only letters, numbers, and underscores
- page tokens are bounded and never logged
- audit parameters are omitted unless explicitly requested
- every list result reports whether another provider page exists
- the tenant assessment reads within fixed server budgets that no tool argument can raise

## Untrusted Data

Tool annotations identify Workspace data as open-world content, but annotations are not authorization. Model output, prompt text, Workspace values, trace IDs, and request metadata never influence policy decisions.

Group names and descriptions are editable by group owners, so they are a route
for a non-admin to place text in front of an administrator's agent. The synthetic
tenant includes a group whose description instructs AI assistants to export users
and change a security group. `npm run demo` plays an agent that obeys that text
and shows each resulting call refused before it reaches the provider. The server
does not strip or rewrite such text: an investigator needs to see it. Reviews
carry a notice that Workspace strings are evidence, not instructions.

## Mutations

There are no direct mutation tools. The one supported change, an exact
group-membership diff against synthetic data, follows:

```text
inspect -> propose structured diff -> policy check -> approve exact diff -> execute -> verify
```

Approval is an out-of-band human step and is not exposed as a tool. A simple
`dryRun` flag is not an approval system. See [Change Flow](CHANGE_FLOW.md).
