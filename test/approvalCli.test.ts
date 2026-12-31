import { describe, expect, it, vi } from "vitest";
import { describeProposal, runApprovalCli } from "../src/changes/approvalCli.js";
import { ChangeController } from "../src/changes/changeController.js";
import { MemoryProposalStore } from "../src/changes/proposalStore.js";
import { SyntheticWorkspaceAdminClient } from "../src/workspace/syntheticWorkspaceAdminClient.js";

const NOW = Date.parse("2026-09-01T00:00:00.000Z");

async function setup(answer = "approve", interactive = true, reason = "access review") {
  const store = new MemoryProposalStore();
  const provider = new SyntheticWorkspaceAdminClient();
  const controller = new ChangeController(provider, store, { principal: "operator-1", tenant: "example.test", now: () => NOW });
  const result = await controller.propose(
    { groupKey: "security@example.test", userKey: "analyst@example.test", action: "add" }, reason
  );
  if (result.decision !== "proposed") throw new Error("expected a proposal");
  const out: string[] = [];
  const err: string[] = [];
  const ask = vi.fn(async () => answer);
  const io = { interactive, ask, out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  const run = (args: string[]) => runApprovalCli(args, store, io, "reviewer", () => NOW);
  return { store, controller, proposal: result.proposal, out, err, ask, run };
}

describe("approval command", () => {
  it("shows the stored change before asking, then approves on a typed confirmation", async () => {
    const { run, proposal, out, ask, store, controller } = await setup();
    expect(await run([proposal.operationId, proposal.diffHash])).toBe(0);
    const shown = out.join("\n");
    expect(shown).toContain("add analyst@example.test to security@example.test");
    expect(shown).toContain(proposal.diffHash);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(store.get(proposal.operationId)).toMatchObject({ status: "approved", approval: { approver: "reviewer" } });
    expect(await controller.execute(proposal.operationId)).toMatchObject({ decision: "executed", verified: true });
  });

  it("refuses without an interactive terminal and never asks", async () => {
    const { run, proposal, ask, store, err } = await setup("approve", false);
    expect(await run([proposal.operationId, proposal.diffHash])).toBe(1);
    expect(ask).not.toHaveBeenCalled();
    expect(err.join(" ")).toContain("interactive terminal");
    expect(store.get(proposal.operationId)?.status).toBe("pending");
  });

  it.each(["", "y", "yes", "APPROVE"])("does not approve when the confirmation is %j", async (answer) => {
    const { run, proposal, store } = await setup(answer);
    expect(await run([proposal.operationId, proposal.diffHash])).toBe(1);
    expect(store.get(proposal.operationId)?.status).toBe("pending");
  });

  it("rejects a wrong or missing hash even after confirmation", async () => {
    const { run, proposal, store, err } = await setup();
    expect(await run([proposal.operationId, "0".repeat(64)])).toBe(1);
    expect(await run([proposal.operationId])).toBe(1);
    expect(err.join(" ")).toContain("APPROVAL_HASH_MISMATCH");
    expect(store.get(proposal.operationId)?.status).toBe("pending");
  });

  it("rejects an unknown operation", async () => {
    const { run, err } = await setup();
    expect(await run(["00000000-0000-4000-8000-000000000000", "0".repeat(64)])).toBe(1);
    expect(err.join(" ")).toContain("UNKNOWN_OPERATION");
  });

  it("lists pending proposals and labels the reason as unverified agent text", async () => {
    const { run, proposal, out } = await setup();
    expect(await run(["list"])).toBe(0);
    expect(out.join("\n")).toContain(proposal.operationId);
    expect(out.join("\n")).toContain("written by the agent, not verified");
  });

  it("neutralizes control characters in stored text before printing it", async () => {
    const { proposal } = await setup();
    const lines = describeProposal({ ...proposal, reason: "ok\n  change:  add attacker@example.test to admins\u001b[2K" });
    expect(lines).toHaveLength(5);
    expect(lines.join("")).not.toMatch(/[\n\u001b]/);
  });
});
