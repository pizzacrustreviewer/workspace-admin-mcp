import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import type { McpServer } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";

export interface RpcReply {
  id: number;
  error?: { code: number; message: string };
  result?: {
    tools?: Array<{ name: string }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, any>;
    isError?: boolean;
  };
}

/**
 * A minimal MCP client over in-memory streams. Requests go through real JSON-RPC
 * framing and SDK dispatch, so what the demo observes is what a client would see.
 */
export async function connectInProcess(createServer: () => McpServer) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({ input: output });
  const pending = new Map<number, (reply: RpcReply) => void>();
  const handle = serveStdio(createServer, { transport: new StdioServerTransport(input, output) });
  lines.on("line", (line) => {
    const reply: RpcReply = JSON.parse(line);
    pending.get(reply.id)?.(reply);
    pending.delete(reply.id);
  });
  let id = 0;
  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<RpcReply>((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => reject(new Error(`No reply to ${method}`)), 3000);
      pending.set(requestId, (reply) => { clearTimeout(timer); resolve(reply); });
      input.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    });
  await request("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "reference-runner", version: "1.0.0" }
  });
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return {
    listTools: async () => (await request("tools/list")).result?.tools?.map((tool) => tool.name) ?? [],
    call: (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args }),
    close: async () => { await handle.close(); lines.close(); input.destroy(); output.destroy(); }
  };
}

/** True when the server refused the call, either as a protocol error or a tool error. */
export function wasRefused(reply: RpcReply): boolean {
  return reply.error !== undefined || reply.result?.isError === true;
}
