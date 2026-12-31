export interface ResultPage<T> {
  items: T[];
  resultCount: number;
  nextPageToken?: string;
  complete: boolean;
}

export interface WorkspaceUser {
  id: string;
  primaryEmail: string;
  fullName?: string;
  suspended: boolean;
  archived: boolean;
  isAdmin: boolean;
  isDelegatedAdmin: boolean;
  lastLoginTime?: string;
  orgUnitPath?: string;
  /** Undefined means the provider did not report it. Unknown is never treated as safe. */
  isEnrolledIn2Sv?: boolean;
  isEnforcedIn2Sv?: boolean;
}

export interface WorkspaceGroup {
  id: string;
  email: string;
  name?: string;
  /** Free text that group owners can edit. Untrusted input to the calling model. */
  description?: string;
  directMembersCount?: string;
  adminCreated?: boolean;
}

export interface WorkspaceGroupMember {
  id: string;
  email?: string;
  role?: string;
  status?: string;
  type?: string;
}

export type WorkspaceActivityParameterKind =
  | "string"
  | "integer"
  | "boolean"
  | "strings"
  | "integers"
  | "message"
  | "messages"
  | "unknown";

export interface WorkspaceActivityParameter {
  name: string;
  valueKind: WorkspaceActivityParameterKind;
  values: string[];
}

export interface WorkspaceActivityEvent {
  name?: string;
  type?: string;
  resourceIds: string[];
  parameters?: WorkspaceActivityParameter[];
  status?: {
    eventStatus?: string;
    errorCode?: string;
    httpStatusCode?: number;
  };
}

export interface WorkspaceActivity {
  id?: string;
  time?: string;
  applicationName?: string;
  actorEmail?: string;
  events: WorkspaceActivityEvent[];
}

export interface ListUsersOptions {
  maxResults: number;
  query?: string;
  pageToken?: string;
}

export interface ListGroupsOptions {
  maxResults: number;
  query?: string;
  userKey?: string;
  pageToken?: string;
}

export interface ListGroupMembersOptions {
  groupKey: string;
  maxResults: number;
  pageToken?: string;
}

export interface ListActivitiesOptions {
  userKey: string;
  maxResults: number;
  eventName?: string;
  startTime: string;
  endTime: string;
  pageToken?: string;
}

export interface WorkspaceAdminClient {
  listUsers(options: ListUsersOptions): Promise<ResultPage<WorkspaceUser>>;
  getUser(userKey: string): Promise<WorkspaceUser>;
  listGroups(options: ListGroupsOptions): Promise<ResultPage<WorkspaceGroup>>;
  listGroupMembers(options: ListGroupMembersOptions): Promise<ResultPage<WorkspaceGroupMember>>;
  listActivities(options: ListActivitiesOptions): Promise<ResultPage<WorkspaceActivity>>;
}

/**
 * Write surface used only by the approval-gated change flow. The Google client
 * deliberately does not implement it.
 */
export interface GroupMembershipChangeProvider {
  hasGroupMember(groupKey: string, userKey: string): Promise<boolean>;
  addGroupMember(groupKey: string, userKey: string): Promise<void>;
  removeGroupMember(groupKey: string, userKey: string): Promise<void>;
}

// ---------------------------------------------------------------- tenant assessment

export interface WorkspaceChromeDevice {
  deviceId: string;
  serialNumber?: string;
  /** ACTIVE, DISABLED, DEPROVISIONED and similar, as the provider reports it. */
  status?: string;
  osVersion?: string;
  lastSync?: string;
  /** ISO time after which the device stops receiving automatic updates. */
  autoUpdateExpiration?: string;
  orgUnitPath?: string;
  model?: string;
}

/** One "user authorized an app" event from the token audit log. */
export interface OAuthGrantEvent {
  userEmail: string;
  clientId: string;
  appName?: string;
  scopes: string[];
  time?: string;
}

/** A part of the snapshot is either collected (possibly partially) or explicitly not collected. */
export type SnapshotSection<T> =
  | { status: "collected"; items: T[]; complete: boolean }
  | { status: "not_collected"; reason: string };

export type SsoCoverage =
  | { status: "collected"; orgUnitPaths: string[]; groupMemberEmails: string[] }
  | { status: "not_collected"; reason: string };

export interface TenantSnapshot {
  collectedAt: string;
  users: SnapshotSection<WorkspaceUser>;
  chromeDevices: SnapshotSection<WorkspaceChromeDevice>;
  oauthGrants: SnapshotSection<OAuthGrantEvent> & { windowStart?: string; windowEnd?: string };
  sso: SsoCoverage;
}

/** Hard ceilings on how much one assessment may read. Set by the server, never by the caller. */
export interface SnapshotBudget {
  maxUsers: number;
  maxDevices: number;
  maxGrantEvents: number;
  grantWindowDays: number;
  asOf: string;
}

export interface TenantSnapshotSource {
  collectTenantSnapshot(budget: SnapshotBudget): Promise<TenantSnapshot>;
}
