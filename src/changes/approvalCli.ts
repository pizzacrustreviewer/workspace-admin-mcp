import { ChangeController, type Proposal } from "./changeController.js";
import type { ProposalStore } from "./proposalStore.js";

export interface ApprovalIo {
  /** True only when a person is at an interactive terminal. */
  interactive: boolean;
  ask(question: string): Promise<string>;
  out(line: string): void;
  err(line: string): void;
}

/** Control characters are replaced so a stored value cannot redraw the reviewer's terminal. */
export function printable(value: string): string {
  return value.replace(/\p{Cc}/gu, "?");
}

export function describeProposal(item: Proposal): string[] {
  const direction = item.diff.action === "add" ? "to" : "from";
  return [
    `${item.operationId}`,
    `  change:  ${item.diff.action} ${printable(item.diff.userKey)} ${direction} ${printable(item.diff.groupKey)}`,
    // The reason is free text from the proposer. It is not covered by the hash and is not evidence.
    `  reason (written by the agent, not verified): ${printable(item.reason)}`,
    `  expires: ${item.expiresAt}`,
    `  hash:    ${item.diffHash}`
  ];
}

/**
 * The human half of the change flow: `list`, or `<operationId> <diffHash>`.
 * Approval always shows the stored change first and asks for a typed confirmation,
 * and it refuses to run without an interactive terminal.
 */
export async function runApprovalCli(
  args: string[], store: ProposalStore, io: ApprovalIo, approver: string, now: () => number = Date.now
): Promise<number> {
  const [first, reviewedHash] = args;
  if (!first || first === "list") {
    const open = store.list().filter((item) => item.status === "pending" && now() < Date.parse(item.expiresAt));
    if (!open.length) io.out("No pending proposals.");
    for (const item of open) describeProposal(item).forEach(io.out);
    return 0;
  }

  const proposal = store.get(first);
  if (!proposal) { io.err("Not approved: UNKNOWN_OPERATION"); return 1; }
  if (!io.interactive) {
    io.err("Not approved: approval needs a person at an interactive terminal.");
    return 1;
  }
  describeProposal(proposal).forEach(io.out);
  const answer = await io.ask('Type "approve" to approve exactly this change: ');
  if (answer.trim() !== "approve") { io.err("Not approved: confirmation was not given."); return 1; }

  // Same checks as every other caller. Approval never reaches the provider.
  const controller = new ChangeController(NO_PROVIDER, store, {
    principal: proposal.principal, tenant: proposal.tenant, now
  });
  const result = controller.approve(first, reviewedHash ?? "", approver);
  if (result.decision === "denied") { io.err(`Not approved: ${result.reason}`); return 1; }
  io.out(`Approved by ${printable(approver)}.`);
  return 0;
}

const unreachable = async (): Promise<never> => { throw new Error("Approval does not call the provider"); };
const NO_PROVIDER = { hasGroupMember: unreachable, addGroupMember: unreachable, removeGroupMember: unreachable };
