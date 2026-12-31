import { randomUUID } from "node:crypto";
import type { ToolAnnotations } from "@modelcontextprotocol/server";
import { SpanKind } from "@opentelemetry/api";
import * as z from "zod/v4";
import { Logger } from "./logger.js";
import { canExposeTool, ToolName, ToolPolicy, TOOL_PERMISSIONS } from "./security/toolPolicy.js";
import { mcpParentContext, withSpan } from "./telemetry.js";

// Shared plumbing for every tool: registration gate, invocation gate, span, sanitized failure, validated output.

export function toolConfig<Input extends z.ZodType, Output extends z.ZodType>(
  name: ToolName,
  description: string,
  inputSchema: Input,
  outputSchema: Output
) {
  return {
    title: TOOL_PERMISSIONS[name].title,
    description,
    inputSchema,
    outputSchema,
    annotations: toolAnnotations(name),
    _meta: toolMeta(name)
  };
}

export function resultPageSchema<T extends z.ZodType>(itemSchema: T) {
  return z.object({
    items: z.array(itemSchema),
    resultCount: z.number().int().nonnegative(),
    nextPageToken: z.string().optional(),
    complete: z.boolean()
  });
}

export function toolCanBeRegistered(policy: ToolPolicy, logger: Logger, name: ToolName): boolean {
  if (!canExposeTool(policy, name)) {
    logger.info("tool_hidden", {
      tool: name,
      securityProfile: policy.profile,
      requiredScopes: TOOL_PERMISSIONS[name].requiredScopes
    });
    return false;
  }

  return true;
}

export async function assertToolAllowed(policy: ToolPolicy, logger: Logger, name: ToolName): Promise<void> {
  await withSpan(
    "policy.evaluate",
    {
      attributes: {
        "policy.engine": "workspace-tool-policy",
        "policy.profile": policy.profile,
        "mcp.tool.name": name,
        "policy.required_scopes": TOOL_PERMISSIONS[name].requiredScopes
      }
    },
    async (span) => {
      const allowed = canExposeTool(policy, name);
      span.setAttribute("policy.decision", allowed ? "allow" : "deny");
      if (allowed) {
        return;
      }

      logger.warn("tool_denied", {
        tool: name,
        securityProfile: policy.profile,
        requiredScopes: TOOL_PERMISSIONS[name].requiredScopes
      });
      throw new Error(`Tool not permitted by server policy: ${name}`);
    }
  );
}

export function withToolSpan<T>(
  name: ToolName,
  policy: ToolPolicy,
  logger: Logger,
  meta: Parameters<typeof mcpParentContext>[0],
  operation: Parameters<typeof withSpan<T>>[2]
): Promise<T> {
  return withSpan(
    `tools/call ${name}`,
    {
      kind: SpanKind.SERVER,
      parentContext: mcpParentContext(meta),
      attributes: {
        "mcp.method.name": "tools/call",
        "mcp.tool.name": name,
        "mcp.tool.read_only": TOOL_PERMISSIONS[name].mutatesWorkspace !== true,
        "policy.profile": policy.profile
      }
    },
    async (span) => {
      try {
        return await operation(span);
      } catch {
        const operationId = randomUUID();
        const code = "WORKSPACE_TOOL_FAILED";
        span.setAttribute("workspace.operation.id", operationId);
        logger.error("tool_failed", { tool: name, code, operationId });
        // The SDK returns thrown messages to callers. Never attach the original cause.
        throw new Error(`${code}: Request could not be completed. Reference: ${operationId}`);
      }
    }
  );
}

function toolAnnotations(name: ToolName): ToolAnnotations {
  const mutates = TOOL_PERMISSIONS[name].mutatesWorkspace === true;
  return {
    readOnlyHint: !mutates,
    destructiveHint: mutates,
    idempotentHint: !mutates,
    openWorldHint: TOOL_PERMISSIONS[name].readsUntrustedWorkspaceData
  };
}

function toolMeta(name: ToolName) {
  return {
    "com.anthony.workspace-admin/security-profile-risk": TOOL_PERMISSIONS[name].risk,
    "com.anthony.workspace-admin/required-scopes": TOOL_PERMISSIONS[name].requiredScopes,
    "com.anthony.workspace-admin/permission-boundary": "server-enforced"
  };
}

export function jsonResponse<T extends Record<string, unknown>>(schema: z.ZodType<T>, data: T) {
  // Validate inside the sanitized failure boundary, before the SDK's own validation.
  const validated = schema.parse(data);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(validated, null, 2)
      }
    ],
    structuredContent: validated
  };
}
