#!/usr/bin/env node
// npm run demo: no Google credentials, no model, no network. Deterministic.
import { runScenarios } from "./scenarios.js";

const checks = await runScenarios();
let scenario = "";
for (const item of checks) {
  if (item.scenario !== scenario) { scenario = item.scenario; console.log(`\n${scenario}`); }
  console.log(`  ${item.pass ? "PASS" : "FAIL"}  ${item.expectation}`);
  console.log(`        observed: ${item.observed}`);
}
const failed = checks.filter((item) => !item.pass).length;
console.log(`\n${checks.length - failed} of ${checks.length} expectations held.`);
process.exitCode = failed ? 1 : 0;
