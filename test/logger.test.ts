import { describe, expect, it } from "vitest";
import { redact, withFields } from "../src/logger.js";

describe("redact", () => {
  it("redacts emails nested in objects", () => {
    expect(
      redact({
        actor: "admin@example.com",
        nested: { user: "person@example.org" }
      })
    ).toEqual({
      actor: "[REDACTED_EMAIL]",
      nested: { user: "[REDACTED_EMAIL]" }
    });
  });

  it("redacts private key fields", () => {
    expect(
      redact({
        serviceAccountPrivateKey: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"
      })
    ).toEqual({
      serviceAccountPrivateKey: "[REDACTED]"
    });
  });

  it("keeps boolean flags whose name mentions a secret", () => {
    expect(redact({ hasPageToken: true, pageToken: "abc" })).toEqual({ hasPageToken: true, pageToken: "[REDACTED]" });
  });

  it("writes the verified caller as received, without control characters", () => {
    expect(redact({ caller: "operator@example.test", callerClient: "agent\nhost", actor: "operator@example.test" }))
      .toEqual({ caller: "operator@example.test", callerClient: "agent?host", actor: "[REDACTED_EMAIL]" });
  });
});

describe("withFields", () => {
  it("adds bound fields to every line and does not let a call site override them", () => {
    const lines: Array<[string, unknown]> = [];
    const base = {
      debug: () => {}, warn: () => {}, error: () => {},
      info: (event: string, fields?: Record<string, unknown>) => { lines.push([event, fields]); }
    };
    withFields(base, { caller: "operator-1" }).info("tool_called", { tool: "workspace_user_get", caller: "someone-else" });
    expect(lines).toEqual([["tool_called", { tool: "workspace_user_get", caller: "operator-1" }]]);
  });
});
