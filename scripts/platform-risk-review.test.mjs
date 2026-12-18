import { access, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("standalone advisory retirement", () => {
  it.each(["platform-pr-scope.yml", "platform-risk-review.yml"])("does not trigger %s", async (file) => {
    await expect(access(new URL(`../.github/workflows/${file}`, import.meta.url))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("does not propagate advisory evaluation into the existing required rollup or live ruleset posture", async () => {
    const [platformPr, rulesetPolicy] = await Promise.all([
      readFile(new URL("../.github/workflows/platform-pr.yml", import.meta.url), "utf8"),
      readFile(new URL("./release-health-merge-queue-policy.json", import.meta.url), "utf8").then(JSON.parse),
    ]);
    expect(platformPr).not.toContain("Risk Review");
    expect(rulesetPolicy.requiredStatusChecks).toEqual(["PR Required"]);
  });
});
