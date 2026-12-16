import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "@chase-sets/typescript-compiler-api";
import { describe, expect, it } from "vitest";
import * as observation from "../domain/seller-sign-in-observation";

// The module compiled after single-anchor edits, for controls.
function mutated(before: string, after: string): typeof observation {
  const source = readFileSync(new URL("../domain/seller-sign-in-observation.ts", import.meta.url), "utf8");
  if (source.split(before).length !== 2) throw new Error(`observation-mutant-anchor-moved: ${before}`);
  const exports = {};
  runInNewContext(
    ts.transpileModule(source.replace(before, after), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText,
    { exports },
  );
  return exports as typeof observation;
}

describe("seller sign-in observation", () => {
  const now = Date.parse("2026-12-15T12:00:00.000Z");
  it("refuses times before 2020 as well as from the future", () => {
    for (const at of ["0000-01-01T00:00:00.000Z", "2019-12-31T23:59:59.999Z", "2026-12-15T12:01:00.001Z"])
      expect(observation.parseSellerSignIn(`signed-in ${at}`, now), at).toBe("invalid");
    for (const at of ["2020-01-01T00:00:00.000Z", "2026-12-15T12:01:00.000Z"])
      expect(observation.parseSellerSignIn(`signed-in ${at}`, now)).toEqual({ state: "signed-in", observedAt: at });
    // Control: without the floor, year 0000 reaches SQL.
    const unfloored = mutated(" || at < earliestMs", "");
    expect(unfloored.parseSellerSignIn("signed-in 0000-01-01T00:00:00.000Z", now)).not.toBe("invalid");
  });
  it("releases only what an observation postdates by the clock allowance, never past its receipt", () => {
    const hold = Date.parse("2026-12-15T11:00:00.000Z");
    const observed = (ms: number) => ({ state: "signed-in" as const, observedAt: new Date(hold + ms).toISOString() });
    const releases = (rule: typeof observation, ms: number, received = "2026-12-15T12:00:00.000Z") =>
      Date.parse(rule.signInReleaseBefore(observed(ms), received)) > hold;
    expect(observation.signInClockAllowanceMs).toBe(5_000);
    // A read stamped 3 s after the hold by a clock running 3 s fast did not follow the hold.
    expect(releases(observation, 3_000)).toBe(false);
    expect(releases(observation, 6_000)).toBe(true);
    // An observation stamped after its own receipt counts only from the receipt.
    expect(releases(observation, 6_000, new Date(hold + 4_000).toISOString())).toBe(false);
    // Control: with no allowance, the skewed read releases the hold it ran before.
    const exact = mutated("signInClockAllowanceMs = 5_000", "signInClockAllowanceMs = 0");
    expect(releases(exact, 3_000)).toBe(true);
  });
});
