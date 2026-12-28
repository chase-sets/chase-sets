import { describe, expect, it } from "vitest";
import { decideEvidenceAccess, type EvidenceAccessAction } from "./evidence-access-policy";
import { evidenceActor, staffEvidenceActor } from "./evidence-access-policy.test-support";
import type { SupportRequestState } from "./domain";

const state = {
  supportRequestId: "sup_case",
  buyerAccountId: "acc_buyer",
  sellerAccountId: "acc_seller",
} as unknown as SupportRequestState;

const account = ["support.view", "support.manage"];
const staffOnly: readonly EvidenceAccessAction[] = ["audit-read", "submit-operations", "cleanup-request"];

describe("evidence access for support staff", () => {
  it.each(staffOnly)("keeps %s to staff, whatever assignment the actor holds", (action) => {
    for (const granted of [false, true])
      for (const accountId of ["acc_buyer", "acc_unrelated"])
        expect(decideEvidenceAccess(action, evidenceActor("owner", account, granted, accountId), state)).toMatchObject({
          decision: "denied",
          status: 403,
          reason: "base-permission-required",
        });
    expect(decideEvidenceAccess(action, staffEvidenceActor(), state)).toMatchObject({ reason: "any-case-grant" });
    expect(decideEvidenceAccess(action, staffEvidenceActor(false), state)).toMatchObject({ status: 404 });
  });

  it.each(["download", "upload"] as const)("answers %s by participation when the actor is not staff", (action) => {
    const decide = (accountId: string) =>
      decideEvidenceAccess(action, evidenceActor("owner", account, true, accountId), state);
    expect(decide("acc_buyer")).toMatchObject({ decision: "allowed", reason: "participant" });
    expect(decide("acc_unrelated")).toMatchObject({ decision: "denied", status: 404 });
    expect(decideEvidenceAccess(action, staffEvidenceActor(), state)).toMatchObject({ reason: "any-case-grant" });
  });
});
