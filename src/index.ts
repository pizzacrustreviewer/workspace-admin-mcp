#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ChangeController } from "./changes/changeController.js";
import { FileProposalStore } from "./changes/proposalStore.js";
import { assertSyntheticStdio, changeDirectory, loadLogLevel, loadPolicyConfig, SYNTHETIC_PRINCIPAL, SYNTHETIC_TENANT } from "./config.js";
import { createLogger } from "./logger.js";
import { createMcpServer } from "./mcpServer.js";
import { resolveToolPolicy } from "./security/toolPolicy.js";
import { SyntheticWorkspaceAdminClient } from "./workspace/syntheticWorkspaceAdminClient.js";

function main() {
  assertSyntheticStdio();
  const logger = createLogger(loadLogLevel());
  const policy = resolveToolPolicy(loadPolicyConfig());
  const client = new SyntheticWorkspaceAdminClient();
  // Change tools are offered only under the explicit change profile, against synthetic data.
  const changes = policy.profile === "change"
    ? new ChangeController(client, new FileProposalStore(changeDirectory()), {
        principal: SYNTHETIC_PRINCIPAL, tenant: SYNTHETIC_TENANT
      })
    : undefined;
  logger.info("server_starting", {
    name: "google-workspace-admin",
    dataSource: "synthetic",
    securityProfile: policy.profile,
    exposedTools: policy.allowedTools,
    grantedScopes: policy.grantedScopes
  });

  serveStdio(() => createMcpServer(client, logger, policy, changes), {
    onerror: () => logger.error("transport_error", { code: "STDIO_TRANSPORT_ERROR" })
  });
}

try {
  main();
} catch {
  process.stderr.write(JSON.stringify({ level: "error", event: "startup_failed", code: "CHECK_SYNTHETIC_STDIO_CONFIG" }) + "\n");
  process.exit(1);
}
