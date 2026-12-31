import { describe, expect, it } from "vitest";
import * as z from "zod/v4";
import { diagnoseFailure } from "../src/toolRuntime.js";

describe("failure diagnosis", () => {
  it("reports the error class and a provider status, never the message", () => {
    const error = Object.assign(new Error("quota exceeded for admin@example.test"), { name: "GaxiosError", status: 429 });
    const diagnosis = diagnoseFailure(error);
    expect(diagnosis).toEqual({ errorType: "GaxiosError", providerStatus: 429 });
    expect(JSON.stringify(diagnosis)).not.toContain("example.test");
  });

  it("reads a status from the response or a numeric code and ignores other codes", () => {
    expect(diagnoseFailure(Object.assign(new Error("x"), { response: { status: 403 } }))).toMatchObject({ providerStatus: 403 });
    expect(diagnoseFailure(Object.assign(new Error("x"), { code: 503 }))).toMatchObject({ providerStatus: 503 });
    expect(diagnoseFailure(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toEqual({ errorType: "Error" });
  });

  it("names the failing fields of a schema error without their values", () => {
    const result = z.object({ user: z.object({ isAdmin: z.boolean() }) }).safeParse({ user: { isAdmin: "secret-value" } });
    const diagnosis = diagnoseFailure(result.error);
    expect(diagnosis.invalidPaths).toEqual(["user.isAdmin"]);
    expect(JSON.stringify(diagnosis)).not.toContain("secret-value");
  });

  it("does not trust an error name supplied by a provider and handles non-errors", () => {
    expect(diagnoseFailure(Object.assign(new Error("x"), { name: "admin@example.test\nforged" }))).toEqual({ errorType: "Error" });
    expect(diagnoseFailure("text")).toEqual({ errorType: "non-error:string" });
  });
});
