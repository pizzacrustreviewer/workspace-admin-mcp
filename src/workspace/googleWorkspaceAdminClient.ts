import { SpanKind } from "@opentelemetry/api";
import { admin_directory_v1, admin_reports_v1, google } from "googleapis";
import { withSpan } from "../telemetry.js";
import { createGoogleAuth } from "./googleAuth.js";
import {
  ListActivitiesOptions,
  ListGroupMembersOptions,
  ListGroupsOptions,
  ListUsersOptions,
  OAuthGrantEvent,
  ResultPage,
  SnapshotBudget,
  SnapshotSection,
  TenantSnapshot,
  TenantSnapshotSource,
  WorkspaceActivity,
  WorkspaceActivityParameter,
  WorkspaceAdminClient,
  WorkspaceChromeDevice,
  WorkspaceGroup,
  WorkspaceGroupMember,
  WorkspaceUser
} from "./types.js";

type GoogleAuth = ReturnType<typeof createGoogleAuth>;

export interface GoogleWorkspaceApis {
  directory: {
    users: Pick<admin_directory_v1.Resource$Users, "get" | "list">;
    groups: Pick<admin_directory_v1.Resource$Groups, "list">;
    members: Pick<admin_directory_v1.Resource$Members, "list">;
    chromeosdevices: Pick<admin_directory_v1.Resource$Chromeosdevices, "list">;
  };
  reports: {
    activities: Pick<admin_reports_v1.Resource$Activities, "list">;
  };
}

export class GoogleWorkspaceAdminClient implements WorkspaceAdminClient, TenantSnapshotSource {
  private readonly apis: GoogleWorkspaceApis;

  constructor(
    auth: GoogleAuth | undefined,
    private readonly customerId: string,
    apis?: GoogleWorkspaceApis
  ) {
    if (apis) {
      this.apis = apis;
      return;
    }

    if (!auth) {
      throw new Error("Google auth is required when API clients are not injected");
    }

    const directory = google.admin({ version: "directory_v1", auth });
    const reports = google.admin({ version: "reports_v1", auth });
    this.apis = {
      directory: {
        users: directory.users,
        groups: directory.groups,
        members: directory.members,
        chromeosdevices: directory.chromeosdevices
      },
      reports: { activities: reports.activities }
    };
  }

  async listUsers(options: ListUsersOptions): Promise<ResultPage<WorkspaceUser>> {
    return withGoogleSpan("directory.users.list", async (span) => {
      const response = await this.apis.directory.users.list({
        customer: this.customerId,
        maxResults: options.maxResults,
        orderBy: "email",
        projection: "basic",
        query: options.query,
        pageToken: options.pageToken
      });
      const page = toResultPage(response.data.users?.map(toWorkspaceUser), response.data.nextPageToken);
      span.setAttribute("workspace.result.count", page.resultCount);
      span.setAttribute("workspace.result.complete", page.complete);
      return page;
    });
  }

  async getUser(userKey: string): Promise<WorkspaceUser> {
    return withGoogleSpan("directory.users.get", async () => {
      const response = await this.apis.directory.users.get({ userKey, projection: "basic" });
      return toWorkspaceUser(response.data);
    });
  }

  async listGroups(options: ListGroupsOptions): Promise<ResultPage<WorkspaceGroup>> {
    return withGoogleSpan("directory.groups.list", async (span) => {
      const response = await this.apis.directory.groups.list({
        customer: options.userKey ? undefined : this.customerId,
        maxResults: options.maxResults,
        query: options.query,
        userKey: options.userKey,
        pageToken: options.pageToken
      });
      const page = toResultPage(response.data.groups?.map(toWorkspaceGroup), response.data.nextPageToken);
      span.setAttribute("workspace.result.count", page.resultCount);
      span.setAttribute("workspace.result.complete", page.complete);
      return page;
    });
  }

  async listGroupMembers(
    options: ListGroupMembersOptions
  ): Promise<ResultPage<WorkspaceGroupMember>> {
    return withGoogleSpan("directory.members.list", async (span) => {
      const response = await this.apis.directory.members.list({
        groupKey: options.groupKey,
        maxResults: options.maxResults,
        pageToken: options.pageToken
      });
      const page = toResultPage(
        response.data.members?.map(toWorkspaceGroupMember),
        response.data.nextPageToken
      );
      span.setAttribute("workspace.result.count", page.resultCount);
      span.setAttribute("workspace.result.complete", page.complete);
      return page;
    });
  }

  async listActivities(options: ListActivitiesOptions): Promise<ResultPage<WorkspaceActivity>> {
    return withGoogleSpan("reports.activities.list", async (span) => {
      const response = await this.apis.reports.activities.list({
        userKey: options.userKey,
        applicationName: "admin",
        maxResults: options.maxResults,
        eventName: options.eventName,
        startTime: options.startTime,
        endTime: options.endTime,
        pageToken: options.pageToken
      });
      const page = toResultPage(
        response.data.items?.map(toWorkspaceActivity),
        response.data.nextPageToken
      );
      span.setAttribute("workspace.result.count", page.resultCount);
      span.setAttribute("workspace.result.complete", page.complete);
      return page;
    });
  }

  /**
   * Reads for the tenant assessment. Users, ChromeOS devices and token audit
   * events are collected up to the budget. Single sign-on assignments are not
   * collected from Google in this version, and the snapshot says so.
   */
  async collectTenantSnapshot(budget: SnapshotBudget): Promise<TenantSnapshot> {
    const windowEnd = budget.asOf;
    const windowStart = new Date(Date.parse(budget.asOf) - budget.grantWindowDays * 24 * 60 * 60 * 1000).toISOString();
    const [users, chromeDevices, oauthGrants] = await Promise.all([
      withGoogleSpan("directory.users.list", async (span) => {
        const section = await collectPages(budget.maxUsers, async (pageToken) => {
          const response = await this.apis.directory.users.list({
            customer: this.customerId, maxResults: 500, orderBy: "email", projection: "basic", pageToken
          });
          return { items: (response.data.users ?? []).map(toWorkspaceUser), nextPageToken: response.data.nextPageToken };
        });
        recordSection(span, section);
        return section;
      }),
      withGoogleSpan("directory.chromeosdevices.list", async (span) => {
        const section = await collectPages(budget.maxDevices, async (pageToken) => {
          const response = await this.apis.directory.chromeosdevices.list({
            customerId: this.customerId, maxResults: 200, projection: "BASIC", pageToken
          });
          return {
            items: (response.data.chromeosdevices ?? []).map(toWorkspaceChromeDevice),
            nextPageToken: response.data.nextPageToken
          };
        });
        recordSection(span, section);
        return section;
      }),
      withGoogleSpan("reports.activities.list", async (span) => {
        const section = await collectPages(budget.maxGrantEvents, async (pageToken) => {
          const response = await this.apis.reports.activities.list({
            userKey: "all", applicationName: "token", eventName: "authorize",
            startTime: windowStart, endTime: windowEnd, maxResults: 1000, pageToken
          });
          return { items: (response.data.items ?? []).flatMap(toOAuthGrantEvents), nextPageToken: response.data.nextPageToken };
        });
        recordSection(span, section);
        return section;
      })
    ]);
    return {
      collectedAt: new Date().toISOString(),
      users,
      chromeDevices,
      oauthGrants: { ...oauthGrants, windowStart, windowEnd },
      sso: { status: "not_collected", reason: "single sign-on assignments are not read from Google in this version" }
    };
  }
}

function recordSection(
  span: { setAttribute(name: string, value: string | number | boolean): unknown },
  section: SnapshotSection<unknown>
): void {
  if (section.status !== "collected") return;
  span.setAttribute("workspace.result.count", section.items.length);
  span.setAttribute("workspace.result.complete", section.complete);
}

/** Follow provider pages until the end or until the server's budget is spent. */
async function collectPages<T>(
  max: number,
  fetchPage: (pageToken: string | undefined) => Promise<{ items: T[]; nextPageToken?: string | null }>
): Promise<SnapshotSection<T>> {
  const items: T[] = [];
  let pageToken: string | undefined;
  do {
    const page = await fetchPage(pageToken);
    items.push(...page.items);
    pageToken = page.nextPageToken ?? undefined;
  } while (pageToken && items.length < max);
  // Reaching the budget with more pages left means the section is a lower bound, and says so.
  return { status: "collected", items: items.slice(0, max), complete: !pageToken && items.length <= max };
}

export function toWorkspaceChromeDevice(device: admin_directory_v1.Schema$ChromeOsDevice): WorkspaceChromeDevice {
  const expiration = Number(device.autoUpdateExpiration);
  return {
    deviceId: device.deviceId ?? "",
    serialNumber: device.serialNumber ?? undefined,
    status: device.status ?? undefined,
    osVersion: device.osVersion ?? undefined,
    lastSync: device.lastSync ?? undefined,
    // The Directory API reports this as epoch milliseconds in a string. Absent or zero means unknown.
    autoUpdateExpiration: Number.isFinite(expiration) && expiration > 0 ? new Date(expiration).toISOString() : undefined,
    orgUnitPath: device.orgUnitPath ?? undefined,
    model: device.model ?? undefined
  };
}

export function toOAuthGrantEvents(activity: admin_reports_v1.Schema$Activity): OAuthGrantEvent[] {
  const userEmail = activity.actor?.email;
  if (!userEmail) return [];
  return (activity.events ?? []).flatMap((event) => {
    const parameter = (name: string) => event.parameters?.find((item) => item.name === name);
    const clientId = parameter("client_id")?.value;
    if (!clientId) return [];
    return [{
      userEmail,
      clientId,
      appName: parameter("app_name")?.value ?? undefined,
      scopes: parameter("scope")?.multiValue ?? [],
      time: activity.id?.time ?? undefined
    }];
  });
}

function withGoogleSpan<T>(operation: string, call: Parameters<typeof withSpan<T>>[2]): Promise<T> {
  return withSpan(
    `google.workspace ${operation}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        "server.address": "admin.googleapis.com",
        "workspace.api.operation": operation
      }
    },
    call
  );
}

export function toWorkspaceUser(user: admin_directory_v1.Schema$User): WorkspaceUser {
  return {
    id: user.id ?? "",
    primaryEmail: user.primaryEmail ?? "",
    fullName: user.name?.fullName ?? undefined,
    suspended: user.suspended ?? false,
    archived: user.archived ?? false,
    isAdmin: user.isAdmin ?? false,
    isDelegatedAdmin: user.isDelegatedAdmin ?? false,
    lastLoginTime: user.lastLoginTime ?? undefined,
    orgUnitPath: user.orgUnitPath ?? undefined,
    isEnrolledIn2Sv: user.isEnrolledIn2Sv ?? undefined,
    isEnforcedIn2Sv: user.isEnforcedIn2Sv ?? undefined
  };
}

export function toWorkspaceGroup(group: admin_directory_v1.Schema$Group): WorkspaceGroup {
  return {
    id: group.id ?? "",
    email: group.email ?? "",
    name: group.name ?? undefined,
    description: group.description || undefined,
    directMembersCount: group.directMembersCount ?? undefined,
    adminCreated: group.adminCreated ?? undefined
  };
}

export function toWorkspaceGroupMember(
  member: admin_directory_v1.Schema$Member
): WorkspaceGroupMember {
  return {
    id: member.id ?? "",
    email: member.email ?? undefined,
    role: member.role ?? undefined,
    status: member.status ?? undefined,
    type: member.type ?? undefined
  };
}

export function toWorkspaceActivity(activity: admin_reports_v1.Schema$Activity): WorkspaceActivity {
  return {
    id: activity.id?.uniqueQualifier ?? undefined,
    time: activity.id?.time ?? undefined,
    applicationName: activity.id?.applicationName ?? undefined,
    actorEmail: activity.actor?.email ?? undefined,
    events: (activity.events ?? []).map((event) => ({
      name: event.name ?? undefined,
      type: event.type ?? undefined,
      resourceIds: event.resourceIds ?? [],
      parameters: (event.parameters ?? []).map(toWorkspaceActivityParameter),
      status: event.status
        ? {
            eventStatus: event.status.eventStatus ?? undefined,
            errorCode: event.status.errorCode ?? undefined,
            httpStatusCode: event.status.httpStatusCode ?? undefined
          }
        : undefined
    }))
  };
}

function toWorkspaceActivityParameter(
  parameter: NonNullable<NonNullable<admin_reports_v1.Schema$Activity["events"]>[number]["parameters"]>[number]
): WorkspaceActivityParameter {
  const name = parameter.name ?? "unknown";

  if (parameter.value !== undefined && parameter.value !== null) {
    return { name, valueKind: "string", values: [parameter.value] };
  }
  if (parameter.intValue !== undefined && parameter.intValue !== null) {
    return { name, valueKind: "integer", values: [parameter.intValue] };
  }
  if (parameter.boolValue !== undefined && parameter.boolValue !== null) {
    return { name, valueKind: "boolean", values: [String(parameter.boolValue)] };
  }
  if (parameter.multiValue) {
    return { name, valueKind: "strings", values: parameter.multiValue };
  }
  if (parameter.multiIntValue) {
    return { name, valueKind: "integers", values: parameter.multiIntValue };
  }
  if (parameter.messageValue) {
    return { name, valueKind: "message", values: [serializeNestedMessage(parameter.messageValue)] };
  }
  if (parameter.multiMessageValue) {
    return {
      name,
      valueKind: "messages",
      values: parameter.multiMessageValue.map(serializeNestedMessage)
    };
  }

  return { name, valueKind: "unknown", values: [] };
}

function serializeNestedMessage(message: {
  parameter?: admin_reports_v1.Schema$NestedParameter[];
}): string {
  return JSON.stringify(
    (message.parameter ?? []).map((parameter) => ({
      name: parameter.name ?? "unknown",
      values: nestedParameterValues(parameter)
    }))
  );
}

function nestedParameterValues(parameter: admin_reports_v1.Schema$NestedParameter): string[] {
  if (parameter.value !== undefined && parameter.value !== null) {
    return [parameter.value];
  }
  if (parameter.intValue !== undefined && parameter.intValue !== null) {
    return [parameter.intValue];
  }
  if (parameter.boolValue !== undefined && parameter.boolValue !== null) {
    return [String(parameter.boolValue)];
  }
  if (parameter.multiValue) {
    return parameter.multiValue;
  }
  if (parameter.multiIntValue) {
    return parameter.multiIntValue;
  }
  if (parameter.multiBoolValue) {
    return parameter.multiBoolValue.map(String);
  }
  return [];
}

function toResultPage<T>(items: T[] | undefined, pageToken: string | null | undefined): ResultPage<T> {
  const normalizedItems = items ?? [];
  const nextPageToken = pageToken || undefined;
  return {
    items: normalizedItems,
    resultCount: normalizedItems.length,
    nextPageToken,
    complete: !nextPageToken
  };
}
