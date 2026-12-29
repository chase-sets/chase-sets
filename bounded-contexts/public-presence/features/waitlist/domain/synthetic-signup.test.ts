import { describe, expect, it } from "vitest";
import { isSyntheticWaitlistEmail } from "./synthetic-signup";

describe("synthetic waitlist signups", () => {
  // Written out on purpose: these are addresses release checks have already signed up with.
  it.each([
    "ops+smoke@chasesets.com",
    "ops+smoke-production-28072494452-1@chasesets.com",
    "ops+gh-28072494452-2@chasesets.com",
    "ops+gate-28072494452-1@chasesets.com",
    "ops+preview-pr-14337@chasesets.com",
    "ops+compose-smoke-run-28072494452-1@chasesets.test",
    "  OPS+Smoke-Production-1-1@ChaseSets.com ",
  ])("recognizes %s as ours", (email) => {
    expect(isSyntheticWaitlistEmail(email)).toBe(true);
  });

  it.each([
    "ops@chasesets.com",
    "todd@chasesets.com",
    "todd+smoke@chasesets.com",
    "devops+smoke@chasesets.com",
    "ops+smoke@example.com",
    "ops+smoke@chasesets.com.example.com",
    "ops+smoke@mail.chasesets.com",
    "ops+smoke@notchasesets.com",
    "opsXsmoke@chasesets.com",
    "",
  ])("leaves %s as a real signup", (email) => {
    expect(isSyntheticWaitlistEmail(email)).toBe(false);
  });
});
