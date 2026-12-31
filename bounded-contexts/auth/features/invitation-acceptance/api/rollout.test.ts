import { describe, expect, it } from "vitest";
import { invitationAttemptRollout } from "./rollout";

describe("invitation-acceptance-compatibility-floor", () => {
  it("activates attempts and accepts an invitation only as one", () => {
    expect(invitationAttemptRollout).toEqual({ active: true, requireAttempt: true });
  });
});
