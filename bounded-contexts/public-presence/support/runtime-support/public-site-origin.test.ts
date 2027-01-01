import { describe, expect, it } from "vitest";
import { publicSiteOrigin } from "./public-site-origin";

const origin = (configured?: string) => publicSiteOrigin({ CHASE_SETS_PUBLIC_ORIGIN: configured });

// The waitlist email runner's Rust tests hold the same cases.
describe("the public site waitlist emails link to", () => {
  it.each([undefined, "", "  "])("is the site's own default when %j is set", (configured) => {
    expect(origin(configured)).toBe("https://chasesets.com");
  });

  it.each([
    ["https://staging.chasesets.com", "https://staging.chasesets.com"],
    [" https://staging.chasesets.com/ ", "https://staging.chasesets.com"],
    ["http://localhost:6174", "http://localhost:6174"],
  ])("takes the origin %j", (configured, expected) => {
    expect(origin(configured)).toBe(expected);
  });

  it.each([
    "staging.chasesets.com",
    "https://staging.chasesets.com/welcome",
    "https://staging.chasesets.com?x=1",
    "https://user@staging.chasesets.com",
    "ftp://staging.chasesets.com",
  ])("refuses %j", (configured) => {
    expect(() => origin(configured)).toThrow("CHASE_SETS_PUBLIC_ORIGIN must be an origin");
  });
});
