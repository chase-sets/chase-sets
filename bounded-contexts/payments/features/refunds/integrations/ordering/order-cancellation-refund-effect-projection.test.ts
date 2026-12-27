import { describe, expect, it, vi } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { PaymentsDomainError } from "../../../../support/runtime-support/common";
import { buildPaymentsOrderCancellationRefundEffectHandlers as buildHandlers } from "./order-cancellation-refund-effect-projection";

/** The handlers as these tests run them: a decision that waits is kept without pausing between tries. */
const buildPaymentsOrderCancellationRefundEffectHandlers = (...[db, refunds]: Parameters<typeof buildHandlers>) =>
  buildHandlers(db, refunds, { retryDelaysMs: [] });

const paymentRow = {
  payment_id: "pay_1",
  buyer_account_id: "acc_buyer",
  order_ids: ["ord_1", "ord_2"],
  amount: "30.99",
  balance_credit_amount: "0.00",
  processor_amount: "30.99",
  marketplace_sales_fee_amount: "0.00",
  marketplace_checkout_fee_amount: "0.99",
  marketplace_checkout_fee_policy_version: "checkout-fee-v1",
  marketplace_checkout_fee_quote_fingerprint: "fee_quote",
  payment_method_category: "card",
  seller_net_amount: "28.00",
  seller_payout_amount: "28.00",
  seller_payouts: [],
  currency_code: "USD",
  processor_name: "fake",
  processor_payment_kind: "payment-intent",
  processor_payment_reference: "pi_1",
  processor_client_secret: null,
  processor_redirect_url: null,
  processor_status: "succeeded",
  source_context: null,
  source_reference_id: null,
  status: "captured",
  failure_code: null,
  failure_message: null,
  created_at: "2026-04-02T00:00:00.000Z",
  updated_at: "2026-04-02T00:01:00.000Z",
  captured_at: "2026-04-02T00:01:00.000Z",
  failed_at: null,
  cancelled_at: null,
};

type KeptWaiting = Readonly<{ key: unknown; events: Array<{ id: string; type: string; reason: string }> }>;

/** The events deliveries kept waiting, by the order each waits on, in the order they were kept. */
function keptWaiting(db: { query: { mock: { calls: unknown[][] } } }): KeptWaiting[] {
  return db.query.mock.calls
    .map(([sql, values]) => [String(sql), values as readonly unknown[]] as const)
    .filter(([sql]) => /INSERT|UPDATE/.test(sql) && sql.includes("$2::jsonb"))
    .map(([, values]) => ({ key: values[0], events: JSON.parse(String(values[1])) }));
}

function cancellationEvent(data: Readonly<{ orderId: string; reason?: string }> = { orderId: "ord_1" }) {
  return {
    tenantId: "tnt_test",
    streamId: `ordering.order-${data.orderId}`,
    streamVersion: 4,
    eventId: "evt_1",
    globalPosition: "1",
    type: "ordering.order.cancelled",
    data: {
      orderId: data.orderId,
      cancelledAt: "2026-04-02T00:02:00.000Z",
      reason: data.reason ?? "buyer-cancelled",
    },
    timing: {
      occurredAt: "2026-04-02T00:02:00.000Z",
      recordedAt: "2026-04-02T00:02:00.000Z",
    },
    audit: {
      performedByUserId: "usr_buyer",
      forAccountId: "acc_buyer",
    },
    trace: null,
  } as never;
}

function paymentCapturedEvent(
  data: Readonly<{ paymentId?: string; orderIds?: readonly string[]; marketplaceCheckoutFeeAmount?: string }> = {},
) {
  return {
    tenantId: "tnt_test",
    streamId: "payments.payment-pay_1",
    streamVersion: 2,
    eventId: "evt_capture",
    globalPosition: "2",
    type: "payments.payment-captured",
    data: {
      paymentId: "pay_1",
      orderIds: ["ord_1", "ord_2"],
      marketplaceCheckoutFeeAmount: "0.99",
      capturedAt: "2026-04-02T00:03:00.000Z",
      ...data,
    },
    timing: {
      occurredAt: "2026-04-02T00:03:00.000Z",
      recordedAt: "2026-04-02T00:03:00.000Z",
    },
    audit: {
      performedByUserId: "usr_system",
      forAccountId: "acc_buyer",
    },
    trace: null,
  } as never;
}

describe("payments order cancellation refund effect projection", () => {
  it("rejects cancellation total plus allocated checkout fee overflow before claiming or issuing a refund", async () => {
    const issueRefund = vi.fn();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages"))
          return {
            rows: [{ ...paymentRow, order_ids: ["ord_1"], marketplace_checkout_fee_amount: "0.01" }],
          };
        if (sql.includes("FROM payments_order_inputs"))
          return { rows: [{ order_id: "ord_1", total_amount: "9999999999.99", status: "cancelled" }] };
        return { rows: [], rowCount: 0 };
      }),
    };
    await expect(
      buildPaymentsOrderCancellationRefundEffectHandlers(db, { issueRefund } as never)["ordering.order.cancelled"]!(
        cancellationEvent({ orderId: "ord_1", reason: "seller-cannot-fulfill" }),
      ),
    ).rejects.toThrow();
    expect(issueRefund).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE/.test(sql))).toBe(false);
    expect(db.query.mock.calls.some(([sql]) => sql.includes("WHERE order_id = ANY($1)"))).toBe(true);
  });

  it("payments money consolidation applies the ruled rejection behavior per module class", async () => {
    for (const amount of ["1.001", "-1.00", "10000000000.00", "", "not-money", "1e2", "+1.00"]) {
      const issueRefund = vi.fn();
      const db = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("FROM payments_order_inputs"))
            return {
              rows: [{ order_id: "ord_1", total_amount: "1.00", status: "cancelled" }],
            };
          return { rows: [] };
        }),
      };
      await expect(
        buildPaymentsOrderCancellationRefundEffectHandlers(db, { issueRefund } as never)["payments.payment-captured"]!(
          paymentCapturedEvent({
            paymentId: "pay_synthetic_money",
            orderIds: ["ord_1"],
            marketplaceCheckoutFeeAmount: amount,
          }),
        ),
      ).rejects.toThrow();
      expect(issueRefund).not.toHaveBeenCalled();
      expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE/.test(sql))).toBe(false);
    }
  });

  it("refunds a seller-cannot-fulfill cancellation plus its allocated checkout fee once", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 2, amount: "10.33" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [paymentRow] };
        }
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return {
            rows: [
              { order_id: "ord_1", total_amount: "10.00", status: "cancelled" },
              { order_id: "ord_2", total_amount: "20.00", status: "pending-payment" },
            ],
          };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_claimed" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["ordering.order.cancelled"]?.(
      cancellationEvent({ orderId: "ord_1", reason: "seller-cannot-fulfill" }),
    );

    expect(issueRefund).toHaveBeenCalledWith(
      {
        refundId: "rfd_claimed",
        paymentId: "pay_1",
        orderIds: ["ord_1"],
        amount: "10.33",
        reason: "Self-service purchase cancellation for order ord_1.",
        capToRemainingRefundable: true,
      },
      expect.objectContaining({
        tenantId: "tnt_test",
      }),
    );
  });

  it("keeps pre-payment cancellation as a skipped no-refund claim", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 2, amount: "10.33" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: null }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["ordering.order.cancelled"]?.(cancellationEvent());

    expect(issueRefund).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO payments_order_cancellation_refund_effects"),
      expect.arrayContaining(["ord_1", null, null, null, "skipped"]),
    );
  });

  it.each(["before", "after"])(
    "refunds a deadline cancellation once when capture is processed %s cancellation",
    async (when) => {
      const issueRefund = vi.fn(async (params: { refundId: string }) => ({
        outcome: "requested",
        refundId: params.refundId,
        version: 2,
        amount: "10.33",
      }));
      const effect = { status: null as string | null, refundId: null as string | null };
      let orderCancelled = false;
      let captureProjected = when === "before";
      const db = {
        query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
          if (sql.includes("FROM payments_payment_pages")) {
            return { rows: captureProjected ? [paymentRow] : [] };
          }
          if (sql.includes("FROM payments_order_inputs")) {
            return {
              rows: [
                { order_id: "ord_1", total_amount: "10.00", status: orderCancelled ? "cancelled" : "pending-payment" },
                { order_id: "ord_2", total_amount: "20.00", status: "pending-payment" },
              ],
            };
          }
          if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
            const nextStatus = String(params[4]);
            if (effect.status !== null && !(effect.status === "skipped" && nextStatus === "processing")) {
              return { rowCount: 0, rows: [] };
            }
            effect.status = nextStatus;
            effect.refundId = params[2] === null ? null : String(params[2]);
            return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: effect.refundId }] };
          }
          if (sql.includes("status = 'refund-requested'")) {
            expect(effect.status).toBe("processing");
            effect.status = "refund-requested";
            return { rowCount: 1, rows: [] };
          }
          return { rows: [] };
        }),
      };
      const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

      if (captureProjected) await handlers["payments.payment-captured"]?.(paymentCapturedEvent());
      orderCancelled = true;
      const cancellation = cancellationEvent({ orderId: "ord_1", reason: "payment-deadline" });
      await handlers["ordering.order.cancelled"]?.(cancellation);
      if (when === "after") {
        expect(effect).toEqual({ status: "skipped", refundId: null });
        expect(issueRefund).not.toHaveBeenCalled();
      }

      captureProjected = true;
      await handlers["payments.payment-captured"]?.(paymentCapturedEvent());
      await handlers["payments.payment-captured"]?.(paymentCapturedEvent());
      await handlers["ordering.order.cancelled"]?.(cancellation);

      expect(effect).toEqual({ status: "refund-requested", refundId: expect.any(String) });
      expect(issueRefund).toHaveBeenCalledTimes(1);
      expect(issueRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          refundId: effect.refundId,
          paymentId: "pay_1",
          orderIds: ["ord_1"],
          amount: "10.33",
        }),
        expect.objectContaining({ tenantId: "tnt_test" }),
      );
      expect(db.query).toHaveBeenCalledWith(
        expect.stringContaining("payments_order_cancellation_refund_effects.status IN ('skipped', 'failed')"),
        expect.arrayContaining(["ord_1", "pay_1", expect.any(String), "10.33", "processing"]),
      );
    },
  );

  it("does not double-refund duplicate capture events after the claim is no longer skipped", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 2, amount: "10.33" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return {
            rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }],
          };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 0, rows: [] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["payments.payment-captured"]?.(paymentCapturedEvent());

    expect(issueRefund).not.toHaveBeenCalled();
  });

  it("uses the same capture-later refund path for seller-cancelled orders", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 2, amount: "10.33" }));
    let insertCalls = 0;
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [] };
        }
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return {
            rows: [
              { order_id: "ord_1", total_amount: "10.00", status: "cancelled" },
              { order_id: "ord_2", total_amount: "20.00", status: "pending-payment" },
            ],
          };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          insertCalls += 1;
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_reclaimed" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["ordering.order.cancelled"]?.(cancellationEvent({ orderId: "ord_1", reason: "seller-cancelled" }));
    await handlers["payments.payment-captured"]?.(paymentCapturedEvent());

    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(insertCalls).toBe(2);
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO payments_order_cancellation_refund_effects"),
      expect.arrayContaining(["ord_1", null, null, null, "skipped"]),
    );
  });

  it.each([
    ["buyer-cancelled", "fully-refunded", "10.33", null],
    ["seller-cancelled", "fully-refunded", "10.33", null],
    ["buyer-cancelled", "partially-refunded", "4.00", "6.33"],
    ["seller-cancelled", "partially-refunded", "4.00", "6.33"],
  ] as const)(
    "keeps %s refund effects at parity for a %s order",
    async (reason, _refundState, refundedAmount, expectedRequestAmount) => {
      const issueRefund = vi.fn(async (params: { refundId: string; amount: string }) => ({
        outcome: "requested" as const,
        refundId: params.refundId,
        version: 2,
        amount: params.amount,
      }));
      let effect: { status: string; refundId: string | null } | null = null;
      const db = {
        query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
          if (sql.includes("FROM payments_payment_pages")) {
            return {
              rows: [
                {
                  ...paymentRow,
                  order_ids: ["ord_1"],
                  marketplace_checkout_fee_amount: "0.33",
                  order_refund_caps: [{ orderId: "ord_1", amount: "10.33" }],
                  order_refunded_amounts: [{ orderId: "ord_1", amount: refundedAmount }],
                },
              ],
            };
          }
          if (sql.includes("FROM payments_order_inputs")) {
            return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
          }
          if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
            const incomingStatus = String(params[4]);
            if (!effect) {
              effect = { status: incomingStatus, refundId: params[2] === null ? null : String(params[2]) };
              return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: effect.refundId }] };
            }
            if (["skipped", "failed"].includes(effect.status) && incomingStatus === "processing") {
              effect = { status: incomingStatus, refundId: effect.refundId ?? String(params[2]) };
              return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: effect.refundId }] };
            }
            return { rowCount: 0, rows: [] };
          }
          if (sql.includes("status = 'refund-requested'")) {
            effect = effect ? { ...effect, status: "refund-requested" } : effect;
            return { rowCount: effect ? 1 : 0, rows: [] };
          }
          return { rows: [] };
        }),
      };
      const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);
      const event = cancellationEvent({ orderId: "ord_1", reason });

      await handlers["ordering.order.cancelled"]?.(event);
      await handlers["ordering.order.cancelled"]?.(event);

      expect(effect).not.toBeNull();
      if (expectedRequestAmount === null) {
        expect(effect).toMatchObject({ status: "skipped", refundId: null });
        expect(issueRefund).not.toHaveBeenCalled();
      } else {
        expect(effect).toMatchObject({ status: "refund-requested" });
        expect(issueRefund).toHaveBeenCalledTimes(1);
        expect(issueRefund).toHaveBeenCalledWith(
          expect.objectContaining({
            orderIds: ["ord_1"],
            amount: expectedRequestAmount,
            capToRemainingRefundable: true,
          }),
          expect.objectContaining({ tenantId: "tnt_test" }),
        );
      }
    },
  );

  it("reuses a claimed refund id when a failed cancellation effect is retried", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "requested",
      refundId: "rfd_retry",
      version: 2,
      amount: "10.33",
    }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [paymentRow] };
        }
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return {
            rows: [
              { order_id: "ord_1", total_amount: "10.00", status: "cancelled" },
              { order_id: "ord_2", total_amount: "20.00", status: "pending-payment" },
            ],
          };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_retry" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["ordering.order.cancelled"]?.(cancellationEvent());

    expect(issueRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        refundId: "rfd_retry",
        paymentId: "pay_1",
      }),
      expect.objectContaining({ tenantId: "tnt_test" }),
    );
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("payments_order_cancellation_refund_effects.status IN ('skipped', 'failed')"),
      expect.arrayContaining(["ord_1", "pay_1", expect.any(String), "10.33", "processing"]),
    );
  });

  it.each([
    ["ordering.order.cancelled", cancellationEvent()],
    ["payments.payment-captured", paymentCapturedEvent()],
  ] as const)("derives the refund id from the cancelled order on %s", async (eventType, event) => {
    const issueRefund = vi.fn(async (params: { refundId: string }) => ({
      outcome: "requested",
      refundId: params.refundId,
      version: 2,
      amount: "10.33",
    }));
    const db = {
      // No effect row is ever found, so each delivery claims from scratch.
      query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
        if (sql.includes("FROM payments_payment_pages")) return { rows: [paymentRow] };
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: params[2] }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers[eventType]?.(event);
    await handlers[eventType]?.(event);

    expect(issueRefund.mock.calls.map(([params]) => params.refundId)).toEqual(["rfd_cancelled_1", "rfd_cancelled_1"]);
  });

  it("keeps the effect in progress with the reserved amount until the processor has the refund", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "reserved",
      refundId: "rfd_claimed",
      version: 2,
      amount: "9.50",
    }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [paymentRow] };
        }
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_claimed" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(handlers["ordering.order.cancelled"]?.(cancellationEvent())).resolves.toBeUndefined();

    const updates = db.query.mock.calls.filter(([sql]) =>
      String(sql).includes("UPDATE payments_order_cancellation_refund_effects"),
    );
    expect(updates).toHaveLength(1);
    const [sql, values] = updates[0] as unknown as [string, readonly unknown[]];
    // The effect records the amount that was reserved and stays claimed, so a redelivery cannot reserve again.
    expect(sql).toContain("requested_amount = $3");
    expect(sql).toContain("AND status = 'processing'");
    expect(sql.slice(0, sql.indexOf("WHERE"))).not.toContain("status =");
    expect(values.slice(0, 3)).toEqual(["ord_1", "rfd_claimed", "9.50"]);
  });

  it("fails the whole event when the refund cannot be reserved", async () => {
    const issueRefund = vi.fn(async () => {
      throw new Error("Only captured payments can be refunded.");
    });
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [paymentRow] };
        }
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_claimed" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(handlers["ordering.order.cancelled"]?.(cancellationEvent())).rejects.toThrow(
      "Only captured payments can be refunded.",
    );
    // Nothing is written after the claim: the claim rolls back with the event and is made again on redelivery.
    expect(
      db.query.mock.calls.some(([sql]) => String(sql).includes("UPDATE payments_order_cancellation_refund_effects")),
    ).toBe(false);
  });

  it("keeps the cancellation waiting when the payment is not ready for a refund yet", async () => {
    const notReady = new PaymentsDomainError("Payment is not captured yet.", "refund_payment_not_ready");
    const issueRefund = vi.fn(async () => {
      throw notReady;
    });
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [paymentRow] };
        }
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_claimed" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(handlers["ordering.order.cancelled"]?.(cancellationEvent())).resolves.toBeUndefined();

    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(keptWaiting(db)).toEqual([
      {
        key: "ord_1",
        events: [
          expect.objectContaining({
            type: "ordering.order.cancelled",
            reason: "payments-payment-projection has not caught up with this refund: Payment is not captured yet.",
          }),
        ],
      },
    ]);
  });

  it("does not ask for redelivery when the refund is invalid", async () => {
    const issueRefund = vi.fn(async () => {
      throw new PaymentsDomainError("Only captured payments can be refunded.");
    });
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [paymentRow] };
        }
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_claimed" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    const failure = await Promise.resolve(handlers["ordering.order.cancelled"]?.(cancellationEvent())).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(PaymentsDomainError);
    expect(isTransientProjectionError(failure)).toBe(false);
  });

  it("leaves a parked refund for an operator instead of failing the event", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "parked",
      refundId: "rfd_claimed",
      version: 2,
      amount: "9.50",
      reason: "Refund rfd_claimed is parked until an operator resumes it.",
    }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [paymentRow] };
        }
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_claimed" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(handlers["ordering.order.cancelled"]?.(cancellationEvent())).resolves.toBeUndefined();

    const updates = db.query.mock.calls.filter(([sql]) =>
      String(sql).includes("UPDATE payments_order_cancellation_refund_effects"),
    );
    expect(updates).toHaveLength(1);
    const [sql, values] = updates[0] as unknown as [string, readonly unknown[]];
    expect(sql).toContain("SET status = 'manual-review'");
    expect(sql).toContain("AND status = 'processing'");
    expect(values.slice(0, 4)).toEqual([
      "ord_1",
      "rfd_claimed",
      "9.50",
      "Refund rfd_claimed is parked until an operator resumes it.",
    ]);
  });

  it("skips the cancellation refund when the order has no remaining refundable amount", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "not-refundable",
      refundId: "rfd_claimed",
      reason: "Order has no remaining refundable amount.",
    }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [paymentRow] };
        }
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "10.00" }] };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_claimed" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["ordering.order.cancelled"]?.(cancellationEvent());

    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("status = 'skipped'"),
      expect.arrayContaining(["ord_1", "Order has no remaining refundable amount."]),
    );
  });

  async function failureOf(run: () => unknown) {
    return Promise.resolve()
      .then(run)
      .then(
        () => null,
        (error: unknown) => error,
      );
  }

  /** Whether a delivery wrote anything other than the events it keeps waiting. */
  const decidedAnEffect = (db: { query: { mock: { calls: unknown[][] } } }) =>
    db.query.mock.calls.some(([sql]) => /INSERT|UPDATE/.test(String(sql)) && !String(sql).includes("waiting_events"));

  it.each([
    ["has not been read", []],
    ["is read without its cancellation", [{ order_id: "ord_1", total_amount: "10.00", status: "pending-payment" }]],
  ])("keeps the cancellation waiting while the order %s", async (_state, orderInputs) => {
    const issueRefund = vi.fn();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) return { rows: [paymentRow] };
        if (sql.includes("FROM payments_order_inputs")) return { rows: orderInputs };
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(handlers["ordering.order.cancelled"]?.(cancellationEvent())).resolves.toBeUndefined();

    expect(keptWaiting(db)).toEqual([
      {
        key: "ord_1",
        events: [expect.objectContaining({ reason: expect.stringContaining("payments-order-input-projection") })],
      },
    ]);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(decidedAnEffect(db)).toBe(false);
  });

  /** A cancelled order with a payment that its payment page does not show as captured. */
  function paymentNotOnPage(captureRecorded: boolean) {
    const refunds = { issueRefund: vi.fn(), paymentCaptureIsRecorded: vi.fn(async () => captureRecorded) };
    const db = {
      query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
        if (sql.includes("FROM payments_payment_creation_reservations")) return { rows: [{ payment_id: "pay_1" }] };
        if (sql.includes("FROM payments_payment_pages")) return { rows: [] };
        if (sql.includes("FROM payments_order_inputs")) {
          return {
            rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled", buyer_account_id: "acc_buyer" }],
          };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: null }] };
        }
        return { rows: [] };
      }),
    };
    return { db, refunds, handlers: buildPaymentsOrderCancellationRefundEffectHandlers(db as never, refunds as never) };
  }

  it("keeps the cancellation waiting while a recorded capture is not on the payment page", async () => {
    const { db, refunds, handlers } = paymentNotOnPage(true);

    await expect(handlers["ordering.order.cancelled"]?.(cancellationEvent())).resolves.toBeUndefined();

    const [{ events }, ...others] = keptWaiting(db);
    expect(others).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({ reason: expect.stringContaining("payments-payment-projection") }),
    ]);
    expect(events[0]?.reason).toContain("pay_1");
    expect(refunds.paymentCaptureIsRecorded).toHaveBeenCalledWith("pay_1");
    expect(refunds.issueRefund).not.toHaveBeenCalled();
    expect(decidedAnEffect(db)).toBe(false);
    const lookup = db.query.mock.calls.find(([sql]) => sql.includes("FROM payments_payment_creation_reservations"));
    expect(lookup?.[1]).toEqual(["ord_1", "acc_buyer"]);
  });

  it("ends the cancellation without a refund when the order's payment was started and never captured", async () => {
    const { db, refunds, handlers } = paymentNotOnPage(false);

    await handlers["ordering.order.cancelled"]?.(cancellationEvent());

    expect(refunds.paymentCaptureIsRecorded).toHaveBeenCalledWith("pay_1");
    expect(refunds.issueRefund).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO payments_order_cancellation_refund_effects"),
      expect.arrayContaining(["ord_1", null, null, null, "skipped"]),
    );
  });

  it("refunds an order whose cancellation was already decided while the order is being read again", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 2, amount: "10.33" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("WHERE order_id = ANY($1::text[])")) return { rows: [{ order_id: "ord_1" }] };
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return {
            rows: [
              { order_id: "ord_1", total_amount: "10.00", status: "pending-payment", cancelled_at: null },
              { order_id: "ord_2", total_amount: "20.00", status: "pending-payment", cancelled_at: null },
            ],
          };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_reclaimed" }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["payments.payment-captured"]?.(paymentCapturedEvent());

    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith(
      expect.objectContaining({ refundId: "rfd_reclaimed", paymentId: "pay_1", orderIds: ["ord_1"], amount: "10.33" }),
      expect.objectContaining({ tenantId: "tnt_test" }),
    );
  });

  it("keeps the capture waiting when an order with a decided cancellation has not been read", async () => {
    const issueRefund = vi.fn();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("WHERE order_id = ANY($1::text[])")) return { rows: [{ order_id: "ord_1" }] };
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(handlers["payments.payment-captured"]?.(paymentCapturedEvent())).resolves.toBeUndefined();

    expect(keptWaiting(db)).toEqual([
      {
        key: "ord_1",
        events: [
          expect.objectContaining({
            type: "payments.payment-captured",
            reason: expect.stringContaining("payments-order-input-projection"),
          }),
        ],
      },
    ]);
    expect(issueRefund).not.toHaveBeenCalled();
    expect(decidedAnEffect(db)).toBe(false);
  });

  it.each([
    ["ordering.order.cancelled", () => cancellationEvent(), ["payments:order-refund-effect:ord_1"]],
    [
      "payments.payment-captured",
      () => paymentCapturedEvent({ orderIds: ["ord_2", "ord_1", "ord_2"] }),
      ["payments:order-refund-effect:ord_1", "payments:order-refund-effect:ord_2"],
    ],
  ] as const)("takes its turn on each order before %s reads anything about it", async (type, event, turns) => {
    const db = { query: vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] })) };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund: vi.fn() } as never);

    await failureOf(() => handlers[type]?.(event()));

    const calls = db.query.mock.calls.map(([sql, values]) => [sql, values?.[0]] as const);
    const taken = calls.slice(0, turns.length);
    expect(taken.every(([sql]) => sql === "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")).toBe(true);
    expect(taken.map(([, key]) => key)).toEqual(turns);
    expect(calls.slice(turns.length).some(([sql]) => sql.includes("pg_advisory_xact_lock"))).toBe(false);
    expect(calls.length).toBeGreaterThan(turns.length);
  });

  it("goes on to a payment's next cancelled order when the refund of one is parked", async () => {
    const issueRefund = vi.fn(async (params: { refundId: string; orderIds: readonly string[] }) =>
      params.orderIds[0] === "ord_1"
        ? {
            outcome: "parked",
            refundId: params.refundId,
            version: 2,
            amount: "10.33",
            reason: `Refund ${params.refundId} is parked until an operator resumes it.`,
          }
        : { outcome: "reserved", refundId: params.refundId, version: 1, amount: "20.66" },
    );
    const db = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("WHERE order_id = ANY($1)")) {
          return {
            rows: [
              { order_id: "ord_1", total_amount: "10.00", status: "cancelled" },
              { order_id: "ord_2", total_amount: "20.00", status: "cancelled" },
            ],
          };
        }
        if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
          return { rowCount: 1, rows: [{ order_id: values[0], refund_id: values[2] }] };
        }
        return { rows: [] };
      }),
    };
    const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(handlers["payments.payment-captured"]?.(paymentCapturedEvent())).resolves.toBeUndefined();

    expect(issueRefund.mock.calls.map(([params]) => params.orderIds)).toEqual([["ord_1"], ["ord_2"]]);
    const updates = db.query.mock.calls
      .filter(([sql]) => sql.includes("UPDATE payments_order_cancellation_refund_effects"))
      .map(([sql, values]) => [sql.includes("SET status = 'manual-review'"), values?.[0]]);
    expect(updates).toEqual([
      [true, "ord_1"],
      [false, "ord_2"],
    ]);
  });

  describe("a decision that waits on a read model", () => {
    const withId = (event: unknown, id: string) => ({ ...(event as object), id }) as never;
    type Db = { query: { mock: { calls: unknown[][] } } };
    /** The statements that keep or clear the events waiting on an effect. */
    const keeping = (db: Db) =>
      db.query.mock.calls
        .map(([sql, values]) => [String(sql), values as readonly unknown[]] as const)
        .filter(([sql]) => sql.includes("waiting_events") && /INSERT|UPDATE|DELETE/.test(sql));
    const waitingCancellation = {
      id: "evt_cancel_waits",
      type: "ordering.order.cancelled",
      data: { orderId: "ord_1", cancelledAt: "2026-04-02T00:02:00.000Z", reason: "buyer-cancelled" },
      tenantId: "tnt_test",
      audit: { performedByUserId: "usr_buyer", forAccountId: "acc_buyer" },
      trace: null,
      occurredAt: "2026-04-02T00:02:00.000Z",
      recordedAt: "2026-04-02T00:02:00.000Z",
      reason: "payments-order-input-projection has not applied the cancellation of order ord_1 yet.",
      since: "2026-04-02T00:02:05.000Z",
    };

    it("keeps the event on the order and ends normally", async () => {
      const issueRefund = vi.fn();
      const db = {
        query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
          if (sql.includes("FROM payments_payment_pages")) return { rows: [paymentRow] };
          return { rows: [] };
        }),
      };
      const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);
      const event = withId(cancellationEvent(), "evt_cancel_waits");

      await expect(handlers["ordering.order.cancelled"]?.(event)).resolves.toBeUndefined();

      const [[sql, values], ...others] = keeping(db);
      expect(others).toEqual([]);
      expect(sql).toContain("INSERT INTO payments_order_cancellation_refund_effects");
      expect(sql).toContain("'awaiting-source'");
      expect(values[0]).toBe("ord_1");
      expect(JSON.parse(String(values[1]))).toEqual([
        expect.objectContaining({
          id: "evt_cancel_waits",
          type: "ordering.order.cancelled",
          data: expect.objectContaining({ orderId: "ord_1" }),
          tenantId: "tnt_test",
          reason: expect.stringContaining("payments-order-input-projection"),
        }),
      ]);
      // The wait is never recorded as a decision that there is nothing to refund.
      expect(db.query.mock.calls.some(([, params]) => params?.includes("skipped"))).toBe(false);
      expect(issueRefund).not.toHaveBeenCalled();
    });

    it("decides a waiting event once its read model has caught up, and keeps nothing", async () => {
      const issueRefund = vi.fn(async () => ({ outcome: "reserved", refundId: "rfd_1", version: 1, amount: "10.33" }));
      const db = {
        query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
          if (sql.includes("SELECT waiting_events")) return { rows: [{ waiting_events: [waitingCancellation] }] };
          if (sql.includes("FROM payments_payment_pages")) return { rows: [paymentRow] };
          if (sql.includes("WHERE order_id = ANY($1)")) {
            return {
              rows: [
                { order_id: "ord_1", total_amount: "10.00", status: "cancelled" },
                { order_id: "ord_2", total_amount: "20.00", status: "paid" },
              ],
            };
          }
          if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
            return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_1" }] };
          }
          return { rows: [] };
        }),
      };
      const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

      await handlers["ordering.order.cancelled"]?.(withId(cancellationEvent(), "evt_cancel_waits"));

      expect(issueRefund).toHaveBeenCalledTimes(1);
      expect(issueRefund).toHaveBeenCalledWith(
        expect.objectContaining({ refundId: "rfd_1", paymentId: "pay_1", orderIds: ["ord_1"], amount: "10.33" }),
        expect.objectContaining({ tenantId: "tnt_test", audit: waitingCancellation.audit }),
      );
      const statements = keeping(db).map(([sql]) => sql);
      expect(statements.some((sql) => sql.includes("SET waiting_events = NULL"))).toBe(true);
      expect(statements.some((sql) => sql.includes("SET waiting_events = $2"))).toBe(false);
    });

    it("keeps a later event of the order behind one that still waits", async () => {
      const issueRefund = vi.fn();
      const db = {
        query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
          if (sql.includes("SELECT waiting_events")) return { rows: [{ waiting_events: [waitingCancellation] }] };
          if (sql.includes("WHERE order_id = ANY($1::text[])")) return { rows: [{ order_id: "ord_1" }] };
          return { rows: [] };
        }),
      };
      const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

      await expect(
        handlers["payments.payment-captured"]?.(
          withId(paymentCapturedEvent({ orderIds: ["ord_1"] }), "evt_capture_later"),
        ),
      ).resolves.toBeUndefined();

      const [[sql, values], ...others] = keeping(db);
      expect(others).toEqual([]);
      expect(sql).toContain("SET waiting_events = $2");
      expect(
        JSON.parse(String(values[1])).map((entry: { id: string; type: string }) => [entry.id, entry.type]),
      ).toEqual([
        ["evt_cancel_waits", "ordering.order.cancelled"],
        ["evt_capture_later", "payments.payment-captured"],
      ]);
      expect(issueRefund).not.toHaveBeenCalled();
    });

    it("goes on to a payment's other cancelled orders when one of them waits", async () => {
      const issueRefund = vi.fn(async (params: { refundId: string }) => ({
        outcome: "reserved",
        refundId: params.refundId,
        version: 1,
        amount: "20.99",
      }));
      const db = {
        query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
          // The first order's cancellation was decided before and the order is being read again.
          if (sql.includes("WHERE order_id = ANY($1::text[])")) return { rows: [{ order_id: "ord_1" }] };
          if (sql.includes("WHERE order_id = ANY($1)")) {
            return { rows: [{ order_id: "ord_2", total_amount: "20.00", status: "cancelled" }] };
          }
          if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects") && values[4] === "processing") {
            return { rowCount: 1, rows: [{ order_id: values[0], refund_id: values[2] }] };
          }
          return { rows: [] };
        }),
      };
      const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);
      const event = withId(paymentCapturedEvent(), "evt_capture_two_orders");

      await expect(handlers["payments.payment-captured"]?.(event)).resolves.toBeUndefined();

      const kept = keeping(db);
      expect(kept.map(([, values]) => values[0])).toEqual(["ord_1"]);
      expect(JSON.parse(String(kept[0]![1][1]))).toEqual([
        expect.objectContaining({ id: "evt_capture_two_orders", type: "payments.payment-captured" }),
      ]);
      // The second order was decided in the same delivery.
      expect(issueRefund.mock.calls.map(([params]) => (params as unknown as { orderIds: string[] }).orderIds)).toEqual([
        ["ord_2"],
      ]);
    });

    it("decides on delivery when the read model catches up between tries, and keeps nothing", async () => {
      const issueRefund = vi.fn(async () => ({ outcome: "reserved", refundId: "rfd_1", version: 1, amount: "10.33" }));
      let orderReads = 0;
      const db = {
        query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
          if (sql.includes("FROM payments_payment_pages")) return { rows: [paymentRow] };
          // The order is read with its cancellation from the third try on.
          if (sql.includes("WHERE order_id = ANY($1)")) {
            orderReads += 1;
            return {
              rows: orderReads < 3 ? [] : [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }],
            };
          }
          if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
            return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_1" }] };
          }
          return { rows: [] };
        }),
      };
      const handlers = buildHandlers(db as never, { issueRefund } as never, { retryDelaysMs: [0, 0, 0] });

      await expect(
        handlers["ordering.order.cancelled"]?.(withId(cancellationEvent(), "evt_cancel_waits")),
      ).resolves.toBeUndefined();

      expect(issueRefund).toHaveBeenCalledTimes(1);
      expect(keeping(db)).toEqual([]);
    });

    it("keeps the events that follow a wait in vain at once, without trying them again", async () => {
      const refunds = { issueRefund: vi.fn() };
      let orderReads = 0;
      const db = {
        query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
          if (sql.includes("FROM payments_payment_pages")) return { rows: [paymentRow] };
          if (sql.includes("WHERE order_id = ANY($1)")) orderReads += 1;
          return { rows: [] };
        }),
      };
      const handlers = buildHandlers(db as never, refunds as never, { retryDelaysMs: [0, 0] });
      const cancelled = (orderId: string) => withId(cancellationEvent({ orderId }), `evt_cancel_${orderId}`);

      await handlers["ordering.order.cancelled"]?.(cancelled("ord_1"));
      expect(orderReads).toBe(3);

      await handlers["ordering.order.cancelled"]?.(cancelled("ord_2"));
      expect(orderReads).toBe(4);
      expect(keeping(db).map(([, values]) => values[0])).toEqual(["ord_1", "ord_2"]);
    });

    it("keeps a waiting event whose refund cannot be reserved, with the reason, instead of failing the delivery", async () => {
      const issueRefund = vi.fn(async () => {
        throw new PaymentsDomainError("Only captured payments can be refunded.");
      });
      const db = {
        query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
          if (sql.includes("SELECT waiting_events")) return { rows: [{ waiting_events: [waitingCancellation] }] };
          if (sql.includes("FROM payments_payment_pages")) return { rows: [paymentRow] };
          if (sql.includes("WHERE order_id = ANY($1)")) {
            return { rows: [{ order_id: "ord_1", total_amount: "10.00", status: "cancelled" }] };
          }
          if (sql.includes("INSERT INTO payments_order_cancellation_refund_effects")) {
            return { rowCount: 1, rows: [{ order_id: "ord_1", refund_id: "rfd_1" }] };
          }
          return { rows: [] };
        }),
      };
      const handlers = buildPaymentsOrderCancellationRefundEffectHandlers(db as never, { issueRefund } as never);

      await expect(
        handlers["ordering.order.cancelled"]?.(withId(cancellationEvent(), "evt_cancel_waits")),
      ).resolves.toBeUndefined();

      const [[sql, values]] = keeping(db);
      expect(sql).toContain("SET waiting_events = $2");
      expect(JSON.parse(String(values[1]))).toEqual([
        expect.objectContaining({
          id: "evt_cancel_waits",
          since: waitingCancellation.since,
          reason: "The refund could not be reserved: Only captured payments can be refunded.",
        }),
      ]);
      // The half-made decision is undone before the event is kept.
      const statements = db.query.mock.calls.map(([statement]) => String(statement));
      expect(statements.indexOf("ROLLBACK TO SAVEPOINT refund_effect_decision")).toBeGreaterThan(
        statements.findIndex((statement) =>
          statement.includes("INSERT INTO payments_order_cancellation_refund_effects"),
        ),
      );
    });
  });
});
