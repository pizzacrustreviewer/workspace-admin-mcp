import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ChangeController } from "./changes/changeController.js";
import { isTenantSnapshotSource, registerAssessmentTool } from "./assessmentTools.js";
import { registerChangeTools } from "./changeTools.js";
import { Logger } from "./logger.js";
import { ToolPolicy } from "./security/toolPolicy.js";
import {
  assertToolAllowed, jsonResponse, resultPageSchema, toolCanBeRegistered, toolConfig, withToolSpan
} from "./toolRuntime.js";
import { buildPrivilegedUserReview } from "./workspace/privilegedUserReview.js";
import {
  ResultPage,
  WorkspaceActivity,
  WorkspaceAdminClient
} from "./workspace/types.js";

const MaxResultsSchema = z.number().int().min(1).max(200).default(50);
const PageTokenSchema = z.string().min(1).max(2048).optional();
const ResourceKeySchema = z.string().trim().min(1).max(320).regex(/^[^\r\n]+$/);
const AuditActorSchema = ResourceKeySchema.refine((key) => key.toLowerCase() !== "all", {
  message: "An individual audit actor is required; all is not permitted"
});

const UsersListInput = z.object({
  maxResults: MaxResultsSchema,
  query: z.string().min(1).max(500).optional(),
  pageToken: PageTokenSchema
});

const UserGetInput = z.object({ userKey: ResourceKeySchema });

const GroupsListInput = z.object({
  maxResults: MaxResultsSchema,
  query: z.string().min(1).max(500).optional(),
  pageToken: PageTokenSchema
});

const GroupMembersListInput = z.object({
  groupKey: ResourceKeySchema,
  maxResults: MaxResultsSchema,
  pageToken: PageTokenSchema
});

const UserMembershipsListInput = z.object({
  userKey: ResourceKeySchema,
  maxResults: MaxResultsSchema,
  pageToken: PageTokenSchema
});

const ActivitySearchInput = z
  .object({
    userKey: AuditActorSchema,
    maxResults: z.number().int().min(1).max(100).default(25),
    eventName: z.string().regex(/^[A-Za-z0-9_]+$/).max(120).optional(),
    startTime: z.iso.datetime(),
    endTime: z.iso.datetime(),
    pageToken: PageTokenSchema,
    includeParameters: z.boolean().default(false)
  })
  .superRefine(validateActivityWindow);

const PrivilegedUserReviewInput = z
  .object({
    userKey: AuditActorSchema,
    membershipLimit: z.number().int().min(1).max(200).default(100),
    activityLimit: z.number().int().min(1).max(100).default(50),
    membershipPageToken: PageTokenSchema,
    activityPageToken: PageTokenSchema,
    startTime: z.iso.datetime(),
    endTime: z.iso.datetime()
  })
  .superRefine(validateActivityWindow);

const WorkspaceUserSchema = z.object({
  id: z.string(),
  primaryEmail: z.string(),
  fullName: z.string().optional(),
  suspended: z.boolean(),
  archived: z.boolean(),
  isAdmin: z.boolean(),
  isDelegatedAdmin: z.boolean(),
  lastLoginTime: z.string().optional(),
  orgUnitPath: z.string().optional(),
  isEnrolledIn2Sv: z.boolean().optional(),
  isEnforcedIn2Sv: z.boolean().optional()
});

const WorkspaceGroupSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  directMembersCount: z.string().optional(),
  adminCreated: z.boolean().optional()
});

const WorkspaceGroupMemberSchema = z.object({
  id: z.string(),
  email: z.string().optional(),
  role: z.string().optional(),
  status: z.string().optional(),
  type: z.string().optional()
});

const WorkspaceActivityParameterSchema = z.object({
  name: z.string(),
  valueKind: z.enum([
    "string",
    "integer",
    "boolean",
    "strings",
    "integers",
    "message",
    "messages",
    "unknown"
  ]),
  values: z.array(z.string())
});

const WorkspaceActivityEventSchema = z.object({
  name: z.string().optional(),
  type: z.string().optional(),
  resourceIds: z.array(z.string()),
  parameters: z.array(WorkspaceActivityParameterSchema).optional(),
  status: z
    .object({
      eventStatus: z.string().optional(),
      errorCode: z.string().optional(),
      httpStatusCode: z.number().int().optional()
    })
    .optional()
});

const WorkspaceActivitySchema = z.object({
  id: z.string().optional(),
  time: z.string().optional(),
  applicationName: z.string().optional(),
  actorEmail: z.string().optional(),
  events: z.array(WorkspaceActivityEventSchema)
});

const UsersListOutput = z.object({ users: resultPageSchema(WorkspaceUserSchema) });
const UserGetOutput = z.object({ user: WorkspaceUserSchema });
const GroupsListOutput = z.object({ groups: resultPageSchema(WorkspaceGroupSchema) });
const GroupMembersListOutput = z.object({ members: resultPageSchema(WorkspaceGroupMemberSchema) });
const ActivitySearchOutput = z.object({ activities: resultPageSchema(WorkspaceActivitySchema) });
const PrivilegedUserReviewOutput = z.object({
  review: z.object({
    generatedAt: z.string(),
    subject: WorkspaceUserSchema,
    privilege: z.object({
      isAdmin: z.boolean(),
      isDelegatedAdmin: z.boolean()
    }),
    memberships: resultPageSchema(WorkspaceGroupSchema),
    recentAdminActivity: resultPageSchema(WorkspaceActivitySchema),
    evidenceWindow: z.object({ startTime: z.string(), endTime: z.string() }).optional(),
    findings: z.array(
      z.object({
        rule: z.string(),
        severity: z.enum(["high", "medium"]),
        title: z.string(),
        evidence: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()]))
      })
    ),
    evidenceGaps: z.array(z.object({ code: z.string(), detail: z.string() })),
    dataHandling: z.string()
  })
});

export function createMcpServer(
  client: WorkspaceAdminClient,
  logger: Logger,
  policy: ToolPolicy,
  changes?: ChangeController
): McpServer {
  const server = new McpServer({
    name: "google-workspace-admin",
    version: "0.4.0"
  });

  if (toolCanBeRegistered(policy, logger, "workspace_users_list")) {
    server.registerTool(
      "workspace_users_list",
      toolConfig(
        "workspace_users_list",
        "List Google Workspace users using bounded pages and safe profile fields.",
        UsersListInput,
        UsersListOutput
      ),
      async (input, ctx) =>
        withToolSpan("workspace_users_list", policy, logger, ctx.mcpReq._meta, async (span) => {
          await assertToolAllowed(policy, logger, "workspace_users_list");
          const args = UsersListInput.parse(input);
          logger.info("tool_called", {
            tool: "workspace_users_list",
            maxResults: args.maxResults,
            hasQuery: Boolean(args.query),
            hasPageToken: Boolean(args.pageToken)
          });
          const users = await client.listUsers(args);
          recordPageResult(span, users);
          return jsonResponse(UsersListOutput, { users });
        })
    );
  }

  if (toolCanBeRegistered(policy, logger, "workspace_user_get")) {
    server.registerTool(
      "workspace_user_get",
      toolConfig(
        "workspace_user_get",
        "Retrieve one Google Workspace user by email, alias, or immutable ID.",
        UserGetInput,
        UserGetOutput
      ),
      async (input, ctx) =>
        withToolSpan("workspace_user_get", policy, logger, ctx.mcpReq._meta, async () => {
          await assertToolAllowed(policy, logger, "workspace_user_get");
          const args = UserGetInput.parse(input);
          logger.info("tool_called", { tool: "workspace_user_get" });
          const user = await client.getUser(args.userKey);
          return jsonResponse(UserGetOutput, { user });
        })
    );
  }

  if (toolCanBeRegistered(policy, logger, "workspace_groups_list")) {
    server.registerTool(
      "workspace_groups_list",
      toolConfig(
        "workspace_groups_list",
        "List Google Workspace groups using bounded pages and basic metadata.",
        GroupsListInput,
        GroupsListOutput
      ),
      async (input, ctx) =>
        withToolSpan("workspace_groups_list", policy, logger, ctx.mcpReq._meta, async (span) => {
          await assertToolAllowed(policy, logger, "workspace_groups_list");
          const args = GroupsListInput.parse(input);
          logger.info("tool_called", {
            tool: "workspace_groups_list",
            maxResults: args.maxResults,
            hasQuery: Boolean(args.query),
            hasPageToken: Boolean(args.pageToken)
          });
          const groups = await client.listGroups(args);
          recordPageResult(span, groups);
          return jsonResponse(GroupsListOutput, { groups });
        })
    );
  }

  if (toolCanBeRegistered(policy, logger, "workspace_group_members_list")) {
    server.registerTool(
      "workspace_group_members_list",
      toolConfig(
        "workspace_group_members_list",
        "List direct members of one Workspace group using a dedicated member-read scope.",
        GroupMembersListInput,
        GroupMembersListOutput
      ),
      async (input, ctx) =>
        withToolSpan("workspace_group_members_list", policy, logger, ctx.mcpReq._meta, async (span) => {
          await assertToolAllowed(policy, logger, "workspace_group_members_list");
          const args = GroupMembersListInput.parse(input);
          logger.info("tool_called", {
            tool: "workspace_group_members_list",
            maxResults: args.maxResults,
            hasPageToken: Boolean(args.pageToken)
          });
          const members = await client.listGroupMembers(args);
          recordPageResult(span, members);
          return jsonResponse(GroupMembersListOutput, { members });
        })
    );
  }

  if (toolCanBeRegistered(policy, logger, "workspace_user_memberships_list")) {
    server.registerTool(
      "workspace_user_memberships_list",
      toolConfig(
        "workspace_user_memberships_list",
        "List groups that contain one Workspace user.",
        UserMembershipsListInput,
        GroupsListOutput
      ),
      async (input, ctx) =>
        withToolSpan("workspace_user_memberships_list", policy, logger, ctx.mcpReq._meta, async (span) => {
          await assertToolAllowed(policy, logger, "workspace_user_memberships_list");
          const args = UserMembershipsListInput.parse(input);
          logger.info("tool_called", {
            tool: "workspace_user_memberships_list",
            maxResults: args.maxResults,
            hasPageToken: Boolean(args.pageToken)
          });
          const groups = await client.listGroups({
            userKey: args.userKey,
            maxResults: args.maxResults,
            pageToken: args.pageToken
          });
          recordPageResult(span, groups);
          return jsonResponse(GroupsListOutput, { groups });
        })
    );
  }

  if (toolCanBeRegistered(policy, logger, "workspace_admin_activity_search")) {
    server.registerTool(
      "workspace_admin_activity_search",
      toolConfig(
        "workspace_admin_activity_search",
        "Search Admin actions performed by one user, not actions targeting that user. Event parameters are excluded by default.",
        ActivitySearchInput,
        ActivitySearchOutput
      ),
      async (input, ctx) =>
        withToolSpan("workspace_admin_activity_search", policy, logger, ctx.mcpReq._meta, async (span) => {
          await assertToolAllowed(policy, logger, "workspace_admin_activity_search");
          const args = ActivitySearchInput.parse(input);
          logger.info("tool_called", {
            tool: "workspace_admin_activity_search",
            maxResults: args.maxResults,
            hasEventFilter: Boolean(args.eventName),
            hasPageToken: Boolean(args.pageToken),
            includesParameters: args.includeParameters
          });
          const page = await client.listActivities(args);
          const activities = args.includeParameters ? page : withoutActivityParameters(page);
          recordPageResult(span, activities);
          return jsonResponse(ActivitySearchOutput, { activities });
        })
    );
  }

  if (toolCanBeRegistered(policy, logger, "workspace_privileged_user_review")) {
    server.registerTool(
      "workspace_privileged_user_review",
      toolConfig(
        "workspace_privileged_user_review",
        "Inspect one user's privilege state, memberships, and Admin actions performed by that user. Evidence pages can be continued independently.",
        PrivilegedUserReviewInput,
        PrivilegedUserReviewOutput
      ),
      async (input, ctx) =>
        withToolSpan("workspace_privileged_user_review", policy, logger, ctx.mcpReq._meta, async (span) => {
          await assertToolAllowed(policy, logger, "workspace_privileged_user_review");
          const args = PrivilegedUserReviewInput.parse(input);
          logger.info("tool_called", {
            tool: "workspace_privileged_user_review",
            membershipLimit: args.membershipLimit,
            activityLimit: args.activityLimit
          });
          const [user, memberships, activities] = await Promise.all([
            client.getUser(args.userKey),
            client.listGroups({
              userKey: args.userKey,
              maxResults: args.membershipLimit,
              pageToken: args.membershipPageToken
            }),
            client.listActivities({
              userKey: args.userKey,
              maxResults: args.activityLimit,
              startTime: args.startTime,
              endTime: args.endTime,
              pageToken: args.activityPageToken
            })
          ]);
          const review = buildPrivilegedUserReview({
            user, memberships, activities,
            evidenceWindow: { startTime: args.startTime, endTime: args.endTime }
          });
          span.setAttribute("workspace.result.evidence_gap_count", review.evidenceGaps.length);
          span.setAttribute("workspace.result.finding_count", review.findings.length);
          span.setAttribute("workspace.result.memberships_complete", memberships.complete);
          span.setAttribute("workspace.result.activity_complete", activities.complete);
          return jsonResponse(PrivilegedUserReviewOutput, { review });
        })
    );
  }

  // The assessment needs a data source that can collect a whole-tenant snapshot.
  if (isTenantSnapshotSource(client)) registerAssessmentTool(server, client, logger, policy);

  // Change tools exist only when the entrypoint supplies a controller. HTTP never does.
  if (changes) registerChangeTools(server, changes, logger, policy);

  return server;
}

function validateActivityWindow(
  input: { startTime: string; endTime: string },
  context: z.RefinementCtx
): void {
  const start = Date.parse(input.startTime);
  const end = Date.parse(input.endTime);
  const maximumWindowMs = 31 * 24 * 60 * 60 * 1000;

  if (start >= end) {
    context.addIssue({
      code: "custom",
      path: ["endTime"],
      message: "endTime must be after startTime"
    });
  } else if (end - start > maximumWindowMs) {
    context.addIssue({
      code: "custom",
      path: ["endTime"],
      message: "activity search windows cannot exceed 31 days"
    });
  }
}

function withoutActivityParameters(
  page: ResultPage<WorkspaceActivity>
): ResultPage<WorkspaceActivity> {
  return {
    ...page,
    items: page.items.map((activity) => ({
      ...activity,
      events: activity.events.map(({ parameters: _parameters, ...event }) => event)
    }))
  };
}

function recordPageResult(
  span: { setAttribute(name: string, value: string | number | boolean): unknown },
  page: { resultCount: number; complete: boolean }
): void {
  span.setAttribute("workspace.result.count", page.resultCount);
  span.setAttribute("workspace.result.complete", page.complete);
}
