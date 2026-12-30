import { describe, expect, it } from "vitest";
import { projectCustomerRemedyStatus, type CustomerRemedyRole } from "./domain";
import {
  applyRemedyEffectFact,
  createRemedyExecution,
  type RemedyEffectFact,
  type RemedyEffectKind,
  type RemedyExecution,
} from "./remedy";
import { createRemedyApprovalWorkflow } from "./remedy-approval";

const terms = {
  factSchemaVersion: 1 as const,
  supportRequestId: "sup_1",
  remedyId: "rmd_1",
  coverageId: "cov_1",
  remedy: { kind: "full-refund" as const, amount: "125.00", currencyCode: "usd" },
  allocation: {
    sellerFundedAmount: "0.00",
    platformFundedAmount: "125.00",
    currencyCode: "usd",
    fundingKind: "platform-funded" as const,
  },
  returnDirective: "return-to-platform" as const,
  refundTrigger: "facility-intake" as const,
  reasonCode: "insufficient-evidence",
  idempotencyKey: "rmd_1:authorized",
  causationId: null,
  policyVersion: "platform-remedy-2026-07",
  occurredAt: "2026-07-14T12:00:00.000Z",
};

function fact(effect: RemedyEffectKind, outcome: RemedyEffectFact["outcome"] = "satisfied"): RemedyEffectFact {
  return {
    effect,
    outcome,
    sourceFactType: `test.${effect}`,
    sourceFactId: `${effect}:${outcome}`,
    idempotencyKey: `${effect}:${outcome}`,
    occurredAt: "2026-07-14T13:00:00.000Z",
    reasonCode: outcome === "satisfied" ? "confirmed" : "provider-exception",
    refundId: effect === "refund-completion" ? "rfd_1" : null,
    amount: effect === "refund-completion" ? "125.00" : null,
    currencyCode: effect === "refund-completion" ? "usd" : null,
    allocation: null,
  };
}

function after(facts: readonly RemedyEffectFact[], overrides: Partial<RemedyExecution> = {}): RemedyExecution {
  return { ...facts.reduce(applyRemedyEffectFact, createRemedyExecution(terms)), ...overrides };
}

function proposal(returnDirective: "return-to-platform" | "no-return" = "return-to-platform") {
  return createRemedyApprovalWorkflow({
    type: "ProposeSupportRemedy",
    terms: { ...terms, returnDirective },
    proposedByAccountId: "acc_operator",
    proposedByUserId: "usr_operator",
    permissionUsed: "support.remedies.propose",
    rationale: "The available evidence does not establish responsibility.",
    evidenceReferences: ["evidence:1"],
    reservationExpiresAt: "2026-07-15T12:00:00.000Z",
    requiredApprovalCount: 1,
    requiresElevatedApproval: false,
    returnOverrideUsed: false,
    returnExceptionReasonCode: null,
  });
}

const status = (remedy: RemedyExecution | null, role: CustomerRemedyRole, returnEnded = false) =>
  projectCustomerRemedyStatus({ remedy, remedy_approval: null }, role, returnEnded);

const reserved = fact("coverage-reservation");
const refundReleasedAt = "2026-07-14T14:00:00.000Z";
const completed = after(
  [
    reserved,
    fact("return-label-available"),
    fact("facility-intake"),
    fact("refund-completion"),
    fact("settlement-reconciliation"),
  ],
  { status: "completed", refundReleasedAt, refundId: "rfd_1", completedAt: "2026-07-14T15:00:00.000Z" },
);

describe("projectCustomerRemedyStatus", () => {
  it("has nothing to say before a remedy is proposed", () => {
    expect(status(null, "buyer")).toBeNull();
  });

  it("follows a proposal until its reservation is decided or expires", () => {
    const waiting = proposal();
    const expired: typeof waiting = { ...waiting, status: "expired", reservationStatus: "expired" };
    const state = (remedy_approval: typeof waiting) =>
      projectCustomerRemedyStatus({ remedy: null, remedy_approval }, "buyer");
    expect(state(waiting)).toMatchObject({ state: "awaiting-coverage-approval", outcome: "underReview" });
    expect(state(expired)).toMatchObject({ state: "expired-deadline", nextAction: "followSupport" });
  });

  it.each([
    ["resolution-in-progress", "waitForLabel", after([])],
    ["return-label-ready", "ship", after([reserved, fact("return-label-available")])],
    ["refund-submitted", "none", after([reserved], { refundReleasedAt })],
    ["refund-confirmed", "none", after([reserved, fact("refund-completion")], { refundReleasedAt })],
    ["carrier-exception", "followSupport", after([reserved, fact("return-label-available", "failed-retryable")])],
    ["refund-failure", "refundFailure", after([reserved, fact("refund-completion", "failed-terminal")])],
    ["completed", null, completed],
  ] as const)("tells the buyer an approved remedy is %s", (state, nextAction, remedy) => {
    expect(status(remedy, "buyer")).toMatchObject({ state, nextAction, terminal: state === "completed" });
  });

  it("tells the seller a confirmed refund still has to be settled", () => {
    const remedy = after([reserved, fact("refund-completion")], { refundReleasedAt });
    expect(status(remedy, "seller")?.state).toBe("settlement-reconciliation-pending");
  });

  it("covers the whole refund without blaming the seller", () => {
    const paidByUs = { sellerAmount: "0.00", platformAmount: "125.00", noFaultFinding: true, coverage: null };
    expect(status(after([]), "seller")).toMatchObject({ outcome: "covered", ...paidByUs });
    expect(status(completed, "seller")).toMatchObject({ outcome: "completedCovered", nextAction: null, ...paidByUs });
    expect(status(after([]), "buyer")).toMatchObject({
      outcome: "fullRefund",
      coverage: "full",
      noFaultFinding: false,
    });
  });

  it("splits the cost in the remedy's currency", () => {
    const allocation = {
      sellerFundedAmount: "25.50",
      platformFundedAmount: "99.50",
      currencyCode: "usd",
      fundingKind: "split" as const,
    };
    const split = createRemedyExecution({ ...terms, allocation });
    expect(status(split, "seller")).toMatchObject({
      sellerAmount: "25.50",
      platformAmount: "99.50",
      allocationCurrencyCode: "usd",
    });
    expect(status(split, "buyer")?.coverage).toBe("partial");
  });

  it.each(["buyer", "seller"] as const)("leaves the %s nothing to do for a return that ended", (role) => {
    expect(status(after([reserved]), role, true)).toMatchObject({ state: "return-ended", nextAction: null });
  });

  it.each(["return-to-platform", "no-return"] as const)(
    "still follows a refund proposed after the return ended: %s",
    (returnDirective) => {
      const request = { remedy: null, remedy_approval: proposal(returnDirective) };
      expect(projectCustomerRemedyStatus(request, "buyer", true)).toMatchObject({
        state: "awaiting-coverage-approval",
        returnDirective,
      });
    },
  );
});
