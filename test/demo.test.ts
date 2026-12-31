import { describe, expect, it } from "vitest";
import { runScenarios } from "../src/demo/scenarios.js";

describe("reference demo", () => {
  it("holds every published expectation, including the planted prompt injection", async () => {
    const checks = await runScenarios();
    expect(checks.length).toBeGreaterThanOrEqual(15);
    expect(checks.filter((item) => !item.pass)).toEqual([]);
  });
});
