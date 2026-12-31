import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ChangeController, hashProposal } from "../src/changes/changeController.js";
import { FileProposalStore, MemoryProposalStore } from "../src/changes/proposalStore.js";
import { createMcpServer } from "../src/mcpServer.js";
import { resolveToolPolicy, TOOL_SCOPES, toGoogleScopes } from "../src/security/toolPolicy.js";
import { SyntheticWorkspaceAdminClient } from "../src/workspace/syntheticWorkspaceAdminClient.js";

const add = { groupKey: "security@example.test", userKey: "analyst@example.test", action: "add" as const };

function setup(options: { ttlMs?: number; maxPending?: number } = {}) {
  let clock = Date.parse("2026-09-01T00:00:00.000Z");
  const provider = new SyntheticWorkspaceAdminClient();
  const addSpy = vi.spyOn(provider, "addGroupMember");
  const removeSpy = vi.spyOn(provider, "removeGroupMember");
  const store = new MemoryProposalStore();
  const controller = new ChangeController(provider, store, {
    principal: "operator-1", tenant: "example.test", now: () => clock, ...options
  });
  const writes = () => addSpy.mock.calls.length + removeSpy.mock.calls.length;
  return { provider, store, controller, writes, advance: (ms: number) => { clock += ms; } };
}

async function proposed(controller: ChangeController, diff = add) {
  const result = await controller.propose(diff, "test");
  if (result.decision !== "proposed") throw new Error("expected a proposal");
  return result.proposal;
}

describe("ChangeController", () => {
  it("refuses to execute without approval and performs no write", async () => {
    const { controller, writes } = setup();
    const proposal = await proposed(controller);
    expect(await controller.execute(proposal.operationId)).toMatchObject({ decision: "denied", reason: "APPROVAL_REQUIRED" });
    expect(await controller.execute("11111111-1111-4111-8111-111111111111")).toMatchObject({ reason: "UNKNOWN_OPERATION" });
    expect(writes()).toBe(0);
  });

  it("executes exactly once after approval of the exact hash and verifies by read-back", async () => {
    const { controller, provider, writes } = setup();
    const proposal = await proposed(controller);
    expect(controller.approve(proposal.operationId, "f".repeat(64), "reviewer")).toMatchObject({ reason: "APPROVAL_HASH_MISMATCH" });
    expect(controller.approve(proposal.operationId, proposal.diffHash, "reviewer").decision).toBe("approved");
    expect(await controller.execute(proposal.operationId)).toMatchObject({ decision: "executed", verified: true });
    expect(await provider.hasGroupMember(add.groupKey, add.userKey)).toBe(true);
    expect(await controller.execute(proposal.operationId)).toMatchObject({ reason: "ALREADY_EXECUTED" });
    expect(controller.approve(proposal.operationId, proposal.diffHash, "reviewer")).toMatchObject({ reason: "ALREADY_EXECUTED" });
    expect(writes()).toBe(1);
  });

  it("rejects an approved proposal once it has expired", async () => {
    const { controller, advance, writes } = setup({ ttlMs: 1000 });
    const proposal = await proposed(controller);
    controller.approve(proposal.operationId, proposal.diffHash, "reviewer");
    advance(1000);
    expect(await controller.execute(proposal.operationId)).toMatchObject({ reason: "PROPOSAL_EXPIRED" });
    expect(controller.approve(proposal.operationId, proposal.diffHash, "reviewer")).toMatchObject({ reason: "PROPOSAL_EXPIRED" });
    expect(writes()).toBe(0);
  });

  it.each([
    ["target user", (p: any) => { p.diff.userKey = "breakglass@example.test"; }],
    ["target group", (p: any) => { p.diff.groupKey = "operations@example.test"; }],
    ["direction", (p: any) => { p.diff.action = "remove"; }],
    ["expiry", (p: any) => { p.expiresAt = "2099-01-01T00:00:00.000Z"; }]
  ])("rejects a stored proposal whose %s was altered after approval", async (_label, tamper) => {
    const { controller, store, writes } = setup();
    const proposal = await proposed(controller);
    controller.approve(proposal.operationId, proposal.diffHash, "reviewer");
    const record = store.get(proposal.operationId)!;
    tamper(record);
    store.put(record);
    expect(await controller.execute(proposal.operationId)).toMatchObject({ reason: "APPROVAL_HASH_MISMATCH" });
    expect(writes()).toBe(0);
  });

  it("rejects a proposal created for a different principal or tenant", async () => {
    const { controller, store, writes } = setup();
    const proposal = await proposed(controller);
    const foreign = { ...proposal, principal: "someone-else" };
    foreign.diffHash = hashProposal(foreign);
    store.put({ ...foreign, status: "approved", approval: { approver: "reviewer", approvedHash: foreign.diffHash, approvedAt: "x" } });
    expect(await controller.execute(proposal.operationId)).toMatchObject({ reason: "PRINCIPAL_MISMATCH" });
    expect(writes()).toBe(0);
  });

  it("rechecks the precondition at execution and refuses no-op proposals", async () => {
    const { controller, provider, writes } = setup();
    expect(await controller.propose({ ...add, groupKey: "operations@example.test" }, "already a member"))
      .toEqual({ decision: "denied", reason: "NO_CHANGE_NEEDED" });
    const proposal = await proposed(controller);
    controller.approve(proposal.operationId, proposal.diffHash, "reviewer");
    await provider.addGroupMember(add.groupKey, add.userKey); // someone else made the change meanwhile
    expect(await controller.execute(proposal.operationId)).toMatchObject({ reason: "PRECONDITION_CHANGED" });
    expect(writes()).toBe(1); // only the out-of-band change above
  });

  it("caps the number of live proposals", async () => {
    const { controller } = setup({ maxPending: 1 });
    await proposed(controller);
    expect(await controller.propose({ ...add, userKey: "helpdesk-lead@example.test" }, "second"))
      .toEqual({ decision: "denied", reason: "TOO_MANY_PENDING" });
  });

  it("persists proposals to disk and ignores malformed operation IDs", async () => {
    const directory = mkdtempSync(join(tmpdir(), "wam-test-"));
    try {
      const store = new FileProposalStore(directory);
      const controller = new ChangeController(new SyntheticWorkspaceAdminClient(), store, { principal: "p", tenant: "t" });
      const proposal = await proposed(controller);
      expect(new FileProposalStore(directory).get(proposal.operationId)).toMatchObject({ diffHash: proposal.diffHash });
      expect(store.get("../../etc/passwd")).toBeUndefined();
      expect(store.list()).toHaveLength(1);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

describe("change tool exposure", () => {
  const names = (server: unknown) => Object.keys((server as { _registeredTools: object })._registeredTools);
  const logger = { debug() {}, info() {}, warn() {}, error() {} };

  it("never registers change tools without a controller, whatever the profile", () => {
    const server = createMcpServer(new SyntheticWorkspaceAdminClient(), logger, resolveToolPolicy({ profile: "change" }));
    expect(names(server)).toEqual([]);
  });

  it("keeps change tools out of every read profile, including full-readonly", () => {
    const client = new SyntheticWorkspaceAdminClient();
    const changes = new ChangeController(client, new MemoryProposalStore(), { principal: "p", tenant: "t" });
    for (const profile of ["risk", "inventory", "audit", "full-readonly"] as const) {
      const registered = names(createMcpServer(client, logger, resolveToolPolicy({ profile }), changes));
      expect(registered.filter((name) => name.includes("change"))).toEqual([]);
    }
    expect(names(createMcpServer(client, logger, resolveToolPolicy({ profile: "change" }), changes))).toEqual([
      "workspace_group_membership_change_propose", "workspace_group_membership_change_execute"
    ]);
  });

  it("cannot derive a Google credential scope for a change scope", () => {
    expect(() => toGoogleScopes([TOOL_SCOPES.workspaceGroupMembersWrite])).toThrow("SYNTHETIC_ONLY_SCOPE");
    expect(() => toGoogleScopes([TOOL_SCOPES.workspaceGroupMembersPropose])).toThrow("SYNTHETIC_ONLY_SCOPE");
  });
});
