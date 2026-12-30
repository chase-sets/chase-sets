import { describe, expect, it } from "vitest";
import type { AccountId, CoverageId, RemedyId, SupportRequestId, UserId } from "@chase-sets/primitives/typed-ids";
import { COMMAND_KEY_MAX_LENGTH, readCommandKey } from "@chase-sets/primitives/command-key";
import { normalizeSupportRequestRemedyAuthorizedV1 } from "@chase-sets/event-core/platform-coverage-facts";
import { PLATFORM_REMEDY_LAUNCH_POLICY_VALUE, type PlatformRemedyPolicyValue } from "./platform-remedy-policy";
import {
  applyRemedyApproval,
  applyRemedyReservationFact,
  createRemedyApproval,
  createRemedyApprovalWorkflow,
  type RemedyApprovalWorkflow,
} from "./remedy-approval";
import type { RemedyEffect, RemedyExecution } from "./remedy";
import { remedyEffectKinds } from "./remedy";
import {
  describeSupportRemedyOffer,
  REMEDY_EFFECT_ACTION_KEY_MAX_LENGTH,
  type SupportRemedyOfferRequest,
} from "./remedy-offer";

const now = "2026-07-14T02:00:00.000Z";
const version = "platform-operations.platform-remedies:compiled-v1";

/** The one person who works in an account, unless a test names another. */
const person = (accountId: string) => accountId.replace("acc_", "usr_") as UserId;

function proposal(amount = "600.00") {
  return createRemedyApprovalWorkflow({
    type: "ProposeSupportRemedy",
    terms: normalizeSupportRequestRemedyAuthorizedV1({
      factSchemaVersion: 1,
      supportRequestId: "sup_case" as SupportRequestId,
      remedyId: "rmd_remedy" as RemedyId,
      coverageId: "cov_coverage" as CoverageId,
      remedy: { kind: "full-refund", amount, currencyCode: "usd" },
      allocation: {
        sellerFundedAmount: "0.00",
        platformFundedAmount: amount,
        currencyCode: "usd",
        fundingKind: "platform-funded",
      },
      returnDirective: "return-to-platform",
      refundTrigger: "facility-intake",
      reasonCode: "customer-protection",
      idempotencyKey: "proposal-1",
      causationId: null,
      policyVersion: version,
      occurredAt: "2026-07-14T00:00:00.000Z",
    }),
    proposedByAccountId: "acc_proposer" as AccountId,
    proposedByUserId: person("acc_proposer"),
    permissionUsed: "support.remedies.propose",
    rationale: "The evidence supports a customer remedy.",
    evidenceReferences: ["evidence-1"],
    reservationExpiresAt: "2026-07-15T00:00:00.000Z",
    requiredApprovalCount: 2,
    requiresElevatedApproval: true,
    returnOverrideUsed: false,
    returnExceptionReasonCode: null,
  });
}

function reserved(amount = "600.00") {
  return applyRemedyReservationFact(proposal(amount), {
    effect: "coverage-reservation",
    outcome: "satisfied",
    sourceFactType: "settlement.protection-coverage.reserved.v1",
    sourceFactId: "evt_reserved",
    idempotencyKey: "coverage-reserved",
    occurredAt: "2026-07-14T01:00:00.000Z",
    reasonCode: "coverage-reserved",
    refundId: null,
    amount: null,
    currencyCode: null,
    allocation: null,
  });
}

function approveAs(workflow: RemedyApprovalWorkflow, accountId: string, attempt = 1) {
  return createRemedyApproval(workflow, {
    type: "ApproveSupportRemedy",
    approvedByAccountId: accountId as AccountId,
    approvedByUserId: person(accountId),
    permissionUsed: "support.remedies.approve-elevated",
    reasonCode: "customer-protection",
    rationale: "The evidence supports the remedy.",
    evidenceReferences: ["evidence-1"],
    idempotencyKey: `approval-${accountId}-${attempt}`,
    approvedAt: now,
  });
}

function request(overrides: Partial<SupportRemedyOfferRequest> = {}): SupportRemedyOfferRequest {
  return {
    support_request_id: "sup_case",
    status: "resolved",
    resolution: { refundAmount: "600.00" },
    affected_line_items: [{ lineId: "line_1", currencyCode: "EUR" }],
    remedy: null,
    remedy_approval: null,
    ...overrides,
  };
}

function offer(
  overrides: Partial<SupportRemedyOfferRequest>,
  permissions: readonly string[],
  accountId = "acc_operator",
  policy: PlatformRemedyPolicyValue = PLATFORM_REMEDY_LAUNCH_POLICY_VALUE,
  userId: string = person(accountId),
) {
  return describeSupportRemedyOffer({
    request: request(overrides),
    policy,
    policyVersion: version,
    actor: { accountId, userId, permissions },
    now,
  });
}

function effect(name: RemedyEffect["effect"], status: RemedyEffect["status"]): RemedyEffect {
  return {
    effect: name,
    required: true,
    status,
    facts: status === "pending" ? [] : [{ idempotencyKey: `fact-${name}` } as never],
    waiver: null,
  };
}

function execution(effects: readonly RemedyEffect[]): RemedyExecution {
  return { remedyId: "rmd_remedy" as RemedyId, effects } as unknown as RemedyExecution;
}

describe("support remedy offer", () => {
  it("offers the choices of the policy it is given and names its version", () => {
    const published: PlatformRemedyPolicyValue = {
      ...PLATFORM_REMEDY_LAUNCH_POLICY_VALUE,
      eligibleReasonCodes: ["published-goodwill"],
      allowableRefundTriggers: ["delivered"],
      returnExceptionReasonCodes: ["published-exception"],
      escalationReasonCodes: ["published-escalation"],
      splitFundingAllowed: false,
    };

    expect(offer({}, [], "acc_operator", published)).toMatchObject({
      policyVersion: version,
      choices: {
        refundTriggers: ["delivered"],
        eligibleReasonCodes: ["published-goodwill"],
        returnExceptionReasonCodes: ["published-exception"],
        escalationReasonCodes: ["published-escalation"],
        splitFundingAllowed: false,
      },
      currencyCode: "eur",
    });
  });

  it("offers a proposal on a resolved refund decision, allowed only within the proposer's limit", () => {
    expect(offer({}, ["support.remedies.propose"]).propose).toEqual({
      idempotencyKey: "sup_case:platform-remedy-proposal",
      allowed: true,
    });
    expect(offer({}, []).propose?.allowed).toBe(false);
    expect(offer({ resolution: { refundAmount: "1500.00" } }, ["support.remedies.propose"]).propose?.allowed).toBe(
      false,
    );
    expect(offer({ resolution: null }, ["support.remedies.propose"]).propose).toBeNull();
    expect(offer({ status: "ready-for-support" }, ["support.remedies.propose"]).propose).toBeNull();
    expect(offer({ remedy_approval: reserved() }, ["support.remedies.propose"]).propose).toBeNull();
  });

  it("offers approval only to an operator the API would take it from", () => {
    const pending = { remedy_approval: reserved() };
    expect(offer(pending, ["support.remedies.approve-elevated"]).approve).toEqual({
      idempotencyKey: "rmd_remedy:approval",
      allowed: true,
    });
    // Above the plain approver's amount limit.
    expect(offer(pending, ["support.remedies.approve"]).approve?.allowed).toBe(false);
    // Dual control needs an approver other than the proposer.
    expect(offer(pending, ["support.remedies.approve-elevated"], "acc_proposer").approve?.allowed).toBe(false);
    // Coverage is not reserved yet, so the proposal is not waiting on approval.
    expect(offer({ remedy_approval: proposal() }, ["support.remedies.approve-elevated"]).approve).toBeNull();
    expect(offer({}, ["support.remedies.approve-elevated"]).approve).toBeNull();
  });

  it("does not let an operator approve twice, as the approval command refuses", () => {
    const once = applyRemedyApproval(reserved(), approveAs(reserved(), "acc_operator"));
    expect(once.status).toBe("approval-pending");

    expect(() => approveAs(once, "acc_operator", 2)).toThrow("distinct operator");
    expect(offer({ remedy_approval: once }, ["support.remedies.approve-elevated"]).approve?.allowed).toBe(false);
    expect(() => approveAs(once, "acc_second")).not.toThrow();
    expect(offer({ remedy_approval: once }, ["support.remedies.approve-elevated"], "acc_second").approve?.allowed).toBe(
      true,
    );
  });

  it("offers approval per person, as the approval command does", () => {
    const once = { remedy_approval: applyRemedyApproval(reserved(), approveAs(reserved(), "acc_operator")) };
    const allowed = (accountId: string, userId: string) =>
      offer(once, ["support.remedies.approve-elevated"], accountId, PLATFORM_REMEDY_LAUNCH_POLICY_VALUE, userId).approve
        ?.allowed;
    expect(allowed("acc_operator", "usr_colleague")).toBe(true);
    expect(allowed("acc_proposer", "usr_colleague")).toBe(true);
    expect(allowed("acc_other", "usr_operator")).toBe(false);
    expect(allowed("acc_other", "usr_proposer")).toBe(false);
  });

  it("does not offer approval once the coverage reservation has lapsed or was rejected", () => {
    const lapsed: RemedyApprovalWorkflow = { ...reserved(), reservationExpiresAt: "2026-07-14T01:30:00.000Z" };
    expect(() => approveAs(lapsed, "acc_operator")).toThrow("expired");
    expect(offer({ remedy_approval: lapsed }, ["support.remedies.approve-elevated"]).approve?.allowed).toBe(false);

    const expired: RemedyApprovalWorkflow = { ...reserved(), reservationStatus: "expired" };
    expect(offer({ remedy_approval: expired }, ["support.remedies.approve-elevated"]).approve?.allowed).toBe(false);

    const rejected = applyRemedyReservationFact(proposal(), {
      effect: "coverage-reservation",
      outcome: "failed-terminal",
      sourceFactType: "settlement.protection-coverage.rejected.v1",
      sourceFactId: "evt_rejected",
      idempotencyKey: "coverage-rejected",
      occurredAt: "2026-07-14T01:00:00.000Z",
      reasonCode: "coverage-exhausted",
      refundId: null,
      amount: null,
      currencyCode: null,
      allocation: null,
    });
    expect(rejected.reservationStatus).toBe("rejected");
    expect(() => approveAs(rejected, "acc_operator")).toThrow("rejected");
    expect(offer({ remedy_approval: rejected }, ["support.remedies.approve-elevated"]).approve).toBeNull();
  });

  it("offers retry, waiver and release without allowing them to an operator who lacks each permission", () => {
    const remedy = execution([
      effect("return-delivered", "failed-retryable"),
      effect("facility-intake", "failed-terminal"),
      effect("operator-release", "pending"),
    ]);
    const without = offer({ remedy, remedy_approval: reserved() }, []).effects;
    expect(without.map((e) => [e.retry?.allowed, e.waive?.allowed, e.release?.allowed])).toEqual([
      [false, undefined, undefined],
      [undefined, false, undefined],
      [undefined, undefined, false],
    ]);

    const releaser = offer({ remedy, remedy_approval: reserved() }, ["support.remedies.override-return"]).effects;
    expect(releaser.map((e) => [e.retry?.allowed, e.waive?.allowed, e.release?.allowed])).toEqual([
      [false, undefined, undefined],
      [undefined, false, undefined],
      [undefined, undefined, true],
    ]);
  });

  it("offers a correction on any proposed remedy to an operator who may correct", () => {
    expect(offer({ remedy_approval: reserved() }, ["support.remedies.correct"]).correct).toEqual({
      idempotencyKey: "rmd_remedy:correction",
      allowed: true,
    });
    expect(offer({ remedy_approval: reserved() }, []).correct?.allowed).toBe(false);
    expect(offer({}, ["support.remedies.correct"]).correct).toBeNull();
  });

  it("offers retry, waiver and release per effect, never a waiver of a financial effect", () => {
    const remedy = execution([
      effect("return-delivered", "failed-retryable"),
      effect("facility-intake", "failed-terminal"),
      effect("refund-completion", "failed-terminal"),
      effect("operator-release", "pending"),
    ]);
    const effects = offer({ remedy, remedy_approval: reserved() }, [
      "support.remedies.retry",
      "support.remedies.waive",
    ]).effects;

    expect(effects).toEqual([
      {
        effect: "return-delivered",
        retry: { idempotencyKey: "rmd_remedy:return-delivered:fact-return-delivered:retry", allowed: true },
        waive: null,
        release: null,
      },
      {
        effect: "facility-intake",
        retry: null,
        waive: { idempotencyKey: "rmd_remedy:facility-intake:fact-facility-intake:waive", allowed: true },
        release: null,
      },
      { effect: "refund-completion", retry: null, waive: null, release: null },
      {
        effect: "operator-release",
        retry: null,
        waive: null,
        release: { idempotencyKey: "rmd_remedy:operator-release", allowed: false },
      },
    ]);
  });

  it("offers only retry and waiver keys that the routes accept, from the longest key a fact can carry", () => {
    const ulid = "01JZ6DKP7S7Z4AZ5N5E6K7M8N9";
    const factKey = `${"k".repeat(COMMAND_KEY_MAX_LENGTH)}:acc_${ulid}:coverage-requested`;
    const offered = (["failed-retryable", "failed-terminal"] as const).flatMap((status) => {
      const effects = remedyEffectKinds.map((kind) => ({
        ...effect(kind, status),
        facts: [{ idempotencyKey: factKey } as never],
      }));
      const remedy = { remedyId: `rmd_${ulid}`, effects } as unknown as RemedyExecution;
      return offer({ remedy, remedy_approval: reserved() }, []).effects.flatMap(({ retry, waive }) =>
        [retry, waive].flatMap((action) => (action ? [action.idempotencyKey] : [])),
      );
    });

    expect(offered.length).toBeGreaterThan(remedyEffectKinds.length);
    for (const key of offered) {
      expect(readCommandKey(key, { maxLength: REMEDY_EFFECT_ACTION_KEY_MAX_LENGTH })).toEqual({ key, error: null });
    }
  });

  it.each([
    [{ resolutionType: "full-refund" }, null],
    [{ resolutionType: "partial-refund" }, null],
    [{ resolutionType: "return-for-refund" }, "return-refund-released"],
  ])("offers no proposal and no approval once the refund is made (%o, %s)", (decision, gate) => {
    const permissions = ["support.remedies.propose", "support.remedies.approve-elevated"];
    const state = {
      resolution: { ...decision, refundAmount: "600.00" },
      return_refund_gate_status: gate,
    };
    expect(offer(state, permissions).propose).toBeNull();
    expect(offer({ ...state, remedy_approval: reserved() }, permissions).approve).toBeNull();
  });
});
