import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Logger } from "./logger.js";
import type { ToolPolicy } from "./security/toolPolicy.js";
import { assertToolAllowed, jsonResponse, toolCanBeRegistered, toolConfig, withToolSpan } from "./toolRuntime.js";
import { assessTenant } from "./workspace/tenantAssessment.js";
import type { SnapshotBudget, TenantSnapshotSource } from "./workspace/types.js";

/**
 * How much one assessment may read. These are server constants on purpose: a
 * caller, or text that has steered a caller, cannot raise them.
 */
export const ASSESSMENT_BUDGET: Omit<SnapshotBudget, "asOf"> = {
  maxUsers: 5000,
  maxDevices: 10000,
  maxGrantEvents: 5000,
  grantWindowDays: 30
};

const AssessmentInput = z.object({
  asOf: z.iso.datetime().optional(),
  sampleLimit: z.number().int().min(1).max(50).default(10)
});

const Area = z.enum(["admins", "sso", "oauth", "chromeos"]);
const AssessmentOutput = z.object({
  assessment: z.object({
    generatedAt: z.string(),
    asOf: z.string(),
    summary: z.object({
      users: z.object({
        total: z.number().int(), active: z.number().int(), superAdmins: z.number().int(), delegatedAdmins: z.number().int()
      }).optional(),
      chromeDevices: z.object({ total: z.number().int(), active: z.number().int() }).optional(),
      oauthApps: z.object({ distinctApps: z.number().int(), grantEvents: z.number().int() }).optional()
    }),
    findings: z.array(z.object({
      rule: z.string(),
      area: Area,
      severity: z.enum(["high", "medium", "info"]),
      title: z.string(),
      count: z.number().int().nonnegative(),
      sample: z.array(z.string()),
      evidence: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()]))
    })),
    evidenceGaps: z.array(z.object({ code: z.string(), area: Area, detail: z.string() })),
    dataHandling: z.string()
  })
});

export function isTenantSnapshotSource(client: unknown): client is TenantSnapshotSource {
  return typeof (client as Partial<TenantSnapshotSource> | null)?.collectTenantSnapshot === "function";
}

export function registerAssessmentTool(
  server: McpServer, source: TenantSnapshotSource, logger: Logger, policy: ToolPolicy
): void {
  if (!toolCanBeRegistered(policy, logger, "workspace_tenant_assessment")) return;
  server.registerTool(
    "workspace_tenant_assessment",
    toolConfig(
      "workspace_tenant_assessment",
      "Assess the whole tenant against fixed rules: administrators, accounts outside single sign-on, risky OAuth grants, and ChromeOS fleet state. Returns counts, capped samples, and what could not be checked. Reads only.",
      AssessmentInput, AssessmentOutput
    ),
    async (input, ctx) =>
      withToolSpan("workspace_tenant_assessment", policy, logger, ctx.mcpReq._meta, async (span) => {
        await assertToolAllowed(policy, logger, "workspace_tenant_assessment");
        const args = AssessmentInput.parse(input);
        const now = Date.now();
        // A future as-of date would manufacture dormancy and expiry findings. Clamp to now.
        const asOf = new Date(Math.min(args.asOf ? Date.parse(args.asOf) : now, now)).toISOString();
        logger.info("tool_called", { tool: "workspace_tenant_assessment", sampleLimit: args.sampleLimit });
        const snapshot = await source.collectTenantSnapshot({ ...ASSESSMENT_BUDGET, asOf });
        const assessment = assessTenant(snapshot, { asOf, sampleLimit: args.sampleLimit });
        span.setAttribute("workspace.result.finding_count", assessment.findings.length);
        span.setAttribute("workspace.result.evidence_gap_count", assessment.evidenceGaps.length);
        return jsonResponse(AssessmentOutput, { assessment });
      })
  );
}
