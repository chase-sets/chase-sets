import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProcessorRefundRejectedError,
  type ProviderAdapterError,
  ProviderDefinitiveRefusalError,
  ProviderWebhookError,
} from "@chase-sets/http/provider-errors";
import type { CreateProcessorRefundInput, ProcessorRefundLookupInput } from "@chase-sets/payment-processing";
import { createStripePaymentProcessorGateway } from "./index";
import { walletRefundCaptures } from "./wallet-refund-captures.test-support";

type Capture = Readonly<{
  httpStatus: number;
  requestId: string;
  idempotentReplayed: boolean;
  response: unknown;
  requestFields?: Readonly<Record<string, string>>;
  idempotencyKey?: string;
}>;

const gateway = () =>
  createStripePaymentProcessorGateway({
    secretKey: "sk_test_synthetic",
    publishableKey: "pk_test_synthetic",
    webhookSecret: "whsec_synthetic",
    apiBaseUrl: "https://stripe.synthetic.test",
  });
const answer = (capture: Capture, body: unknown = capture.response) =>
  new Response(JSON.stringify(body), {
    status: capture.httpStatus,
    headers: {
      "Request-Id": capture.requestId,
      ...(capture.idempotentReplayed ? { "Idempotent-Replayed": "true" } : {}),
    },
  });
const json = (body: unknown, status = 200, requestId: string | null = "req_synthetic") =>
  new Response(JSON.stringify(body), { status, headers: requestId ? { "Request-Id": requestId } : {} });
const refundInput = (capture: Capture): CreateProcessorRefundInput => ({
  paymentId: capture.requestFields!["metadata[payment_id]"] as CreateProcessorRefundInput["paymentId"],
  refundId: capture.requestFields!["metadata[refund_id]"]!,
  purpose: "wallet-funding",
  orderIds: [],
  processorPaymentReference: capture.requestFields!.payment_intent!,
  amount: (Number(capture.requestFields!.amount) / 100).toFixed(2),
  currencyCode: "usd",
  reason: "Wallet Funding Refund",
  idempotencyKey: capture.idempotencyKey!,
});
async function rejected(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}
afterEach(() => vi.unstubAllGlobals());

describe("stripe-refund-rejection-mapping", () => {
  const captured = walletRefundCaptures.createRejected;
  it.each([
    [
      "charge in dispute",
      captured.chargeDisputed,
      { type: "invalid_request_error", code: "charge_disputed", param: null },
    ],
    [
      "charge in dispute, replayed answer",
      captured.chargeDisputedReplayed,
      { type: "invalid_request_error", code: "charge_disputed", param: null },
    ],
    ["amount parameter", captured.amountParameter, { type: "invalid_request_error", code: null, param: "amount" }],
    [
      "charge already refunded",
      captured.chargeAlreadyRefunded,
      { type: "invalid_request_error", code: "charge_already_refunded", param: null },
    ],
    ["idempotency error", captured.idempotencyError, { type: "idempotency_error", code: null, param: null }],
    [
      "payment missing",
      captured.paymentMissing,
      { type: "invalid_request_error", code: "resource_missing", param: "id" },
    ],
  ] as const)("maps the captured %s answer field by field", async (_name, capture, fields) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => answer(capture));
    vi.stubGlobal("fetch", fetch);
    const error = await rejected(gateway().createRefund(refundInput(capture)));
    expect(error).toBeInstanceOf(ProcessorRefundRejectedError);
    expect((error as ProcessorRefundRejectedError).rejection).toEqual({
      httpStatus: capture.httpStatus,
      providerRequestId: capture.requestId,
      messageCode: null,
      declineCode: null,
      ...fields,
    });
    // The request that was refused is the captured one.
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://stripe.synthetic.test/v1/refunds");
    const form = new URLSearchParams(String(init?.body));
    for (const [key, value] of Object.entries(capture.requestFields!)) {
      if (key !== "metadata[probe]") expect(form.get(key)).toBe(value);
    }
    expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(capture.idempotencyKey);
  });

  it("never reads the message: its text sets no field and is not part of the rejection", async () => {
    const capture = captured.amountParameter;
    const message = "charge_disputed charge_already_refunded idempotency_error decline_code: do_not_honor";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(capture, { error: { ...(capture.response as { error: object }).error, message } })),
    );
    const error = (await rejected(gateway().createRefund(refundInput(capture)))) as ProcessorRefundRejectedError;
    expect(error.rejection).toEqual({
      httpStatus: 400,
      providerRequestId: capture.requestId,
      type: "invalid_request_error",
      code: null,
      messageCode: null,
      declineCode: null,
      param: "amount",
    });
    expect(JSON.stringify(error.rejection)).not.toContain("do_not_honor");
    expect(JSON.stringify(error)).not.toContain("do_not_honor");
  });

  it("keeps only closed, bounded field values and drops anything else", async () => {
    const capture = captured.chargeDisputed;
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "charge_disputed",
            message_code: "refund_window_closed",
            decline_code: "do_not_honor",
            param: "metadata[refund_id]",
          },
        }),
        { status: 400, headers: { "Request-Id": "req_Synthetic123" } },
      ),
    );
    expect(
      ((await rejected(gateway().createRefund(refundInput(capture)))) as ProcessorRefundRejectedError).rejection,
    ).toEqual({
      httpStatus: 400,
      providerRequestId: "req_Synthetic123",
      type: "invalid_request_error",
      code: "charge_disputed",
      messageCode: "refund_window_closed",
      declineCode: "do_not_honor",
      param: "metadata[refund_id]",
    });
    fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            type: "Invalid Request",
            code: "x".repeat(129),
            message_code: 7,
            decline_code: { nested: true },
            param: "amount; drop table",
          },
        }),
        { status: 400, headers: { "Request-Id": "not a request id" } },
      ),
    );
    expect(
      ((await rejected(gateway().createRefund(refundInput(capture)))) as ProcessorRefundRejectedError).rejection,
    ).toEqual({
      httpStatus: 400,
      providerRequestId: null,
      type: null,
      code: null,
      messageCode: null,
      declineCode: null,
      param: null,
    });
    // An answer that is not JSON at all still carries its status and nothing else.
    fetch.mockResolvedValueOnce(new Response("<html>", { status: 502 }));
    expect(
      ((await rejected(gateway().createRefund(refundInput(capture)))) as ProcessorRefundRejectedError).rejection,
    ).toEqual({
      httpStatus: 502,
      providerRequestId: null,
      type: null,
      code: null,
      messageCode: null,
      declineCode: null,
      param: null,
    });
  });

  it("gives an order refund its own refusal, not the wallet funding rejection", async () => {
    const capture = captured.chargeAlreadyRefunded;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        answer(capture, {
          error: { type: "invalid_request_error", code: "charge_already_refunded", message: "Synthetic." },
        }),
      ),
    );
    const error = (await rejected(
      gateway().createRefund({
        paymentId: "pay_synthetic" as CreateProcessorRefundInput["paymentId"],
        refundId: "rfd_synthetic",
        orderIds: [],
        processorPaymentReference: "pi_synthetic",
        amount: "3.00",
        currencyCode: "usd",
        reason: "Order refund",
      }),
    )) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderDefinitiveRefusalError);
    expect(error).not.toBeInstanceOf(ProcessorRefundRejectedError);
    expect([error.category, error.message, error.providerStatus, error.providerCode]).toEqual([
      "provider_declined",
      "Synthetic.",
      400,
      "charge_already_refunded",
    ]);
  });

  it("a request that got no answer is not a rejection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    const error = await rejected(gateway().createRefund(refundInput(captured.chargeDisputed)));
    expect(error).not.toBeInstanceOf(ProcessorRefundRejectedError);
  });
});

describe("wallet-refund-absence-proof", () => {
  const lists = walletRefundCaptures.listAfterRejection;
  const lookupFor = (capture: Capture): ProcessorRefundLookupInput => ({
    fundingId: capture.requestFields!["metadata[payment_id]"] as ProcessorRefundLookupInput["fundingId"],
    refundId: capture.requestFields!["metadata[refund_id]"]!,
    processorPaymentReference: capture.requestFields!.payment_intent!,
    processorRefundReference: null,
  });
  const input: ProcessorRefundLookupInput = {
    fundingId: "wfp_synthetic",
    refundId: "wfr_synthetic",
    processorPaymentReference: "pi_synthetic",
    processorRefundReference: null,
  };
  const refund = (id: string, refundId: string, patch: Record<string, unknown> = {}) => ({
    id,
    status: "succeeded",
    payment_intent: "pi_synthetic",
    amount: 200,
    currency: "usd",
    metadata: { payment_id: "wfp_synthetic", refund_id: refundId, purpose: "wallet-funding" },
    ...patch,
  });
  const pages = (...responses: Response[]) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const response of responses) fetch.mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };

  it("proves absence from the captured complete list that holds no refund of this request", async () => {
    pages(answer(lists.chargeDisputed));
    expect(
      await gateway().retrieveWalletFundingRefund!(lookupFor(walletRefundCaptures.createRejected.chargeDisputed)),
    ).toEqual({ outcome: "absent", evidenceId: lists.chargeDisputed.requestId, refunds: [] });
  });

  it("keeps every listed refund of the payment in the proof", async () => {
    pages(answer(lists.amountParameter));
    expect(
      await gateway().retrieveWalletFundingRefund!(lookupFor(walletRefundCaptures.createRejected.amountParameter)),
    ).toEqual({
      outcome: "absent",
      evidenceId: lists.amountParameter.requestId,
      refunds: [
        {
          processorRefundReference: "re_6c3b0b620c",
          status: "succeeded",
          refundId: "wfr_340f55b48b",
          paymentId: "wfp_d66262b920",
          purpose: "wallet-funding",
          amount: "3.00",
          currencyCode: "usd",
        },
      ],
    });
  });

  it("finds the one refund of this request, with what the processor says of its failure", async () => {
    const failed = walletRefundCaptures.failedAfterSuccess;
    const expected = {
      outcome: "found",
      refund: {
        fundingId: "wfp_f0845a10e1",
        refundId: "wfr_69b1881e5f",
        processorPaymentReference: "pi_ecf6b53039",
        processorRefundReference: "re_d9b3faa319",
        amount: "3.00",
        currencyCode: "usd",
        status: "failed",
        failureReason: "expired_or_canceled_card",
        failureBalanceTransactionReference: "txn_23dc7af22e",
      },
    };
    pages(answer(failed.listFailed));
    expect(await gateway().retrieveWalletFundingRefund!(lookupFor(failed.create))).toEqual(expected);
    pages(answer(failed.retrievedFailed));
    expect(
      await gateway().retrieveWalletFundingRefund!({
        ...lookupFor(failed.create),
        processorRefundReference: "re_d9b3faa319",
      }),
    ).toEqual(expected);
    pages(answer(failed.retrievedSucceeded));
    expect(
      await gateway().retrieveWalletFundingRefund!({
        ...lookupFor(failed.create),
        processorRefundReference: "re_d9b3faa319",
      }),
    ).toMatchObject({
      outcome: "found",
      refund: { status: "succeeded", failureReason: null, failureBalanceTransactionReference: null },
    });
  });

  it("reads to the last page before it calls a refund absent", async () => {
    const fetch = pages(
      json({ data: [refund("re_a", "wfr_other_a")], has_more: true }, 200, "req_first"),
      json(
        { data: [refund("re_b", "wfr_other_b", { status: "failed", amount: 1.5, currency: "USD" })], has_more: false },
        200,
        "req_last",
      ),
    );
    expect(await gateway().retrieveWalletFundingRefund!(input)).toEqual({
      outcome: "absent",
      evidenceId: "req_last",
      refunds: [
        {
          processorRefundReference: "re_a",
          status: "succeeded",
          refundId: "wfr_other_a",
          paymentId: "wfp_synthetic",
          purpose: "wallet-funding",
          amount: "2.00",
          currencyCode: "usd",
        },
        {
          processorRefundReference: "re_b",
          status: "failed",
          refundId: "wfr_other_b",
          paymentId: "wfp_synthetic",
          purpose: "wallet-funding",
          // An amount or currency that cannot be read is listed as unknown, never guessed.
          amount: null,
          currencyCode: null,
        },
      ],
    });
    expect(String(fetch.mock.calls[1]![0])).toContain("starting_after=re_a");
    // The refund of this request on the second page is found, not missed.
    pages(
      json({ data: [refund("re_a", "wfr_other_a")], has_more: true }),
      json({ data: [refund("re_b", "wfr_synthetic")], has_more: false }),
    );
    expect(await gateway().retrieveWalletFundingRefund!(input)).toMatchObject({
      outcome: "found",
      refund: { processorRefundReference: "re_b", status: "succeeded" },
    });
  });

  it.each([
    ["the captured missing-payment answer", () => [answer(lists.paymentMissing)], "error"],
    ["a server error", () => [json({ error: { type: "api_error" } }, 500)], "error"],
    ["a rate limit", () => [json({ error: { type: "rate_limit_error" } }, 429)], "error"],
    ["an access error", () => [json({ error: { type: "invalid_request_error" } }, 403)], "error"],
    ["a list without its rows", () => [json({ has_more: false })], "malformed"],
    ["a list that does not say whether it is complete", () => [json({ data: [] })], "malformed"],
    ["a row without an id", () => [json({ data: [{ status: "succeeded" }], has_more: false })], "malformed"],
    ["an empty first page that is not the last", () => [json({ data: [], has_more: true })], "non-advancing"],
    [
      "a page that repeats its cursor",
      () => [
        json({ data: [refund("re_a", "wfr_other")], has_more: true }),
        json({ data: [refund("re_a", "wfr_other")], has_more: true }),
      ],
      "non-advancing",
    ],
    [
      "more pages than one proof reads",
      () =>
        Array.from({ length: 10 }, (_, page) =>
          json({ data: [refund(`re_${page}`, `wfr_other_${page}`)], has_more: true }),
        ),
      "page-limit",
    ],
    [
      "two refunds of this request",
      () => [json({ data: [refund("re_a", "wfr_synthetic"), refund("re_b", "wfr_synthetic")], has_more: false })],
      "duplicate",
    ],
    [
      "a refund of this request under another funding",
      () => [
        json({
          data: [
            refund("re_a", "wfr_synthetic", {
              metadata: { payment_id: "wfp_other", refund_id: "wfr_synthetic", purpose: "wallet-funding" },
            }),
          ],
          has_more: false,
        }),
      ],
      "identity-mismatch",
    ],
    [
      "a refund of this request without the wallet purpose",
      () => [
        json({
          data: [
            refund("re_a", "wfr_synthetic", { metadata: { payment_id: "wfp_synthetic", refund_id: "wfr_synthetic" } }),
          ],
          has_more: false,
        }),
      ],
      "identity-mismatch",
    ],
    [
      "a complete list whose answer has no request id",
      () => [json({ data: [], has_more: false }, 200, null)],
      "malformed",
    ],
  ] as const)("is indeterminate, never absent, for %s", async (_name, responses, reason) => {
    pages(...responses());
    expect(await gateway().retrieveWalletFundingRefund!(input)).toEqual({ outcome: "indeterminate", reason });
  });

  it("is indeterminate when the list gets no answer, and when a named refund cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed");
      }),
    );
    expect(await gateway().retrieveWalletFundingRefund!(input)).toEqual({ outcome: "indeterminate", reason: "error" });
    // A lookup by reference never proves absence: the refund was seen before.
    pages(json({ error: { type: "invalid_request_error", code: "resource_missing" } }, 404));
    expect(
      await gateway().retrieveWalletFundingRefund!({ ...input, processorRefundReference: "re_synthetic" }),
    ).toEqual({
      outcome: "indeterminate",
      reason: "error",
    });
    pages(json(refund("re_synthetic", "wfr_synthetic", { payment_intent: "pi_other" })));
    expect(
      await gateway().retrieveWalletFundingRefund!({ ...input, processorRefundReference: "re_synthetic" }),
    ).toEqual({
      outcome: "indeterminate",
      reason: "identity-mismatch",
    });
  });
});

describe("wallet funding refund failure webhooks", () => {
  const signed = (event: unknown) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify(event);
    const signatureHeader = `t=${timestamp},v1=${createHmac("sha256", "whsec_synthetic").update(`${timestamp}.${rawBody}`).digest("hex")}`;
    return { rawBody, signatureHeader };
  };
  const envelope = (event: (typeof walletRefundCaptures.failedAfterSuccess.events)[number], patch: object = {}) => ({
    id: event.id,
    type: event.type,
    created: event.created,
    api_version: event.api_version,
    data: { object: { ...event.object, ...patch } },
  });
  const events = walletRefundCaptures.failedAfterSuccess.events;

  // Reading a refund event also reads its charge, which the capture holds before and after the failure.
  const parse = async (
    event: unknown,
    charge: Capture = walletRefundCaptures.failedAfterSuccess.chargeAfterFailure,
  ) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(charge)),
    );
    try {
      return await gateway().parseWebhook(signed(event));
    } catch (error) {
      if (error instanceof ProviderWebhookError && error.failureClass === "unknown-event") return null;
      throw error;
    }
  };

  it("maps the captured sequence of one refund that succeeded and then failed", async () => {
    const mapped = [];
    for (const event of events) {
      mapped.push(
        await parse(
          envelope(event),
          event.object.status === "failed"
            ? walletRefundCaptures.failedAfterSuccess.chargeAfterFailure
            : walletRefundCaptures.failedAfterSuccess.chargeAfterSuccess,
        ),
      );
    }
    expect(events.map((event) => event.type)).toEqual([
      "refund.created",
      "charge.refunded",
      "refund.updated",
      "charge.refund.updated",
      "refund.failed",
      "charge.refund.updated",
    ]);
    expect(mapped.map((event) => event && [event.kind, event.processorStatus])).toEqual([
      ["payment-refunded", "succeeded"],
      null,
      ["payment-refunded", "succeeded"],
      null,
      ["payment-refunded", "failed"],
      null,
    ]);
    expect(mapped[4]).toMatchObject({
      eventId: "evt_9706f9c2ba",
      internalPaymentId: "wfp_f0845a10e1",
      processorPaymentReference: "pi_ecf6b53039",
      processorRefundReference: "re_d9b3faa319",
      refundId: "wfr_69b1881e5f",
      amount: "3.00",
      currencyCode: "usd",
      failureCode: "expired_or_canceled_card",
      refundFailureBalanceTransactionReference: "txn_23dc7af22e",
    });
    expect(mapped[2]).toMatchObject({ failureCode: null, refundFailureBalanceTransactionReference: null });
  });

  it("reports a failed refund of an order payment with its own payment and status", async () => {
    const failed = events.find((event) => event.type === "refund.failed")!;
    const order = envelope(failed, { metadata: { payment_id: "pay_synthetic", refund_id: "rfd_synthetic" } });
    expect(await parse(order)).toMatchObject({
      kind: "payment-refunded",
      internalPaymentId: "pay_synthetic",
      processorStatus: "failed",
    });
  });

  it("keeps a failure reason only when it is a closed code", async () => {
    const failed = events.find((event) => event.type === "refund.failed")!;
    const mapped = await parse(
      envelope(failed, { failure_reason: "The card was closed, call 555 0100", failure_balance_transaction: 7 }),
    );
    expect(mapped).toMatchObject({ failureCode: null, refundFailureBalanceTransactionReference: null });
  });
});
