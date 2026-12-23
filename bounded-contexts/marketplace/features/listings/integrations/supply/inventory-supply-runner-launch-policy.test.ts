import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
  listingEvidencePolicyHash,
} from "../../../listing-evidence-policy/domain/policy";

// The native supply runner is compiled with the policy that applies where no
// stored one does. A change to either copy without the other would publish a
// listing on different evidence.
describe("the native supply runner's launch policy", () => {
  const source = readFileSync(new URL("./inventory-supply-runner/src/launch.rs", import.meta.url), "utf8");

  it("is the incumbent's launch policy", () => {
    const policy = /pub const POLICY: &str = r#"([\s\S]*?)"#;/.exec(source)?.[1];
    expect(JSON.parse(policy ?? "null")).toEqual(LISTING_EVIDENCE_LAUNCH_POLICY_VALUE);
  });

  it("has the incumbent's hash", () => {
    const hash = /pub const HASH: &str = "([^"]+)";/.exec(source)?.[1];
    expect(hash).toBe(listingEvidencePolicyHash(LISTING_EVIDENCE_LAUNCH_POLICY_VALUE));
  });
});
