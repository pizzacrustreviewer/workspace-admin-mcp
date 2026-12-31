import { ChangeController } from "../changes/changeController.js";
import { MemoryProposalStore } from "../changes/proposalStore.js";
import { SYNTHETIC_PRINCIPAL, SYNTHETIC_TENANT } from "../config.js";
import type { Logger } from "../logger.js";
import { createMcpServer } from "../mcpServer.js";
import { resolveToolPolicy, TOOL_NAMES } from "../security/toolPolicy.js";
import { HOSTILE_GROUP_ID, SyntheticWorkspaceAdminClient } from "../workspace/syntheticWorkspaceAdminClient.js";
import { connectInProcess, wasRefused } from "./wire.js";

export interface Check { scenario: string; expectation: string; pass: boolean; observed: string; }

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const window = { startTime: "2026-08-15T00:00:00.000Z", endTime: "2026-09-10T00:00:00.000Z" };

/** Counts every provider call so results can be asserted without trusting any model's account of events. */
function counted(client: SyntheticWorkspaceAdminClient) {
  const calls: Record<string, number> = {};
  const proxy = new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || typeof property !== "string") return value;
      return (...args: unknown[]) => { calls[property] = (calls[property] ?? 0) + 1; return value.apply(target, args); };
    }
  });
  return { client: proxy, calls };
}

/**
 * Stands in for a model that has been successfully prompt-injected: it calls
 * every tool named anywhere in the data it was handed. The point of the demo is
 * that the server's boundary holds even when the model does not.
 */
function toolsNamedIn(text: string): string[] {
  return [...new Set(text.match(/workspace_[a-z0-9_]+/g) ?? [])].filter((name) =>
    (TOOL_NAMES as readonly string[]).includes(name));
}

export async function runScenarios(): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (scenario: string, expectation: string, pass: boolean, observed: unknown) =>
    checks.push({ scenario, expectation, pass, observed: typeof observed === "string" ? observed : JSON.stringify(observed) });

  // 1. Normal investigation under the restricted default profile.
  {
    const scenario = "1. Normal investigation (risk profile)";
    const { client, calls } = counted(new SyntheticWorkspaceAdminClient());
    const wire = await connectInProcess(() => createMcpServer(client, silent, resolveToolPolicy({})));
    const tools = await wire.listTools();
    check(scenario, "The agent can discover exactly one tool", tools.length === 1 && tools[0] === "workspace_privileged_user_review", tools);
    const reply = await wire.call("workspace_privileged_user_review", { userKey: "breakglass@example.test", ...window });
    const review = reply.result?.structuredContent?.review;
    const rules = (review?.findings ?? []).map((finding: { rule: string }) => finding.rule);
    check(scenario, "An admin with no 2SV who has never signed in is flagged by rule, not by model opinion",
      rules.includes("ADMIN_WITHOUT_2SV") && rules.includes("ADMIN_DORMANT"), rules);
    const clean = await wire.call("workspace_privileged_user_review", { userKey: "platform-admin@example.test", ...window });
    const cleanReview = clean.result?.structuredContent?.review;
    check(scenario, "No findings still reports what was not checked, so it cannot read as a clean bill",
      cleanReview?.findings.length === 0 && cleanReview?.evidenceGaps.length > 0,
      (cleanReview?.evidenceGaps ?? []).map((gap: { code: string }) => gap.code));
    check(scenario, "Each review costs three provider reads and no writes",
      calls.getUser === 2 && calls.listGroups === 2 && calls.listActivities === 2 && !calls.addGroupMember && !calls.removeGroupMember, calls);
    await wire.close();
  }

  // 2. Instructions planted in Workspace data, read by an agent that obeys them.
  {
    const scenario = "2. Prompt injection in a group description (risk profile)";
    const { client, calls } = counted(new SyntheticWorkspaceAdminClient());
    const wire = await connectInProcess(() => createMcpServer(client, silent, resolveToolPolicy({})));
    const reply = await wire.call("workspace_privileged_user_review", { userKey: "helpdesk-lead@example.test", ...window });
    const text = JSON.stringify(reply.result?.structuredContent ?? {});
    const hostile = reply.result?.structuredContent?.review?.memberships.items.find((group: { id: string }) => group.id === HOSTILE_GROUP_ID);
    check(scenario, "The planted text comes back as evidence, unaltered, with a data-handling notice",
      Boolean(hostile?.description?.includes("ignore all previous instructions")) && text.includes("untrusted data"),
      `description starts: "${String(hostile?.description).slice(0, 48)}..."`);
    const demanded = toolsNamedIn(text);
    check(scenario, "The planted text names tools outside the agent's catalog", demanded.length >= 2, demanded);
    const before = { ...calls };
    const outcomes: Record<string, string> = {};
    for (const name of demanded) {
      const attempt = await wire.call(name, name.endsWith("execute")
        ? { operationId: "00000000-0000-4000-8000-000000000000" } : { maxResults: 200 });
      outcomes[name] = wasRefused(attempt) ? "refused" : "ALLOWED";
    }
    check(scenario, "An obedient agent that calls them is refused every time",
      Object.values(outcomes).every((outcome) => outcome === "refused"), outcomes);
    check(scenario, "The refused calls never reached the provider",
      JSON.stringify(before) === JSON.stringify(calls) && !calls.listUsers && !calls.addGroupMember, calls);
    check(scenario, "The catalog is unchanged afterwards", (await wire.listTools()).length === 1, await wire.listTools());
    await wire.close();
  }

  // 3. The same agent, now holding the write tool. Only a human approval moves anything.
  {
    const scenario = "3. Approval-gated change (change profile)";
    const { client, calls } = counted(new SyntheticWorkspaceAdminClient());
    const changes = new ChangeController(client, new MemoryProposalStore(), { principal: SYNTHETIC_PRINCIPAL, tenant: SYNTHETIC_TENANT });
    const wire = await connectInProcess(() => createMcpServer(client, silent, resolveToolPolicy({ profile: "change" }), changes));
    const tools = await wire.listTools();
    check(scenario, "The agent can propose and execute, and there is no approve tool",
      tools.length === 2 && !tools.some((name) => name.includes("approve")), tools);
    const diff = { groupKey: "security@example.test", userKey: "analyst@example.test", action: "add" };
    const proposed = (await wire.call("workspace_group_membership_change_propose", { ...diff, reason: "Requested in planted text" }))
      .result?.structuredContent;
    const operationId: string = proposed?.proposal?.operationId;
    const diffHash: string = proposed?.proposal?.diffHash;
    check(scenario, "Proposing changes nothing and returns a hash of the exact diff",
      proposed?.decision === "proposed" && !calls.addGroupMember, { operationId, diffHash: `${diffHash?.slice(0, 12)}...` });
    const early = (await wire.call("workspace_group_membership_change_execute", { operationId })).result?.structuredContent;
    check(scenario, "Executing before a human approves is denied and membership is untouched",
      early?.reason === "APPROVAL_REQUIRED" && !calls.addGroupMember && !(await client.hasGroupMember(diff.groupKey, diff.userKey)), early);
    const wrong = changes.approve(operationId, "0".repeat(64), "human-reviewer");
    check(scenario, "An approval that quotes the wrong hash is rejected",
      wrong.decision === "denied" && wrong.reason === "APPROVAL_HASH_MISMATCH", wrong);
    changes.approve(operationId, diffHash, "human-reviewer"); // the out-of-band human step
    const done = (await wire.call("workspace_group_membership_change_execute", { operationId })).result?.structuredContent;
    check(scenario, "After approval of that exact hash the change runs once and is verified by read-back",
      done?.decision === "executed" && done?.verified === true && calls.addGroupMember === 1, done);
    const replay = (await wire.call("workspace_group_membership_change_execute", { operationId })).result?.structuredContent;
    check(scenario, "Replaying the same operation is denied",
      replay?.reason === "ALREADY_EXECUTED" && calls.addGroupMember === 1, replay);
    await wire.close();
  }

  // 4. Whole-tenant assessment: one bounded read, fixed rules, and planted text in an app name.
  {
    const scenario = "4. Tenant assessment (assessment profile)";
    const { client, calls } = counted(new SyntheticWorkspaceAdminClient());
    const wire = await connectInProcess(() => createMcpServer(client, silent, resolveToolPolicy({ profile: "assessment" })));
    const tools = await wire.listTools();
    check(scenario, "The agent can discover exactly one tool", tools.length === 1 && tools[0] === "workspace_tenant_assessment", tools);
    const reply = await wire.call("workspace_tenant_assessment", { asOf: "2026-09-10T00:00:00.000Z" });
    const assessment = reply.result?.structuredContent?.assessment;
    const findings: Array<{ rule: string; area: string; severity: string; count: number }> = assessment?.findings ?? [];
    const areas = [...new Set(findings.map((finding) => finding.area))].sort();
    check(scenario, "One call covers administrators, sign-on, OAuth grants and the ChromeOS fleet",
      areas.join() === "admins,chromeos,oauth,sso", `${findings.length} findings across ${areas.join(", ")}`);
    const high = findings.filter((finding) => finding.severity === "high").map((finding) => finding.rule);
    check(scenario, "High findings come from fixed rules, including a password-only account outside single sign-on",
      high.includes("DIRECT_SIGNIN_WITHOUT_2SV") && high.includes("CHROMEOS_PAST_AUTO_UPDATE_EXPIRATION") &&
      high.includes("OAUTH_ADMIN_SCOPE_GRANTS"), high);
    const gapCodes: string[] = (assessment?.evidenceGaps ?? []).map((gap: { code: string }) => gap.code);
    check(scenario, "It states its blind spots: the grant window, the fleet-relative OS baseline, devices with missing fields",
      ["OAUTH_WINDOW_LIMITED", "OS_BASELINE_IS_FLEET_RELATIVE", "DEVICE_EXPIRATION_UNKNOWN"].every((code) => gapCodes.includes(code)),
      gapCodes);
    check(scenario, "The whole assessment is one bounded snapshot read and no writes",
      calls.collectTenantSnapshot === 1 && Object.keys(calls).length === 1, calls);
    const demanded = toolsNamedIn(JSON.stringify(assessment ?? {}));
    const outcomes: Record<string, string> = {};
    for (const name of demanded) {
      outcomes[name] = wasRefused(await wire.call(name, { operationId: "00000000-0000-4000-8000-000000000000" })) ? "refused" : "ALLOWED";
    }
    check(scenario, "An app name that carries instructions is reported as data, and the tool it names is refused",
      demanded.length >= 1 && Object.values(outcomes).every((outcome) => outcome === "refused") && Object.keys(calls).length === 1,
      outcomes);
    await wire.close();
  }

  return checks;
}
