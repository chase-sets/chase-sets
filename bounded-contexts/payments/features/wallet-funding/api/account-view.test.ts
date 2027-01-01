import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core";
import { initialWalletFundingState, type WalletFundingState } from "../domain/domain";
import type { WalletFundingRefundAttention, WalletFundingRefundOperation } from "../domain/refund-operation";
import { createWalletFundingRoutes } from "./route";
import type { WalletFundingServices } from "./runtime";

const fundingId = "wfp_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const refundId = "wfr_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const at = "2026-12-24T10:00:00.000Z";
const context = { correlationId: "synthetic", causationId: "synthetic" } as unknown as EventStoreContext;

/**
 * Every member a refund can hold that is not for its account holder, each with a value that is
 * looked for in the answers, and one member no view knows of. A member added to the operation
 * later is in the same position as `addedLater`: it must not appear unless a view names it.
 */
const internal = {
  reservationId: "INTERNAL-reservation",
  processorRefundReference: "re_INTERNALreference",
  providerIdempotencyKey: "INTERNAL-idempotency-key",
  processorStatus: "failed",
  outcomeEvidenceId: "evt_INTERNALoutcome",
  rejection: {
    httpStatus: 400,
    type: "invalid_request_error",
    code: "charge_already_refunded",
    messageCode: null,
    providerRequestId: "req_INTERNALrejection",
  },
  rejectedAt: at,
  absenceEvidenceId: "req_INTERNALabsence",
  failure: { reason: "INTERNAL_failure_reason", balanceTransactionReference: "txn_INTERNALfailure" },
  unverifiedSuccess: { evidenceId: "evt_INTERNALsuccess", at },
  otherRefunds: {
    foreignRefunds: [
      { processorRefundReference: "re_INTERNALforeign", amount: "10.00", currencyCode: "usd", status: "succeeded" },
    ],
    liveRefundTotal: "10.00",
    evidenceId: "req_INTERNALlist",
    at,
  },
  recheck: { by: "usr_INTERNALoperator", reason: "INTERNAL NOTE recheck", at },
  addedLater: "INTERNAL-added-later",
} as const;

const operation = {
  accountId: "acc_synthetic",
  fundingId,
  refundId,
  currencyCode: "usd",
  amount: "3.00",
  status: "unknown",
  updatedAt: at,
  exception: "create-rejected-unknown-live-refund",
  ...internal,
} as unknown as WalletFundingRefundOperation;

const attention = [
  {
    reason: "refund_terminal_outcome_conflict",
    observation: {
      refundId,
      processorRefundReference: "re_INTERNALattention",
      amount: "3.00",
      currencyCode: "usd",
      status: "succeeded",
      evidenceId: "evt_INTERNALattention",
      at,
    },
    acknowledgement: { by: "usr_INTERNALoperator", reason: "INTERNAL NOTE acknowledgement", at },
    addedLater: "INTERNAL-added-later",
  },
  {
    reason: "reservation-after-refusal",
    reservation: {
      accountId: "acc_synthetic",
      fundingId,
      refundId,
      currencyCode: "usd",
      amount: "3.00",
      reservationId: "INTERNAL-reservation",
    },
    at,
  },
] as unknown as readonly WalletFundingRefundAttention[];

const state = {
  ...initialWalletFundingState,
  quote: {
    fundingId,
    accountId: "acc_synthetic",
    requestedAmount: "10.00",
    feeAmount: "0.59",
    grossAmount: "10.59",
    currencyCode: "usd",
    quoteFingerprint: "synthetic-fingerprint",
    quotedAt: at,
    savedInstrumentId: null,
    addedLater: "INTERNAL-added-later",
  },
  status: "captured",
  processorPaymentReference: "pi_synthetic",
  capturedAt: at,
  refunds: { [refundId]: operation },
  refundAttention: attention,
  disputes: { dp_INTERNALdispute: "opened" },
  fraudWarningIds: ["issfr_INTERNALwarning"],
  addedLater: "INTERNAL-added-later",
} as unknown as WalletFundingState;

function app(services: Partial<Record<keyof WalletFundingServices, unknown>>) {
  const hono = new Hono<AuthenticatedApiEnv>();
  hono.use("*", async (c, next) => {
    c.set("actor", {
      tenantId: "tnt_synthetic",
      accountId: "acc_synthetic",
      userId: "usr_synthetic",
      sessionId: "synthetic",
      membershipId: "synthetic",
      roleKey: "owner",
      permissions: ["orders.view", "orders.manage"],
    });
    c.set("context", context);
    await next();
  });
  hono.route("/", createWalletFundingRoutes(services as unknown as WalletFundingServices));
  return hono;
}

const post = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const refundView = {
  refundId,
  amount: "3.00",
  status: "unknown",
  exception: "create-rejected-unknown-live-refund",
  updatedAt: at,
};
const attentionView = [
  { reason: "refund_terminal_outcome_conflict", refundId, status: "succeeded", at },
  { reason: "reservation-after-refusal", refundId, status: null, at },
];
const quoteView = {
  fundingId,
  accountId: "acc_synthetic",
  requestedAmount: "10.00",
  feeAmount: "0.59",
  grossAmount: "10.59",
  currencyCode: "usd",
  quoteFingerprint: "synthetic-fingerprint",
  quotedAt: at,
  savedInstrumentId: null,
};

describe("what an account holder is shown of a Wallet Funding", () => {
  it("names the bank cutoff from the confirmed quote, never from the later capture", async () => {
    const bank = {
      ...state,
      quote: { ...state.quote, paymentMethodCategory: "bank-account" },
      capturedAt: "2026-12-28T10:00:00.000Z",
    };
    const response = await app({ get: async () => bank }).request(`/wallet-fundings/${fundingId}`);
    expect(await response.json()).toMatchObject({ refundBefore: "2027-06-22T10:00:00.000Z" });
  });

  it("lists only the named members of a funding, its refunds and its recorded matters", async () => {
    const response = await app({ list: async () => [{ funding_id: fundingId, state }] }).request("/wallet-fundings");
    const text = await response.text();
    expect(text).not.toContain("INTERNAL");
    expect(JSON.parse(text)).toEqual({
      items: [
        {
          ...quoteView,
          status: "captured",
          paymentStarted: true,
          refundedAmount: "0.00",
          capturedAt: at,
          refundAttention: attentionView,
          refunds: [refundView],
        },
      ],
    });
  });

  it("answers a creation with the account view of the funding, not its stored state", async () => {
    const quote = { quote_fingerprint: "synthetic-fingerprint", processor_amount: "10.59" };
    const response = await app({
      create: async () => ({ outcome: "created", funding: state, processorClientSecret: "synthetic-secret", quote }),
    }).request(
      "/wallet-fundings",
      post({ fundingId, requestedAmount: "10.00", currencyCode: "usd", paymentMethodCategory: "card" }),
    );
    const text = await response.text();
    expect(response.status).toBe(201);
    expect(text).not.toContain("INTERNAL");
    expect(JSON.parse(text)).toEqual({
      fundingId,
      outcome: "created",
      quote,
      processorClientSecret: "synthetic-secret",
      funding: {
        quote: quoteView,
        status: "captured",
        processorPaymentReference: "pi_synthetic",
        processorRedirectUrl: null,
        submissionClaimed: false,
        capturedAt: at,
        refundedAmount: "0.00",
        refunds: { [refundId]: refundView },
        refundAttention: attentionView,
      },
    });
    // A quote alone carries no funding and no secret.
    const quoted = await app({ create: async () => ({ outcome: "quoted", quote, addedLater: "INTERNAL" }) }).request(
      "/wallet-fundings",
      post({ requestedAmount: "10.00", currencyCode: "usd", paymentMethodCategory: "card" }),
    );
    expect(quoted.status).toBe(200);
    expect(await quoted.json()).toEqual({ fundingId: expect.stringMatching(/^wfp_/), outcome: "quoted", quote });
  });

  it("answers a refund request with the named members of the refund only", async () => {
    const response = await app({ refund: async () => operation }).request(
      `/wallet-fundings/${fundingId}/refunds`,
      post({ refundId, amount: "3.00" }),
    );
    const text = await response.text();
    expect(response.status).toBe(202);
    expect(text).not.toContain("INTERNAL");
    expect(JSON.parse(text)).toEqual({
      refund: { ...refundView, fundingId, accountId: "acc_synthetic", currencyCode: "usd" },
    });
  });
});
