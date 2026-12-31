#!/usr/bin/env node
// The human half of the change flow. Run it yourself, in your own terminal:
//   npm run approve -- list
//   npm run approve -- <operationId> <diffHash>
// It is deliberately not an MCP tool, so a model cannot call it through this server.
import { userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import { runApprovalCli } from "./changes/approvalCli.js";
import { FileProposalStore } from "./changes/proposalStore.js";
import { changeDirectory } from "./config.js";

const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
process.exitCode = await runApprovalCli(process.argv.slice(2), new FileProposalStore(changeDirectory()), {
  interactive,
  ask: async (question) => {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { return await prompt.question(question); } finally { prompt.close(); }
  },
  out: (line) => console.log(line),
  err: (line) => console.error(line)
}, userInfo().username);
