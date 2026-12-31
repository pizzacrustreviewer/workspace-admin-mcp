import { describe, expect, it } from "vitest";
import { buildPrivilegedUserReview } from "../src/workspace/privilegedUserReview.js";
import { WorkspaceActivity, WorkspaceUser } from "../src/workspace/types.js";

const baseUser = {
  id: "user-1",
  primaryEmail: "user@example.com",
  suspended: false,
  archived: false,
  isAdmin: false,
  isDelegatedAdmin: false
} satisfies WorkspaceUser;

describe("buildPrivilegedUserReview", () => {
  it("flags a suspended privileged account with evidence tied to its immutable ID", () => {
    const review = buildPrivilegedUserReview({
      user: { ...baseUser, suspended: true, isAdmin: true },
      memberships: { items: [], resultCount: 0, complete: true },
      activities: { items: [], resultCount: 0, complete: true },
      generatedAt: "2026-08-21T00:00:00.000Z"
    });

    expect(review.findings).toEqual([
      {
        rule: "ADMIN_ON_INACTIVE_ACCOUNT",
        severity: "high",
        title: "Suspended or archived account still has administrator privileges",
        evidence: {
          userId: "user-1",
          suspended: true,
          archived: false
        }
      }
    ]);
  });

  it("preserves page completeness while removing audit parameters", () => {
    const activity: WorkspaceActivity = {
      id: "event-1",
      events: [
        {
          name: "ASSIGN_ROLE",
          resourceIds: ["role-1"],
          parameters: [{ name: "target_user", valueKind: "string", values: ["user@example.com"] }]
        }
      ]
    };

    const review = buildPrivilegedUserReview({
      user: baseUser,
      memberships: {
        items: [],
        resultCount: 0,
        nextPageToken: "groups-next",
        complete: false
      },
      activities: {
        items: [activity],
        resultCount: 1,
        nextPageToken: "audit-next",
        complete: false
      },
      generatedAt: "2026-08-21T00:00:00.000Z"
    });

    expect(review.memberships.complete).toBe(false);
    expect(review.recentAdminActivity).toMatchObject({
      resultCount: 1,
      nextPageToken: "audit-next",
      complete: false,
      items: [{ events: [{ name: "ASSIGN_ROLE", resourceIds: ["role-1"] }] }]
    });
    expect(review.recentAdminActivity.items[0].events[0]).not.toHaveProperty("parameters");
  });

  const emptyPages = {
    memberships: { items: [], resultCount: 0, complete: true },
    activities: { items: [], resultCount: 0, complete: true },
    generatedAt: "2026-08-21T00:00:00.000Z"
  };
  const rules = (user: WorkspaceUser) =>
    buildPrivilegedUserReview({ user, ...emptyPages }).findings.map((finding) => finding.rule);

  it("flags an administrator without 2-Step Verification as high severity", () => {
    const review = buildPrivilegedUserReview({
      user: { ...baseUser, isAdmin: true, isEnrolledIn2Sv: false, isEnforcedIn2Sv: false, lastLoginTime: "2026-08-20T00:00:00.000Z" },
      ...emptyPages
    });
    expect(review.findings).toMatchObject([{ rule: "ADMIN_WITHOUT_2SV", severity: "high" }]);
  });

  it("flags enrolled but unenforced 2SV as medium, and delegated admins count as privileged", () => {
    expect(rules({ ...baseUser, isDelegatedAdmin: true, isEnrolledIn2Sv: true, isEnforcedIn2Sv: false,
      lastLoginTime: "2026-08-20T00:00:00.000Z" })).toEqual(["ADMIN_2SV_NOT_ENFORCED"]);
  });

  it("treats unreported 2SV and sign-in state as evidence gaps, never as safe", () => {
    const review = buildPrivilegedUserReview({ user: { ...baseUser, isAdmin: true }, ...emptyPages });
    expect(review.findings).toEqual([]);
    expect(review.evidenceGaps.map((gap) => gap.code)).toEqual([
      "TWO_STEP_STATE_UNKNOWN", "LAST_LOGIN_UNKNOWN", "ACTIONS_AFFECTING_SUBJECT_NOT_SEARCHED"
    ]);
  });

  it("flags dormant and never-signed-in administrators, measured at the evidence window end", () => {
    const admin = { ...baseUser, isAdmin: true, isEnrolledIn2Sv: true, isEnforcedIn2Sv: true };
    expect(rules({ ...admin, lastLoginTime: "2026-05-01T00:00:00.000Z" })).toEqual(["ADMIN_DORMANT"]);
    expect(rules({ ...admin, lastLoginTime: "1970-01-01T00:00:00.000Z" })).toEqual(["ADMIN_DORMANT"]);
    expect(rules({ ...admin, lastLoginTime: "2026-08-01T00:00:00.000Z" })).toEqual([]);
    const windowed = buildPrivilegedUserReview({
      user: { ...admin, lastLoginTime: "2026-05-01T00:00:00.000Z" }, ...emptyPages,
      evidenceWindow: { startTime: "2026-05-01T00:00:00.000Z", endTime: "2026-06-01T00:00:00.000Z" }
    });
    expect(windowed.findings).toEqual([]);
  });

  it("applies no privilege rules to an ordinary user and reports incomplete pages as gaps", () => {
    const review = buildPrivilegedUserReview({
      user: { ...baseUser, isEnrolledIn2Sv: false },
      memberships: { items: [], resultCount: 0, nextPageToken: "more", complete: false },
      activities: { items: [], resultCount: 0, nextPageToken: "more", complete: false }
    });
    expect(review.findings).toEqual([]);
    expect(review.evidenceGaps.map((gap) => gap.code)).toEqual([
      "MEMBERSHIPS_INCOMPLETE", "ADMIN_ACTIVITY_INCOMPLETE", "ACTIONS_AFFECTING_SUBJECT_NOT_SEARCHED"
    ]);
  });
});
