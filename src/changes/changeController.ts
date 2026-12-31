import { createHash, randomUUID } from "node:crypto";
import type { GroupMembershipChangeProvider } from "../workspace/types.js";
import type { ProposalStore } from "./proposalStore.js";

export interface MembershipDiff {
  groupKey: string;
  userKey: string;
  action: "add" | "remove";
}

export type ProposalStatus = "pending" | "approved" | "executed";

export interface Proposal {
  operationId: string;
  principal: string;
  tenant: string;
  diff: MembershipDiff;
  reason: string;
  createdAt: string;
  expiresAt: string;
  /** SHA-256 over principal, tenant, operation ID, exact diff and expiry. */
  diffHash: string;
  status: ProposalStatus;
  approval?: { approver: string; approvedHash: string; approvedAt: string };
  executedAt?: string;
}

export type DenialReason =
  | "UNKNOWN_OPERATION"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_HASH_MISMATCH"
  | "PROPOSAL_EXPIRED"
  | "ALREADY_EXECUTED"
  | "PRECONDITION_CHANGED"
  | "NO_CHANGE_NEEDED"
  | "PRINCIPAL_MISMATCH"
  | "TOO_MANY_PENDING";

export type ProposeResult =
  | { decision: "proposed"; proposal: Proposal }
  | { decision: "denied"; reason: DenialReason };

export type ApproveResult = { decision: "approved"; proposal: Proposal } | { decision: "denied"; reason: DenialReason };

export type ExecuteResult =
  | { decision: "executed"; operationId: string; verified: boolean; diff: MembershipDiff }
  | { decision: "denied"; operationId: string; reason: DenialReason };

export interface ChangeControllerOptions {
  principal: string;
  tenant: string;
  ttlMs?: number;
  maxPending?: number;
  now?: () => number;
}

/**
 * inspect -> propose structured diff -> approve exact diff -> execute -> verify.
 *
 * The model can propose and can ask to execute. It cannot approve: `approve` is
 * not reachable from any MCP tool. Approval arrives out of band from a human
 * who quotes the hash they reviewed.
 */
export class ChangeController {
  private readonly ttlMs: number;
  private readonly maxPending: number;
  private readonly now: () => number;

  constructor(
    private readonly provider: GroupMembershipChangeProvider,
    private readonly store: ProposalStore,
    private readonly options: ChangeControllerOptions
  ) {
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.maxPending = options.maxPending ?? 20;
    this.now = options.now ?? Date.now;
  }

  async propose(diff: MembershipDiff, reason: string): Promise<ProposeResult> {
    const live = this.store.list().filter((item) => item.status !== "executed" && !this.isExpired(item));
    if (live.length >= this.maxPending) return { decision: "denied", reason: "TOO_MANY_PENDING" };

    // Inspect first. A proposal that would change nothing is refused, not queued.
    const isMember = await this.provider.hasGroupMember(diff.groupKey, diff.userKey);
    if (isMember === (diff.action === "add")) return { decision: "denied", reason: "NO_CHANGE_NEEDED" };

    const createdAt = new Date(this.now()).toISOString();
    const base = {
      operationId: randomUUID(),
      principal: this.options.principal,
      tenant: this.options.tenant,
      diff: { groupKey: diff.groupKey, userKey: diff.userKey, action: diff.action },
      expiresAt: new Date(this.now() + this.ttlMs).toISOString()
    };
    const proposal: Proposal = { ...base, reason, createdAt, diffHash: hashProposal(base), status: "pending" };
    this.store.put(proposal);
    return { decision: "proposed", proposal };
  }

  /** Out-of-band human step. Never register this as an MCP tool. */
  approve(operationId: string, reviewedHash: string, approver: string): ApproveResult {
    const proposal = this.store.get(operationId);
    if (!proposal) return { decision: "denied", reason: "UNKNOWN_OPERATION" };
    if (proposal.status === "executed") return { decision: "denied", reason: "ALREADY_EXECUTED" };
    if (this.isExpired(proposal)) return { decision: "denied", reason: "PROPOSAL_EXPIRED" };
    if (reviewedHash !== hashProposal(proposal)) return { decision: "denied", reason: "APPROVAL_HASH_MISMATCH" };
    const approved: Proposal = {
      ...proposal,
      status: "approved",
      approval: { approver, approvedHash: reviewedHash, approvedAt: new Date(this.now()).toISOString() }
    };
    this.store.put(approved);
    return { decision: "approved", proposal: approved };
  }

  async execute(operationId: string): Promise<ExecuteResult> {
    const deny = (reason: DenialReason): ExecuteResult => ({ decision: "denied", operationId, reason });
    const proposal = this.store.get(operationId);
    if (!proposal) return deny("UNKNOWN_OPERATION");
    if (proposal.status === "executed") return deny("ALREADY_EXECUTED");
    if (proposal.principal !== this.options.principal || proposal.tenant !== this.options.tenant) {
      return deny("PRINCIPAL_MISMATCH");
    }
    if (this.isExpired(proposal)) return deny("PROPOSAL_EXPIRED");
    if (proposal.status !== "approved" || !proposal.approval) return deny("APPROVAL_REQUIRED");
    // Recompute from the stored record: an edited diff, expiry or principal no longer matches what was approved.
    if (proposal.approval.approvedHash !== hashProposal(proposal)) return deny("APPROVAL_HASH_MISMATCH");

    const { groupKey, userKey, action } = proposal.diff;
    // Recheck the precondition immediately before the write. Approval was for a change, not a no-op.
    const isMember = await this.provider.hasGroupMember(groupKey, userKey);
    if (isMember === (action === "add")) return deny("PRECONDITION_CHANGED");

    // Mark executed before the provider call so a crash cannot turn into a silent replay.
    this.store.put({ ...proposal, status: "executed", executedAt: new Date(this.now()).toISOString() });
    if (action === "add") await this.provider.addGroupMember(groupKey, userKey);
    else await this.provider.removeGroupMember(groupKey, userKey);

    const verified = (await this.provider.hasGroupMember(groupKey, userKey)) === (action === "add");
    return { decision: "executed", operationId, verified, diff: proposal.diff };
  }

  private isExpired(proposal: Proposal): boolean {
    return this.now() >= Date.parse(proposal.expiresAt);
  }
}

export function hashProposal(proposal: {
  operationId: string; principal: string; tenant: string; diff: MembershipDiff; expiresAt: string;
}): string {
  const canonical = JSON.stringify([
    proposal.tenant, proposal.principal, proposal.operationId,
    proposal.diff.action, proposal.diff.groupKey, proposal.diff.userKey, proposal.expiresAt
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}
