import { DATA_HANDLING_NOTICE, evaluateAdminAccount, FindingRule } from "./privilegedUserReview.js";
import { OAuthGrantEvent, TenantSnapshot, WorkspaceChromeDevice, WorkspaceUser } from "./types.js";

export type AssessmentArea = "admins" | "sso" | "oauth" | "chromeos";
export type AssessmentSeverity = "high" | "medium" | "info";

export type TenantRule =
  | FindingRule
  | "SINGLE_SUPER_ADMIN"
  | "SUPER_ADMIN_COUNT_HIGH"
  | "DIRECT_SIGNIN_WITHOUT_2SV"
  | "DIRECT_SIGNIN_ACCOUNTS"
  | "SUPER_ADMINS_BYPASS_SSO"
  | "OAUTH_ADMIN_SCOPE_GRANTS"
  | "OAUTH_BROAD_DATA_GRANTS"
  | "OAUTH_GRANT_BY_PRIVILEGED_USER"
  | "CHROMEOS_PAST_AUTO_UPDATE_EXPIRATION"
  | "CHROMEOS_AUTO_UPDATE_EXPIRING"
  | "CHROMEOS_OS_BEHIND_FLEET"
  | "CHROMEOS_NOT_CHECKING_IN";

export interface TenantFinding {
  rule: TenantRule;
  area: AssessmentArea;
  severity: AssessmentSeverity;
  title: string;
  /** How many accounts, apps or devices the rule matched. */
  count: number;
  /** A capped, sorted sample of what matched. `count` is the full number. */
  sample: string[];
  evidence: Record<string, string | number | boolean>;
}

export interface TenantEvidenceGap {
  code: string;
  area: AssessmentArea;
  detail: string;
}

export interface TenantAssessment {
  generatedAt: string;
  asOf: string;
  summary: {
    users?: { total: number; active: number; superAdmins: number; delegatedAdmins: number };
    chromeDevices?: { total: number; active: number };
    oauthApps?: { distinctApps: number; grantEvents: number };
  };
  findings: TenantFinding[];
  /** What this assessment did not or could not establish. No findings in an area is not a clean result. */
  evidenceGaps: TenantEvidenceGap[];
  dataHandling: string;
}

export const THRESHOLDS = {
  maxSuperAdmins: 4,
  autoUpdateExpiringDays: 180,
  osMajorVersionsBehind: 2,
  notCheckingInDays: 30
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const SEVERITY_ORDER: Record<AssessmentSeverity, number> = { high: 0, medium: 1, info: 2 };

/** Scopes that let an app administer the tenant or the cloud estate. */
function isAdminScope(scope: string): boolean {
  if (scope.endsWith(".readonly")) return false;
  return /\/auth\/admin\./.test(scope) || /\/auth\/cloud-platform$/.test(scope) || /\/auth\/apps\.groups\.settings$/.test(scope);
}

/** Scopes that give an app a user's whole mailbox or whole Drive. */
function isBroadDataScope(scope: string): boolean {
  return scope === "https://mail.google.com/" || /\/auth\/(drive|gmail\.modify)$/.test(scope);
}

function underOrgUnit(path: string, parents: string[]): boolean {
  // Whole path segments only: "/Staff" must not cover "/StaffExternal".
  return parents.some((parent) => path === parent || path.startsWith(parent.replace(/\/$/, "") + "/"));
}

function isActive(user: WorkspaceUser): boolean {
  return !user.suspended && !user.archived;
}

export function assessTenant(
  snapshot: TenantSnapshot,
  options: { asOf: string; sampleLimit?: number; generatedAt?: string }
): TenantAssessment {
  const asOf = Date.parse(options.asOf);
  const sampleLimit = options.sampleLimit ?? 10;
  const findings: TenantFinding[] = [];
  const evidenceGaps: TenantEvidenceGap[] = [];
  const summary: TenantAssessment["summary"] = {};

  const add = (
    rule: TenantRule, area: AssessmentArea, severity: AssessmentSeverity, title: string,
    matched: string[], evidence: TenantFinding["evidence"] = {}
  ) => {
    if (!matched.length) return;
    const sorted = [...matched].sort();
    findings.push({ rule, area, severity, title, count: sorted.length, sample: sorted.slice(0, sampleLimit), evidence });
  };
  const sectionGaps = (
    area: AssessmentArea, label: string,
    section: { status: "collected"; complete?: boolean } | { status: "not_collected"; reason: string }
  ) => {
    if (section.status === "not_collected") {
      evidenceGaps.push({ code: "SECTION_NOT_COLLECTED", area, detail: `${label} were not collected: ${section.reason}` });
    } else if (section.complete === false) {
      evidenceGaps.push({
        code: "SECTION_INCOMPLETE", area,
        detail: `${label} hit the server's read budget before the end. Counts in this area are lower bounds.`
      });
    }
  };

  const users = snapshot.users.status === "collected" ? snapshot.users.items : undefined;
  sectionGaps("admins", "Users", snapshot.users);

  // ------------------------------------------------------------ admins
  if (users) {
    const active = users.filter(isActive);
    const superAdmins = active.filter((user) => user.isAdmin);
    summary.users = {
      total: users.length, active: active.length, superAdmins: superAdmins.length,
      delegatedAdmins: active.filter((user) => user.isDelegatedAdmin && !user.isAdmin).length
    };

    const byRule = new Map<FindingRule, { title: string; severity: "high" | "medium"; who: string[] }>();
    let unknownTwoStep = 0;
    let unknownLogin = 0;
    for (const user of users) {
      const result = evaluateAdminAccount(user, asOf);
      for (const finding of result.findings) {
        const entry = byRule.get(finding.rule) ?? { title: finding.title, severity: finding.severity, who: [] };
        entry.who.push(user.primaryEmail);
        byRule.set(finding.rule, entry);
      }
      unknownTwoStep += result.evidenceGaps.filter((gap) => gap.code === "TWO_STEP_STATE_UNKNOWN").length;
      unknownLogin += result.evidenceGaps.filter((gap) => gap.code === "LAST_LOGIN_UNKNOWN").length;
    }
    const pluralTitle: Record<FindingRule, string> = {
      ADMIN_ON_INACTIVE_ACCOUNT: "Suspended or archived accounts still hold administrator privileges",
      ADMIN_WITHOUT_2SV: "Administrators not enrolled in 2-Step Verification",
      ADMIN_2SV_NOT_ENFORCED: "Administrators whose 2-Step Verification is not enforced by policy",
      ADMIN_DORMANT: "Active administrators that are dormant or have never signed in"
    };
    for (const [rule, entry] of byRule) add(rule, "admins", entry.severity, pluralTitle[rule], entry.who);

    if (snapshot.users.status === "collected" && snapshot.users.complete) {
      if (superAdmins.length === 1) {
        add("SINGLE_SUPER_ADMIN", "admins", "high", "Only one active super administrator: losing it locks the tenant",
          superAdmins.map((user) => user.primaryEmail));
      } else if (superAdmins.length > THRESHOLDS.maxSuperAdmins) {
        add("SUPER_ADMIN_COUNT_HIGH", "admins", "medium", "More active super administrators than the configured ceiling",
          superAdmins.map((user) => user.primaryEmail), { ceiling: THRESHOLDS.maxSuperAdmins });
      }
    }
    if (unknownTwoStep) {
      evidenceGaps.push({ code: "ADMIN_2SV_STATE_UNKNOWN", area: "admins",
        detail: `${unknownTwoStep} administrator account(s) had no reported 2-Step Verification state. They are not counted as enrolled.` });
    }
    if (unknownLogin) {
      evidenceGaps.push({ code: "ADMIN_LAST_LOGIN_UNKNOWN", area: "admins",
        detail: `${unknownLogin} active administrator account(s) had no usable last sign-in time, so dormancy was not assessed for them.` });
    }

    // ---------------------------------------------------------- sso
    if (snapshot.sso.status === "collected") {
      const { orgUnitPaths, groupMemberEmails } = snapshot.sso;
      const inGroup = new Set(groupMemberEmails.map((email) => email.toLowerCase()));
      const missingOu = active.filter((user) => !user.isAdmin && user.orgUnitPath === undefined);
      const direct = active.filter((user) =>
        !user.isAdmin && user.orgUnitPath !== undefined &&
        !underOrgUnit(user.orgUnitPath, orgUnitPaths) && !inGroup.has(user.primaryEmail.toLowerCase()));
      add("DIRECT_SIGNIN_WITHOUT_2SV", "sso", "high",
        "Accounts outside single sign-on with no 2-Step Verification: a password is the only factor",
        direct.filter((user) => user.isEnrolledIn2Sv === false).map((user) => user.primaryEmail));
      add("DIRECT_SIGNIN_ACCOUNTS", "sso", "medium",
        "Active accounts that sign in to Google directly, outside every single sign-on assignment",
        direct.map((user) => user.primaryEmail),
        { twoStepUnknown: direct.filter((user) => user.isEnrolledIn2Sv === undefined).length });
      add("SUPER_ADMINS_BYPASS_SSO", "sso", "info",
        "Super administrators are never redirected to third-party single sign-on",
        superAdmins.map((user) => user.primaryEmail));
      if (missingOu.length) {
        evidenceGaps.push({ code: "ORG_UNIT_UNKNOWN", area: "sso",
          detail: `${missingOu.length} active account(s) had no reported organizational unit, so their sign-on path was not assessed.` });
      }
    } else {
      sectionGaps("sso", "Single sign-on assignments", snapshot.sso);
    }
  } else {
    evidenceGaps.push({ code: "SECTION_NOT_ASSESSED", area: "sso",
      detail: "Sign-on coverage needs the user list, which was not collected." });
  }

  // ------------------------------------------------------------ oauth
  sectionGaps("oauth", "OAuth grant events", snapshot.oauthGrants);
  if (snapshot.oauthGrants.status === "collected") {
    const apps = new Map<string, { name: string; users: Set<string>; admin: Set<string>; data: Set<string> }>();
    for (const event of snapshot.oauthGrants.items) {
      const app = apps.get(event.clientId) ?? { name: event.appName ?? "", users: new Set(), admin: new Set(), data: new Set() };
      app.users.add(event.userEmail.toLowerCase());
      for (const scope of event.scopes) {
        if (isAdminScope(scope)) app.admin.add(scope);
        else if (isBroadDataScope(scope)) app.data.add(scope);
      }
      apps.set(event.clientId, app);
    }
    summary.oauthApps = { distinctApps: apps.size, grantEvents: snapshot.oauthGrants.items.length };
    // App names are chosen by the app's developer. They are shown as data, next to the stable client ID.
    const label = (id: string, app: { name: string; users: Set<string> }) =>
      `${id} "${app.name.slice(0, 60)}" (${app.users.size} user${app.users.size === 1 ? "" : "s"})`;
    const adminApps = [...apps].filter(([, app]) => app.admin.size);
    const dataApps = [...apps].filter(([, app]) => !app.admin.size && app.data.size);
    add("OAUTH_ADMIN_SCOPE_GRANTS", "oauth", "high",
      "Apps granted scopes that can administer the tenant or cloud resources",
      adminApps.map(([id, app]) => label(id, app)));
    add("OAUTH_BROAD_DATA_GRANTS", "oauth", "medium",
      "Apps granted a user's entire mailbox or entire Drive",
      dataApps.map(([id, app]) => label(id, app)));
    if (users) {
      const privileged = new Set(users.filter((u) => isActive(u) && (u.isAdmin || u.isDelegatedAdmin))
        .map((u) => u.primaryEmail.toLowerCase()));
      const risky = (event: OAuthGrantEvent) => event.scopes.some((s) => isAdminScope(s) || isBroadDataScope(s));
      const hits = new Set(snapshot.oauthGrants.items
        .filter((event) => privileged.has(event.userEmail.toLowerCase()) && risky(event))
        .map((event) => `${event.userEmail.toLowerCase()} -> ${event.clientId}`));
      add("OAUTH_GRANT_BY_PRIVILEGED_USER", "oauth", "high",
        "Administrators who granted an app admin-level or whole-mailbox/Drive access to their own account", [...hits]);
    }
    evidenceGaps.push({ code: "OAUTH_WINDOW_LIMITED", area: "oauth",
      detail: `Grants come from token audit events between ${snapshot.oauthGrants.windowStart ?? "an unknown start"} and ` +
        `${snapshot.oauthGrants.windowEnd ?? "an unknown end"}. Apps authorized before that window and still holding access are not shown, and revoked grants are not removed.` });
  }

  // ------------------------------------------------------------ chromeos
  sectionGaps("chromeos", "ChromeOS devices", snapshot.chromeDevices);
  if (snapshot.chromeDevices.status === "collected") {
    const devices = snapshot.chromeDevices.items;
    const active = devices.filter((device) => device.status === "ACTIVE");
    summary.chromeDevices = { total: devices.length, active: active.length };
    const name = (device: WorkspaceChromeDevice) => device.serialNumber ?? device.deviceId;

    const expiry = (device: WorkspaceChromeDevice) =>
      device.autoUpdateExpiration === undefined ? Number.NaN : Date.parse(device.autoUpdateExpiration);
    add("CHROMEOS_PAST_AUTO_UPDATE_EXPIRATION", "chromeos", "high",
      "Active devices past their auto-update expiration: no further security updates",
      active.filter((device) => expiry(device) < asOf).map(name));
    add("CHROMEOS_AUTO_UPDATE_EXPIRING", "chromeos", "medium",
      `Active devices whose auto-update expiration is within ${THRESHOLDS.autoUpdateExpiringDays} days`,
      active.filter((device) => expiry(device) >= asOf && expiry(device) < asOf + THRESHOLDS.autoUpdateExpiringDays * DAY_MS).map(name));

    const major = (device: WorkspaceChromeDevice) => {
      const match = /^(\d+)\./.exec(device.osVersion ?? "");
      return match ? Number(match[1]) : Number.NaN;
    };
    const majors = active.map(major).filter((value) => !Number.isNaN(value));
    if (majors.length) {
      const newest = Math.max(...majors);
      add("CHROMEOS_OS_BEHIND_FLEET", "chromeos", "medium",
        `Active devices more than ${THRESHOLDS.osMajorVersionsBehind} major OS versions behind the newest in the fleet`,
        active.filter((device) => newest - major(device) > THRESHOLDS.osMajorVersionsBehind).map(name),
        { newestMajorInFleet: newest });
      evidenceGaps.push({ code: "OS_BASELINE_IS_FLEET_RELATIVE", area: "chromeos",
        detail: `OS drift is measured against the newest version in this fleet (${newest}), not the current ChromeOS stable release. A fleet that is uniformly old shows no drift.` });
    }

    const lastSync = (device: WorkspaceChromeDevice) =>
      device.lastSync === undefined ? Number.NaN : Date.parse(device.lastSync);
    add("CHROMEOS_NOT_CHECKING_IN", "chromeos", "medium",
      `Active devices that have not synced policy for more than ${THRESHOLDS.notCheckingInDays} days`,
      active.filter((device) => asOf - lastSync(device) > THRESHOLDS.notCheckingInDays * DAY_MS).map(name));

    const missing = (label: string, code: string, count: number) => {
      if (count) evidenceGaps.push({ code, area: "chromeos", detail: `${count} active device(s) had no usable ${label}, so that check skipped them.` });
    };
    missing("auto-update expiration", "DEVICE_EXPIRATION_UNKNOWN", active.filter((d) => Number.isNaN(expiry(d))).length);
    missing("OS version", "DEVICE_OS_VERSION_UNKNOWN", active.filter((d) => Number.isNaN(major(d))).length);
    missing("last policy sync time", "DEVICE_LAST_SYNC_UNKNOWN", active.filter((d) => Number.isNaN(lastSync(d))).length);
  }

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.count - a.count || a.rule.localeCompare(b.rule));
  return {
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    asOf: new Date(asOf).toISOString(),
    summary,
    findings,
    evidenceGaps,
    dataHandling: DATA_HANDLING_NOTICE
  };
}
