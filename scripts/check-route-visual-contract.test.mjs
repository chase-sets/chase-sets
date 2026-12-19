import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";

describe("route visual contract", () => {
  it("accepts the maintained route and state matrix", () => {
    const script = path.resolve("scripts/check-route-visual-contract.mjs");
    expect(execFileSync(process.execPath, [script], { encoding: "utf8" })).toMatch(
      /7 routes, 4 viewports, 2 themes, 2 motion modes, 2 forced-color modes, 4 states/,
    );
  });
});
