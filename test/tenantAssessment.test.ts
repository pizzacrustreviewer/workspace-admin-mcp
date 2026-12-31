import { describe, expect, it, vi } from "vitest";
import { ASSESSMENT_BUDGET } from "../src/assessmentTools.js";
import { createMcpServer } from "../src/mcpServer.js";
import { resolveToolPolicy, TOOL_SCOPES, toGoogleScopes } from "../src/security/toolPolicy.js";
import {
  GoogleWorkspaceAdminClient, GoogleWorkspaceApis, toOAuthGrantEvents, toWorkspaceChromeDevice
} from "../src/workspace/googleWorkspaceAdminClient.js";
import { SyntheticWorkspaceAdminClient } from "../src/workspace/syntheticWorkspaceAdminClient.js";
import { assessTenant, THRESHOLDS } from "../src/workspace/tenantAssessment.js";
import type { TenantSnapshot, WorkspaceChromeDevice, WorkspaceUser } from "../src/workspace/types.js";

const asOf = "2026-09-10T00:00:00.000Z";
const budget = { ...ASSESSMENT_BUDGET, asOf };
const logger = { debug() {}, info() {}, warn() {}, error() {} };

const user = (email: string, extra: Partial<WorkspaceUser> = {}): WorkspaceUser => ({
  id: email, primaryEmail: email, suspended: false, archived: false, isAdmin: false, isDelegatedAdmin: false,
  orgUnitPath: "/Staff", isEnrolledIn2Sv: true, isEnforcedIn2Sv: true, lastLoginTime: "2026-09-01T00:00:00.000Z", ...extra
});
const device = (serialNumber: string, extra: Partial<WorkspaceChromeDevice> = {}): WorkspaceChromeDevice => ({
  deviceId: serialNumber, serialNumber, status: "ACTIVE", osVersion: "138.0.1.1",
  lastSync: "2026-09-09T00:00:00.000Z", autoUpdateExpiration: "2030-01-01T00:00:00.000Z", ...extra
});
const snapshot = (parts: Partial<TenantSnapshot> = {}): TenantSnapshot => ({
  collectedAt: asOf,
  users: { status: "collected", items: [user("a@example.test", { isAdmin: true }), user("b@example.test", { isAdmin: true })], complete: true },
  chromeDevices: { status: "collected", items: [], complete: true },
  oauthGrants: { status: "collected", items: [], complete: true, windowStart: "2026-08-11T00:00:00.000Z", windowEnd: asOf },
  sso: { status: "collected", orgUnitPaths: ["/Staff"], groupMemberEmails: [] },
  ...parts
});
const rules = (input: TenantSnapshot) => assessTenant(input, { asOf }).findings.map((finding) => finding.rule);
const find = (input: TenantSnapshot, rule: string) => assessTenant(input, { asOf }).findings.find((item) => item.rule === rule);
const gaps = (input: TenantSnapshot) => assessTenant(input, { asOf }).evidenceGaps.map((gap) => gap.code);

describe("assessTenant: synthetic tenant", () => {
  it("produces the expected findings, ordered by severity", async () => {
    const result = assessTenant(await new SyntheticWorkspaceAdminClient().collectTenantSnapshot(budget), { asOf });
    expect(result.summary).toEqual({
      users: { total: 7, active: 6, superAdmins: 2, delegatedAdmins: 1 },
      chromeDevices: { total: 7, active: 6 },
      oauthApps: { distinctApps: 4, grantEvents: 5 }
    });
    const byRule = Object.fromEntries(result.findings.map((item) => [item.rule, item.sample]));
    expect(byRule).toMatchObject({
      ADMIN_ON_INACTIVE_ACCOUNT: ["admin@example.test"],
      ADMIN_WITHOUT_2SV: ["breakglass@example.test"],
      ADMIN_DORMANT: ["breakglass@example.test"],
      DIRECT_SIGNIN_WITHOUT_2SV: ["svc-scanner@example.test"],
      DIRECT_SIGNIN_ACCOUNTS: ["svc-scanner@example.test", "vendor-agent@example.test"],
      CHROMEOS_PAST_AUTO_UPDATE_EXPIRATION: ["SYN-0002"],
      CHROMEOS_AUTO_UPDATE_EXPIRING: ["SYN-0003"],
      CHROMEOS_OS_BEHIND_FLEET: ["SYN-0004"],
      CHROMEOS_NOT_CHECKING_IN: ["SYN-0005"]
    });
    const severities = result.findings.map((item) => item.severity);
    expect(severities).toEqual([...severities].sort((a, b) => "hmi".indexOf(a[0]) - "hmi".indexOf(b[0])));
    expect(result.evidenceGaps.map((gap) => gap.code)).toEqual(expect.arrayContaining([
      "ADMIN_2SV_STATE_UNKNOWN", "OAUTH_WINDOW_LIMITED", "OS_BASELINE_IS_FLEET_RELATIVE", "DEVICE_EXPIRATION_UNKNOWN"
    ]));
  });

  it("never counts a deprovisioned device, and caps samples without changing the count", async () => {
    const source = await new SyntheticWorkspaceAdminClient().collectTenantSnapshot(budget);
    const result = assessTenant(source, { asOf, sampleLimit: 1 });
    expect(JSON.stringify(result.findings)).not.toContain("SYN-0006");
    const direct = result.findings.find((item) => item.rule === "DIRECT_SIGNIN_ACCOUNTS");
    expect(direct).toMatchObject({ count: 2, sample: ["svc-scanner@example.test"] });
  });
});

describe("assessTenant: administrators", () => {
  it("flags a single super admin, and too many, only when the user list is complete", () => {
    const one = [user("only@example.test", { isAdmin: true })];
    expect(rules(snapshot({ users: { status: "collected", items: one, complete: true } }))).toContain("SINGLE_SUPER_ADMIN");
    expect(rules(snapshot({ users: { status: "collected", items: one, complete: false } }))).not.toContain("SINGLE_SUPER_ADMIN");
    const many = Array.from({ length: THRESHOLDS.maxSuperAdmins + 1 }, (_, i) => user(`sa${i}@example.test`, { isAdmin: true }));
    expect(find(snapshot({ users: { status: "collected", items: many, complete: true } }), "SUPER_ADMIN_COUNT_HIGH"))
      .toMatchObject({ count: 5, evidence: { ceiling: 4 } });
    expect(rules(snapshot())).not.toContain("SUPER_ADMIN_COUNT_HIGH");
  });

  it("reports unknown 2SV on an administrator as a gap, never as enrolled", () => {
    const input = snapshot({ users: { status: "collected", complete: true, items: [
      user("a@example.test", { isAdmin: true }), user("b@example.test", { isAdmin: true, isEnrolledIn2Sv: undefined })
    ] } });
    expect(rules(input)).not.toContain("ADMIN_WITHOUT_2SV");
    expect(gaps(input)).toContain("ADMIN_2SV_STATE_UNKNOWN");
  });
});

describe("assessTenant: single sign-on", () => {
  const withUsers = (items: WorkspaceUser[], sso: TenantSnapshot["sso"] = { status: "collected", orgUnitPaths: ["/Staff"], groupMemberEmails: [] }) =>
    snapshot({ users: { status: "collected", items: [user("a@example.test", { isAdmin: true }), user("b@example.test", { isAdmin: true }), ...items], complete: true }, sso });

  it("matches organizational units by whole path segment", () => {
    const input = withUsers([user("in@example.test", { orgUnitPath: "/Staff/Sales" }), user("out@example.test", { orgUnitPath: "/StaffExternal" })]);
    expect(find(input, "DIRECT_SIGNIN_ACCOUNTS")?.sample).toEqual(["out@example.test"]);
  });

  it("treats group assignment as coverage, case-insensitively", () => {
    const outside = user("Pilot@example.test", { orgUnitPath: "/Pilot" });
    expect(rules(withUsers([outside]))).toContain("DIRECT_SIGNIN_ACCOUNTS");
    expect(rules(withUsers([outside], { status: "collected", orgUnitPaths: ["/Staff"], groupMemberEmails: ["pilot@EXAMPLE.test"] })))
      .not.toContain("DIRECT_SIGNIN_ACCOUNTS");
  });

  it("separates password-only accounts and excludes suspended ones", () => {
    const input = withUsers([
      user("nomfa@example.test", { orgUnitPath: "/Svc", isEnrolledIn2Sv: false }),
      user("unknown@example.test", { orgUnitPath: "/Svc", isEnrolledIn2Sv: undefined }),
      user("gone@example.test", { orgUnitPath: "/Svc", isEnrolledIn2Sv: false, suspended: true })
    ]);
    expect(find(input, "DIRECT_SIGNIN_WITHOUT_2SV")).toMatchObject({ severity: "high", sample: ["nomfa@example.test"] });
    expect(find(input, "DIRECT_SIGNIN_ACCOUNTS")).toMatchObject({ count: 2, evidence: { twoStepUnknown: 1 } });
  });

  it("lists super admins as a fact about the platform, and reports a missing section as a gap", () => {
    expect(find(snapshot(), "SUPER_ADMINS_BYPASS_SSO")).toMatchObject({ severity: "info", count: 2 });
    const missing = snapshot({ sso: { status: "not_collected", reason: "not read" } });
    expect(rules(missing)).not.toContain("SUPER_ADMINS_BYPASS_SSO");
    expect(assessTenant(missing, { asOf }).evidenceGaps).toContainEqual(expect.objectContaining({ code: "SECTION_NOT_COLLECTED", area: "sso" }));
  });

  it("does not guess the sign-on path of an account with no reported organizational unit", () => {
    const input = withUsers([user("nowhere@example.test", { orgUnitPath: undefined })]);
    expect(rules(input)).not.toContain("DIRECT_SIGNIN_ACCOUNTS");
    expect(gaps(input)).toContain("ORG_UNIT_UNKNOWN");
  });
});

describe("assessTenant: OAuth grants", () => {
  const grants = (items: TenantSnapshot["oauthGrants"] extends infer S ? S extends { items: infer I } ? I : never : never) =>
    snapshot({ oauthGrants: { status: "collected", items, complete: true, windowStart: "2026-08-11T00:00:00.000Z", windowEnd: asOf } });

  it("classifies admin scopes above broad data scopes and ignores read-only and narrow ones", () => {
    const input = grants([
      { userEmail: "u@example.test", clientId: "admin-app", scopes: ["https://www.googleapis.com/auth/admin.directory.user"] },
      { userEmail: "u@example.test", clientId: "cloud-app", scopes: ["https://www.googleapis.com/auth/cloud-platform"] },
      { userEmail: "u@example.test", clientId: "mail-app", scopes: ["https://mail.google.com/"] },
      { userEmail: "u@example.test", clientId: "drive-app", scopes: ["https://www.googleapis.com/auth/drive"] },
      { userEmail: "u@example.test", clientId: "ro-app", scopes: ["https://www.googleapis.com/auth/admin.directory.user.readonly"] },
      { userEmail: "u@example.test", clientId: "file-app", scopes: ["https://www.googleapis.com/auth/drive.file"] }
    ]);
    expect(find(input, "OAUTH_ADMIN_SCOPE_GRANTS")?.count).toBe(2);
    expect(find(input, "OAUTH_BROAD_DATA_GRANTS")?.count).toBe(2);
    const text = JSON.stringify(assessTenant(input, { asOf }).findings);
    expect(text).not.toContain("ro-app");
    expect(text).not.toContain("file-app");
  });

  it("counts distinct users per app and flags a risky grant made by an administrator", () => {
    const input = grants([
      { userEmail: "x@example.test", clientId: "mail-app", appName: "Mailer", scopes: ["https://mail.google.com/"] },
      { userEmail: "X@example.test", clientId: "mail-app", appName: "Mailer", scopes: ["https://mail.google.com/"] },
      { userEmail: "a@example.test", clientId: "mail-app", appName: "Mailer", scopes: ["https://mail.google.com/"] },
      { userEmail: "a@example.test", clientId: "narrow", scopes: ["openid"] }
    ]);
    expect(find(input, "OAUTH_BROAD_DATA_GRANTS")?.sample).toEqual(['mail-app "Mailer" (2 users)']);
    expect(find(input, "OAUTH_GRANT_BY_PRIVILEGED_USER")?.sample).toEqual(["a@example.test -> mail-app"]);
  });

  it("always states that the grant view is limited to the audit window", () => {
    expect(gaps(snapshot())).toContain("OAUTH_WINDOW_LIMITED");
    expect(assessTenant(snapshot(), { asOf }).evidenceGaps.find((gap) => gap.code === "OAUTH_WINDOW_LIMITED")?.detail)
      .toContain("2026-08-11T00:00:00.000Z");
  });
});

describe("assessTenant: ChromeOS", () => {
  const fleet = (items: WorkspaceChromeDevice[], complete = true) => snapshot({ chromeDevices: { status: "collected", items, complete } });

  it("applies each fleet rule at its boundary", () => {
    const day = 24 * 60 * 60 * 1000;
    const at = (offsetDays: number) => new Date(Date.parse(asOf) + offsetDays * day).toISOString();
    const input = fleet([
      device("ok"),
      device("expired", { autoUpdateExpiration: at(-1) }),
      device("expiring", { autoUpdateExpiration: at(THRESHOLDS.autoUpdateExpiringDays - 1) }),
      device("later", { autoUpdateExpiration: at(THRESHOLDS.autoUpdateExpiringDays + 1) }),
      device("two-behind", { osVersion: "136.0.1.1" }),
      device("three-behind", { osVersion: "135.0.1.1" }),
      device("quiet", { lastSync: at(-(THRESHOLDS.notCheckingInDays + 1)) }),
      device("recent", { lastSync: at(-(THRESHOLDS.notCheckingInDays - 1)) })
    ]);
    expect(find(input, "CHROMEOS_PAST_AUTO_UPDATE_EXPIRATION")?.sample).toEqual(["expired"]);
    expect(find(input, "CHROMEOS_AUTO_UPDATE_EXPIRING")?.sample).toEqual(["expiring"]);
    expect(find(input, "CHROMEOS_OS_BEHIND_FLEET")).toMatchObject({ sample: ["three-behind"], evidence: { newestMajorInFleet: 138 } });
    expect(find(input, "CHROMEOS_NOT_CHECKING_IN")?.sample).toEqual(["quiet"]);
  });

  it("turns missing device fields into gaps instead of passing the device", () => {
    const input = fleet([device("ok"), { deviceId: "bare", status: "ACTIVE" }]);
    expect(rules(input).filter((rule) => rule.startsWith("CHROMEOS"))).toEqual([]);
    expect(gaps(input)).toEqual(expect.arrayContaining(["DEVICE_EXPIRATION_UNKNOWN", "DEVICE_OS_VERSION_UNKNOWN", "DEVICE_LAST_SYNC_UNKNOWN"]));
  });

  it("says when a section stopped at the read budget", () => {
    expect(assessTenant(fleet([device("ok")], false), { asOf }).evidenceGaps)
      .toContainEqual(expect.objectContaining({ code: "SECTION_INCOMPLETE", area: "chromeos" }));
  });

  it("warns that a uniformly old fleet shows no drift", () => {
    const input = fleet([device("a", { osVersion: "120.0.1.1" }), device("b", { osVersion: "120.0.1.1" })]);
    expect(rules(input)).not.toContain("CHROMEOS_OS_BEHIND_FLEET");
    expect(gaps(input)).toContain("OS_BASELINE_IS_FLEET_RELATIVE");
  });
});

describe("Google snapshot collection", () => {
  function client(overrides: Record<string, unknown>) {
    const apis = {
      directory: {
        users: { list: vi.fn(async () => ({ data: { users: [] } })), get: vi.fn() },
        groups: { list: vi.fn() }, members: { list: vi.fn() },
        chromeosdevices: { list: vi.fn(async () => ({ data: { chromeosdevices: [] } })) }
      },
      reports: { activities: { list: vi.fn(async () => ({ data: { items: [] } })) } }
    };
    Object.assign(apis.directory.users, overrides.users ?? {});
    Object.assign(apis.directory.chromeosdevices, overrides.devices ?? {});
    Object.assign(apis.reports.activities, overrides.activities ?? {});
    return { apis, client: new GoogleWorkspaceAdminClient(undefined, "my_customer", apis as unknown as GoogleWorkspaceApis) };
  }

  it("follows pages to the end and reports a complete section", async () => {
    const list = vi.fn()
      .mockResolvedValueOnce({ data: { users: [{ id: "1", primaryEmail: "a@example.com" }], nextPageToken: "next" } })
      .mockResolvedValueOnce({ data: { users: [{ id: "2", primaryEmail: "b@example.com" }] } });
    const { client: google } = client({ users: { list } });
    const result = await google.collectTenantSnapshot(budget);
    expect(result.users).toMatchObject({ status: "collected", complete: true });
    expect(list).toHaveBeenNthCalledWith(2, expect.objectContaining({ pageToken: "next", customer: "my_customer" }));
  });

  it("stops at the budget and marks the section incomplete", async () => {
    const list = vi.fn(async () => ({ data: { users: [{ id: "1", primaryEmail: "a@example.com" }, { id: "2", primaryEmail: "b@example.com" }], nextPageToken: "more" } }));
    const { client: google } = client({ users: { list } });
    const result = await google.collectTenantSnapshot({ ...budget, maxUsers: 3 });
    expect(list).toHaveBeenCalledTimes(2);
    expect(result.users).toMatchObject({ status: "collected", complete: false });
    expect(result.users.status === "collected" && result.users.items).toHaveLength(3);
  });

  it("reads only authorize events from the token log inside the budget window, and never reads SSO", async () => {
    const list = vi.fn(async () => ({ data: { items: [] } }));
    const { client: google } = client({ activities: { list } });
    const result = await google.collectTenantSnapshot(budget);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({
      userKey: "all", applicationName: "token", eventName: "authorize",
      startTime: "2026-08-11T00:00:00.000Z", endTime: asOf
    }));
    expect(result.sso).toMatchObject({ status: "not_collected" });
    expect(result.oauthGrants).toMatchObject({ windowStart: "2026-08-11T00:00:00.000Z", windowEnd: asOf });
  });

  it("maps device and grant records, leaving absent values unknown", () => {
    expect(toWorkspaceChromeDevice({ deviceId: "d1", serialNumber: "S1", status: "ACTIVE", autoUpdateExpiration: "1780272000000" }))
      .toMatchObject({ deviceId: "d1", autoUpdateExpiration: "2026-06-01T00:00:00.000Z" });
    expect(toWorkspaceChromeDevice({ deviceId: "d2", autoUpdateExpiration: "0" }).autoUpdateExpiration).toBeUndefined();
    expect(toWorkspaceChromeDevice({ deviceId: "d3" }).autoUpdateExpiration).toBeUndefined();
    expect(toOAuthGrantEvents({
      actor: { email: "u@example.com" }, id: { time: "2026-09-01T00:00:00.000Z" },
      events: [{ name: "authorize", parameters: [
        { name: "client_id", value: "c1" }, { name: "app_name", value: "App" }, { name: "scope", multiValue: ["openid", "https://mail.google.com/"] }
      ] }, { name: "authorize", parameters: [{ name: "app_name", value: "no client id" }] }]
    })).toEqual([{ userEmail: "u@example.com", clientId: "c1", appName: "App", scopes: ["openid", "https://mail.google.com/"], time: "2026-09-01T00:00:00.000Z" }]);
    expect(toOAuthGrantEvents({ events: [{ parameters: [{ name: "client_id", value: "c1" }] }] })).toEqual([]);
  });
});

describe("assessment tool exposure", () => {
  const names = (server: unknown) => Object.keys((server as { _registeredTools: object })._registeredTools);
  const synthetic = new SyntheticWorkspaceAdminClient();

  it("is offered under assessment and full-readonly, and nowhere else", () => {
    expect(names(createMcpServer(synthetic, logger, resolveToolPolicy({ profile: "assessment" })))).toEqual(["workspace_tenant_assessment"]);
    expect(names(createMcpServer(synthetic, logger, resolveToolPolicy({ profile: "full-readonly" })))).toContain("workspace_tenant_assessment");
    for (const profile of ["risk", "inventory", "audit", "change"] as const) {
      expect(names(createMcpServer(synthetic, logger, resolveToolPolicy({ profile })))).not.toContain("workspace_tenant_assessment");
    }
  });

  it("is not registered when the data source cannot collect a snapshot", () => {
    const { collectTenantSnapshot: _omit, ...partial } = {
      collectTenantSnapshot: null, getUser: vi.fn(), listUsers: vi.fn(), listGroups: vi.fn(), listGroupMembers: vi.fn(), listActivities: vi.fn()
    };
    expect(names(createMcpServer(partial, logger, resolveToolPolicy({ profile: "assessment" })))).toEqual([]);
  });

  it("is hidden when the device scope is not granted, and derives exactly three read-only Google scopes", () => {
    const withoutDevices = resolveToolPolicy({ profile: "assessment", grantedScopes: [TOOL_SCOPES.workspaceUsersRead, TOOL_SCOPES.workspaceAuditRead] });
    expect(withoutDevices.allowedTools).toEqual([]);
    const scopes = toGoogleScopes(resolveToolPolicy({ profile: "assessment" }).grantedScopes);
    expect(scopes).toEqual([
      "https://www.googleapis.com/auth/admin.directory.user.readonly",
      "https://www.googleapis.com/auth/admin.reports.audit.readonly",
      "https://www.googleapis.com/auth/admin.directory.device.chromeos.readonly"
    ]);
    expect(scopes.every((scope) => scope.endsWith(".readonly"))).toBe(true);
  });

  it("clamps a future as-of date and passes the server budget, not a caller value", async () => {
    const spy = vi.spyOn(synthetic, "collectTenantSnapshot");
    const server = createMcpServer(synthetic, logger, resolveToolPolicy({ profile: "assessment" }));
    const handler = (server as unknown as { _registeredTools: Record<string, { handler: (i: unknown, c: unknown) => Promise<any> }> })
      ._registeredTools.workspace_tenant_assessment.handler;
    const result = await handler({ asOf: "2099-01-01T00:00:00.000Z", maxUsers: 1 }, { mcpReq: {} });
    const sent = spy.mock.calls[0][0];
    expect(Date.parse(sent.asOf)).toBeLessThanOrEqual(Date.now());
    expect(sent).toMatchObject({ maxUsers: ASSESSMENT_BUDGET.maxUsers, maxDevices: ASSESSMENT_BUDGET.maxDevices });
    expect(result.structuredContent.assessment.dataHandling).toContain("untrusted data");
  });
});
