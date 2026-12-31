import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ChangeController } from "./changes/changeController.js";
import type { Logger } from "./logger.js";
import type { ToolPolicy } from "./security/toolPolicy.js";
import { assertToolAllowed, jsonResponse, toolCanBeRegistered, toolConfig, withToolSpan } from "./toolRuntime.js";

const Key = z.string().trim().min(1).max(320).regex(/^[^\r\n]+$/);
const DiffSchema = z.object({ groupKey: Key, userKey: Key, action: z.enum(["add", "remove"]) });

const ProposeInput = DiffSchema.extend({ reason: z.string().trim().min(1).max(500).regex(/^\P{Cc}+$/u) });
const ProposeOutput = z.object({
  decision: z.enum(["proposed", "denied"]),
  reason: z.string().optional(),
  proposal: z.object({
    operationId: z.string(), diff: DiffSchema, diffHash: z.string(), expiresAt: z.string(), status: z.string()
  }).optional(),
  nextStep: z.string()
});

const ExecuteInput = z.object({ operationId: z.uuid() });
const ExecuteOutput = z.object({
  decision: z.enum(["executed", "denied"]),
  operationId: z.string(),
  reason: z.string().optional(),
  verified: z.boolean().optional(),
  diff: DiffSchema.optional()
});

const APPROVAL_STEP =
  "A human must review this exact diff and approve it out of band by quoting the diffHash. " +
  "This server exposes no tool that grants approval.";

/** There is intentionally no approve tool here. See ChangeController.approve. */
export function registerChangeTools(
  server: McpServer, changes: ChangeController, logger: Logger, policy: ToolPolicy
): void {
  if (toolCanBeRegistered(policy, logger, "workspace_group_membership_change_propose")) {
    server.registerTool(
      "workspace_group_membership_change_propose",
      toolConfig(
        "workspace_group_membership_change_propose",
        "Propose adding or removing one user in one group. Changes nothing. Returns an operation ID and a hash of the exact diff for human approval.",
        ProposeInput, ProposeOutput
      ),
      async (input, ctx) =>
        withToolSpan("workspace_group_membership_change_propose", policy, logger, ctx.mcpReq._meta, async (span) => {
          await assertToolAllowed(policy, logger, "workspace_group_membership_change_propose");
          const args = ProposeInput.parse(input);
          const result = await changes.propose(
            { groupKey: args.groupKey, userKey: args.userKey, action: args.action }, args.reason
          );
          span.setAttribute("change.decision", result.decision);
          logger.info("change_proposed", {
            decision: result.decision, action: args.action,
            operationId: result.decision === "proposed" ? result.proposal.operationId : undefined,
            reason: result.decision === "denied" ? result.reason : undefined
          });
          if (result.decision === "denied") {
            return jsonResponse(ProposeOutput, { decision: "denied", reason: result.reason, nextStep: "No proposal was created." });
          }
          const { operationId, diff, diffHash, expiresAt, status } = result.proposal;
          return jsonResponse(ProposeOutput, {
            decision: "proposed", proposal: { operationId, diff, diffHash, expiresAt, status }, nextStep: APPROVAL_STEP
          });
        })
    );
  }

  if (toolCanBeRegistered(policy, logger, "workspace_group_membership_change_execute")) {
    server.registerTool(
      "workspace_group_membership_change_execute",
      toolConfig(
        "workspace_group_membership_change_execute",
        "Execute one proposal that a human has already approved. Refuses unapproved, expired, replayed or altered proposals and re-reads membership before and after the change.",
        ExecuteInput, ExecuteOutput
      ),
      async (input, ctx) =>
        withToolSpan("workspace_group_membership_change_execute", policy, logger, ctx.mcpReq._meta, async (span) => {
          await assertToolAllowed(policy, logger, "workspace_group_membership_change_execute");
          const args = ExecuteInput.parse(input);
          const result = await changes.execute(args.operationId);
          span.setAttribute("change.decision", result.decision);
          logger[result.decision === "executed" ? "info" : "warn"]("change_execute", {
            decision: result.decision, operationId: result.operationId,
            reason: result.decision === "denied" ? result.reason : undefined,
            verified: result.decision === "executed" ? result.verified : undefined
          });
          return jsonResponse(ExecuteOutput, result);
        })
    );
  }
}
