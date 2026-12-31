#!/usr/bin/env node
// The human half of the change flow. Run it yourself, in your own terminal:
//   npm run approve -- list
//   npm run approve -- <operationId> <diffHash>
// It is deliberately not an MCP tool, so a model cannot call it through this server.
import { userInfo } from "node:os";
import { hashProposal } from "./changes/changeController.js";
import { FileProposalStore } from "./changes/proposalStore.js";
import { changeDirectory } from "./config.js";

const store = new FileProposalStore(changeDirectory());
const [first, reviewedHash] = process.argv.slice(2);

if (!first || first === "list") {
  const open = store.list().filter((item) => item.status === "pending" && Date.now() < Date.parse(item.expiresAt));
  if (!open.length) console.log("No pending proposals.");
  for (const item of open) {
    console.log(`${item.operationId}\n  ${item.diff.action} ${item.diff.userKey} ${item.diff.action === "add" ? "to" : "from"} ${item.diff.groupKey}`);
    console.log(`  reason:  ${item.reason}\n  expires: ${item.expiresAt}\n  hash:    ${item.diffHash}`);
  }
} else {
  const proposal = store.get(first);
  const fail = (message: string) => { console.error(`Not approved: ${message}`); process.exit(1); };
  if (!proposal) fail("unknown operation");
  else if (proposal.status !== "pending") fail(`proposal is already ${proposal.status}`);
  else if (Date.now() >= Date.parse(proposal.expiresAt)) fail("proposal has expired");
  else if (!reviewedHash || reviewedHash !== hashProposal(proposal)) fail("hash does not match the stored diff");
  else {
    store.put({ ...proposal, status: "approved", approval: {
      approver: userInfo().username, approvedHash: reviewedHash, approvedAt: new Date().toISOString()
    } });
    console.log(`Approved: ${proposal.diff.action} ${proposal.diff.userKey} ${proposal.diff.action === "add" ? "to" : "from"} ${proposal.diff.groupKey}`);
  }
}
