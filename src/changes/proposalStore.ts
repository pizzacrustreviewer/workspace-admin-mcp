import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Proposal } from "./changeController.js";

export interface ProposalStore {
  get(operationId: string): Proposal | undefined;
  put(proposal: Proposal): void;
  list(): Proposal[];
}

export class MemoryProposalStore implements ProposalStore {
  private readonly items = new Map<string, Proposal>();
  get(operationId: string) { const item = this.items.get(operationId); return item && structuredClone(item); }
  put(proposal: Proposal) { this.items.set(proposal.operationId, structuredClone(proposal)); }
  list() { return [...this.items.values()].map((item) => structuredClone(item)); }
}

const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * One JSON record per operation, so the approval command can run in a separate
 * process from the MCP server. This is a local reference store. It is not a
 * security boundary: anything that can write this directory can forge an approval.
 */
export class FileProposalStore implements ProposalStore {
  constructor(private readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  get(operationId: string) {
    if (!OPERATION_ID.test(operationId)) return undefined;
    try { return JSON.parse(readFileSync(this.path(operationId), "utf8")) as Proposal; }
    catch { return undefined; }
  }
  put(proposal: Proposal) {
    if (!OPERATION_ID.test(proposal.operationId)) throw new Error("Invalid operation ID");
    const target = this.path(proposal.operationId);
    writeFileSync(`${target}.tmp`, JSON.stringify(proposal, null, 2), { mode: 0o600 });
    renameSync(`${target}.tmp`, target);
  }
  list() {
    return readdirSync(this.directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => this.get(name.slice(0, -5)))
      .filter((item): item is Proposal => item !== undefined);
  }
  private path(operationId: string) { return join(this.directory, `${operationId}.json`); }
}
