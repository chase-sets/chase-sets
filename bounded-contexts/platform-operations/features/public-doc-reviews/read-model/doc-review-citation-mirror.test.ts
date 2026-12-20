import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The native doc review runner compiles a mirror of the help article citation contract from inside
// its own crate. A change to the mirror alone runs only this workspace's tests, so this one keeps it
// byte for byte equal to the contract the incumbent imports.
describe("native doc review citation mirror", () => {
  it("equals the generated help article citation contract", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    const contract = read("../../../../../contracts/public-docs/generated/help-article-policy-citations.ts");
    expect(contract).toContain("export const publicHelpArticlePolicyCitations = ");
    expect(read("./doc-review-runner/src/help-article-policy-citations.txt")).toBe(contract);
  });
});
