# Tenant Assessment

`workspace_tenant_assessment` answers one question about a whole Google Workspace
tenant: where is privilege, access or hardware in a state its owner would not
choose? It is built for an environment you did not set up, such as one being
inherited, audited or acquired.

It reads. It changes nothing, and it does not recommend policy.

## What It Checks

| Area | Rule | Severity | Fires when |
| --- | --- | --- | --- |
| Administrators | `ADMIN_ON_INACTIVE_ACCOUNT` | high | A suspended or archived account still has admin rights |
| | `ADMIN_WITHOUT_2SV` | high | An administrator is not enrolled in 2-Step Verification |
| | `ADMIN_2SV_NOT_ENFORCED` | medium | Enrolled, but policy does not enforce it |
| | `ADMIN_DORMANT` | medium | An active administrator has never signed in, or not in 90 days |
| | `SINGLE_SUPER_ADMIN` | high | Exactly one active super administrator |
| | `SUPER_ADMIN_COUNT_HIGH` | medium | More than four active super administrators |
| Single sign-on | `DIRECT_SIGNIN_WITHOUT_2SV` | high | An active account outside every SSO assignment has no 2-Step Verification |
| | `DIRECT_SIGNIN_ACCOUNTS` | medium | An active account is outside every SSO assignment |
| | `SUPER_ADMINS_BYPASS_SSO` | info | Always, when SSO is in use: super administrators are never redirected to third-party SSO |
| OAuth grants | `OAUTH_ADMIN_SCOPE_GRANTS` | high | An app was granted a scope that can administer the tenant or cloud resources |
| | `OAUTH_BROAD_DATA_GRANTS` | medium | An app was granted a whole mailbox or whole Drive |
| | `OAUTH_GRANT_BY_PRIVILEGED_USER` | high | An administrator made one of those grants on their own account |
| ChromeOS | `CHROMEOS_PAST_AUTO_UPDATE_EXPIRATION` | high | An active device no longer receives updates |
| | `CHROMEOS_AUTO_UPDATE_EXPIRING` | medium | An active device stops receiving updates within 180 days |
| | `CHROMEOS_OS_BEHIND_FLEET` | medium | An active device is more than two major OS versions behind the newest in the fleet |
| | `CHROMEOS_NOT_CHECKING_IN` | medium | An active device has not synced policy in over 30 days |

The four per-account administrator rules are the same code the single-user
review runs, so an account is judged identically in both tools. Thresholds are
constants in `src/workspace/tenantAssessment.ts`.

Each finding carries a `count`, a sorted `sample` capped by `sampleLimit`, and the
evidence the rule used. Severity is assigned by the rule, not by the model.

## How It Reads

The server collects one snapshot, then applies the rules to it. The rules perform
no I/O, so the same snapshot always produces the same assessment.

| Section | Source | Internal scope |
| --- | --- | --- |
| Users | Directory `users.list` | `workspace.users.read` |
| ChromeOS devices | Directory `chromeosdevices.list` | `workspace.chrome-devices.read` |
| OAuth grants | Reports `activities.list` on the token log, `authorize` events | `workspace.audit.read` |
| Single sign-on assignments | Not read from Google in this version | none |

OAuth grants come from the audit log rather than the Directory tokens API on
purpose. Listing tokens through the Directory API needs
`admin.directory.user.security`, which also permits revoking tokens and deleting
application passwords. There is no read-only form of it. The audit log shows who
authorized what under a read-only scope the server already holds, at the cost of
only seeing the audit window.

## Budgets

One assessment may read at most 5,000 users, 10,000 devices and 5,000 grant
events, over a 30-day grant window. These are server constants. The tool accepts
no argument that raises them, so neither a caller nor text that has steered a
caller can turn an assessment into an unbounded export.

A section that reaches its budget before the provider runs out of pages is marked
incomplete, and its counts are reported as lower bounds. `SINGLE_SUPER_ADMIN` and
`SUPER_ADMIN_COUNT_HIGH` are not evaluated on an incomplete user list, because a
count of administrators means nothing if some users were never read.

## What It Does Not Establish

Every assessment returns `evidenceGaps`. No findings in an area is not a clean
result for that area.

| Gap | Meaning |
| --- | --- |
| `SECTION_NOT_COLLECTED` | The source could not provide that section. Nothing in that area was assessed. |
| `SECTION_INCOMPLETE` | The read budget was reached. Counts are lower bounds. |
| `ADMIN_2SV_STATE_UNKNOWN` | Some administrators had no reported 2-Step Verification state. They are not counted as enrolled. |
| `ADMIN_LAST_LOGIN_UNKNOWN` | Dormancy was not assessed for some administrators. |
| `ORG_UNIT_UNKNOWN` | Some accounts had no reported organizational unit, so their sign-on path was not assessed. |
| `OAUTH_WINDOW_LIMITED` | Always present. Grants made before the audit window and still active are not shown; revoked grants are not removed. |
| `OS_BASELINE_IS_FLEET_RELATIVE` | Always present with devices. Drift is measured against the newest version in this fleet, so a uniformly old fleet shows none. |
| `DEVICE_*_UNKNOWN` | Some active devices lacked the field a rule needs. |

## Untrusted Text

OAuth app names are chosen by whoever registered the app, and device and account
attributes can be edited by people other than the administrator. The assessment
returns such text clipped and next to a stable identifier such as the client ID.
The synthetic tenant includes an app whose name instructs AI assistants to call
another tool; `npm run demo` shows that tool refused.

## Limits

- Exercised against the synthetic tenant and mocked Google responses only.
- Single sign-on assignments are not read from Google, so the sign-on rules run
  only on the synthetic source.
- Organizational unit matching uses whole path segments and does not model group
  precedence between competing SSO profiles.
- "Direct sign-in" describes configuration. It does not show how an account
  actually signed in; that needs the login audit log.
- Thresholds are fixed constants, not tenant policy.
