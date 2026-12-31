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
    // One line per hidden tool per server instance; HTTP builds an instance per request.
    logger.debug("tool_hidden", {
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
      } catch (error) {
        const reference = randomUUID();
        const code = "WORKSPACE_TOOL_FAILED";
        const diagnosis = diagnoseFailure(error);
        span.setAttribute("workspace.error.reference", reference);
        span.setAttribute("error.type", diagnosis.errorType);
        logger.error("tool_failed", { tool: name, code, reference, ...diagnosis });
        // The SDK returns thrown messages to callers. Never attach the original cause.
        throw new Error(`${code}: Request could not be completed. Reference: ${reference}`);
      }
    }
  );
}

/**
 * What an operator needs to triage a failure, and nothing a provider could have put in a message:
 * the error class, an HTTP status if the provider reported one, and for schema failures the
 * field paths (schema keys, never values). Messages and stacks are never logged.
 */
export function diagnoseFailure(error: unknown): { errorType: string; providerStatus?: number; invalidPaths?: string[] } {
  if (!(error instanceof Error)) return { errorType: `non-error:${typeof error}` };
  const errorType = /^[A-Za-z0-9_$]{1,64}$/.test(error.name) ? error.name : "Error";
  const candidate = error as { status?: unknown; code?: unknown; response?: { status?: unknown }; issues?: unknown };
  const status = [candidate.status, candidate.response?.status, candidate.code]
    .find((value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599);
  const invalidPaths = Array.isArray(candidate.issues)
    ? candidate.issues.slice(0, 5).map((issue) => {
        const path = (issue as { path?: unknown }).path;
        return Array.isArray(path) ? path.filter((part) => typeof part !== "symbol").join(".").slice(0, 80) : "";
      })
    : undefined;
  return { errorType, ...(status ? { providerStatus: status } : {}), ...(invalidPaths ? { invalidPaths } : {}) };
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
