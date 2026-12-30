import { describe, expect, it, vi } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { PaymentsDomainError } from "../../../../support/runtime-support/common";
import { buildPaymentsSupportRefundEffectHandlers as buildHandlers } from "./support-refund-effect-projection";

/** The handlers as these tests run them: a decision that waits is kept without pausing between tries. */
const buildPaymentsSupportRefundEffectHandlers = (...[db, refunds]: Parameters<typeof buildHandlers>) =>
  buildHandlers(db, refunds, { retryDelaysMs: [] });

function baseEvent() {
  return {
    tenantId: "tnt_test",
    streamId: "support.support-request-sup_01ABC",
    streamVersion: 3,
    eventId: "evt_1",
    globalPosition: "1",
    timing: {
      occurredAt: "2026-05-31T14:00:00.000Z",
      recordedAt: "2026-05-31T14:00:00.000Z",
    },
    audit: {
      performedByUserId: "usr_test",
      forAccountId: "acc_buyer",
    },
    trace: null,
  };
}

describe("payments support refund effect projection", () => {
  async function resolveMoney(requested: string, total: string, cap: string | null, refunded: string) {
    const issueRefund = vi.fn(async (_input: { amount: string }) => ({
      outcome: "requested",
      refundId: "rfd_synthetic_ac6",
      version: 1,
    }));
    const db = {
      query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
        if (sql.includes("FROM payments_payment_pages"))
          return {
            rows: [
              {
                payment_id: "pay_synthetic_ac6",
                order_refund_caps: cap === null ? [] : [{ orderId: "ord_synthetic_ac6", amount: cap }],
                order_refunded_amounts: [{ orderId: "ord_synthetic_ac6", amount: refunded }],
              },
            ],
          };
        if (sql.includes("FROM payments_order_inputs")) return { rows: [{ total_amount: total }] };
        if (sql.includes("INSERT INTO payments_support_refund_effects"))
          return {
            rowCount: 1,
            rows: [{ support_request_id: "sup_synthetic_ac6", refund_id: "rfd_synthetic_ac6" }],
          };
        return { rows: [], rowCount: 0 };
      }),
    };
    const invoke = () =>
      buildPaymentsSupportRefundEffectHandlers(db, { issueRefund } as never)["support.support-request.resolved"]!({
        ...baseEvent(),
        data: {
          supportRequestId: "sup_synthetic_ac6",
          orderId: "ord_synthetic_ac6",
          resolution: {
            resolutionType: "partial-refund",
            refundAmount: requested,
            resolvedAt: "2026-05-31T14:00:00.000Z",
          },
        },
      } as never);
    return { db, issueRefund, invoke };
  }

  it("support refund effect projection minimum and comparison replacements are value identical", async () => {
    for (const [requested, total, cap, refunded, expected] of [
      ["12.99", "100.00", "100.00", "99.00", "1.00"],
      ["01.00", "2.00", "2.00", "0.00", "1.00"],
      // The refund cap includes the checkout fee, which the order total does not.
      ["2.00", "1.00", "2.00", "0.00", "2.00"],
      ["2.00", "1.00", null, "0.00", "1.00"],
      ["1.00", "2.00", "2.00", "0.00", "1.00"],
      ["9999999999.99", "9999999999.99", "9999999999.99", "9999999999.98", "0.01"],
    ] as const) {
      const { db, issueRefund, invoke } = await resolveMoney(requested, total, cap, refunded);
      await invoke();
      const insert = db.query.mock.calls.find(([sql]) => sql.includes("INSERT INTO payments_support_refund_effects"));
      expect.soft(insert![1]![6]).toBe(expected);
      expect.soft(issueRefund.mock.calls[0]![0].amount).toBe(expected);
    }
    const negative = await resolveMoney("-1.00", "2.00", "2.00", "0.00");
    await expect(negative.invoke()).rejects.toThrow();
    expect(negative.issueRefund).not.toHaveBeenCalled();
  });

  it("payments money consolidation applies the ruled rejection behavior per module class", async () => {
    for (const amount of ["1.001", "-1.00", "10000000000.00", "", "not-money", "1e2", "+1.00"]) {
      for (const inputs of [
        [amount, "2.00", "2.00", "0.00"],
        ["1.00", amount, null, "0.00"],
        ["1.00", "2.00", amount, "0.00"],
        ["1.00", "2.00", "2.00", amount],
      ] as const) {
        const { db, issueRefund, invoke } = await resolveMoney(inputs[0], inputs[1], inputs[2], inputs[3]);
        await expect(invoke()).rejects.toThrow();
        expect(issueRefund).not.toHaveBeenCalled();
        expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE/.test(sql))).toBe(false);
      }
    }
    for (const [cents, expected] of [
      [null, "0.00"],
      [0, "0.00"],
      [1299, "12.99"],
      [999999999999, "9999999999.99"],
    ] as const) {
      const db = { query: vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] })) };
      await buildPaymentsSupportRefundEffectHandlers(db, {} as never)["fulfillment.return-shipment.label-ready.v1"]!({
        ...baseEvent(),
        data: { returnShipmentId: "rsh_synthetic_money", postageAmountCents: cents },
      } as never);
      expect(db.query.mock.calls.at(-1)![1]).toContain(expected);
    }
    for (const cents of [-1, 12.5, Number.MAX_SAFE_INTEGER + 1, 1000000000000, NaN, Infinity, -Infinity]) {
      const db = { query: vi.fn(async () => ({ rows: [] })) };
      await expect(
        buildPaymentsSupportRefundEffectHandlers(db, {} as never)["fulfillment.return-shipment.label-ready.v1"]!({
          ...baseEvent(),
          data: { returnShipmentId: "rsh_synthetic_money", postageAmountCents: cents },
        } as never),
      ).rejects.toThrow();
      expect(db.query).not.toHaveBeenCalled();
    }
  });

  it("records a concrete support refund effect id for launch evidence", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 1, amount: "12.00" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        if (sql.includes("INSERT INTO payments_support_refund_effects")) {
          return { rowCount: 1, rows: [{ support_request_id: "sup_01ABC", refund_id: "rfd_support" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.resolved"]?.({
      ...baseEvent(),
      type: "support.support-request.resolved",
      data: {
        supportRequestId: "sup_01ABC",
        orderId: "ord_1",
        resolution: {
          resolutionType: "partial-refund",
          refundAmount: "1.00",
          summary: "Controlled support refund.",
          resolvedAt: "2026-05-31T14:00:00.000Z",
        },
      },
    } as never);

    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("refund_effect_id"), [
      "sup_01ABC",
      "sre_01ABC",
      "ord_1",
      "pay_1",
      expect.any(String),
      "partial-refund",
      "1.00",
      "2026-05-31T14:00:00.000Z",
    ]);
    expect(issueRefund).toHaveBeenCalledWith(
      expect.objectContaining({ refundId: "rfd_support", paymentId: "pay_1", amount: "1.00" }),
      expect.objectContaining({ tenantId: "tnt_test" }),
    );
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("status = 'refund-requested'"),
      expect.arrayContaining(["sup_01ABC", "pay_1", "rfd_1"]),
    );
  });

  it("issues a full-refund immediately at resolution time, unchanged by the return-for-refund gate", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 1, amount: "12.00" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        if (sql.includes("INSERT INTO payments_support_refund_effects")) {
          return { rowCount: 1, rows: [{ support_request_id: "sup_01ABC", refund_id: "rfd_support" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.resolved"]?.({
      ...baseEvent(),
      type: "support.support-request.resolved",
      data: {
        supportRequestId: "sup_01ABC",
        orderId: "ord_1",
        resolution: {
          resolutionType: "full-refund",
          refundAmount: null,
          summary: "Immediate resolution.",
          resolvedAt: "2026-05-31T14:00:00.000Z",
        },
      },
    } as never);

    expect(issueRefund).toHaveBeenCalledTimes(1);
    expect(issueRefund).toHaveBeenCalledWith(
      expect.objectContaining({ capToRemainingRefundable: true }),
      expect.anything(),
    );
    const insertCall = db.query.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO payments_support_refund_effects"),
    );
    expect(insertCall?.[0]).not.toContain("awaiting-return");
  });

  it.each([
    [
      "support.support-request.resolved",
      {
        resolution: {
          resolutionType: "partial-refund",
          refundAmount: "5.00",
          summary: "Partial refund.",
          resolvedAt: "2026-05-31T14:00:00.000Z",
        },
      },
    ],
    ["support.support-request.return-refund-released", { releasedAt: "2026-06-06T00:00:00.000Z" }],
  ])("derives the refund id from the support request on %s", async (type, data) => {
    const issueRefund = vi.fn(async (params: { refundId: string }) => ({
      outcome: "requested",
      refundId: params.refundId,
      version: 1,
      amount: "5.00",
    }));
    const db = {
      // The effect row never holds an earlier refund id.
      query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
        if (sql.includes("SELECT requested_amount")) {
          return { rows: [{ requested_amount: "5.00", return_shipping_deduction_amount: "0.00" }] };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1", order_refund_caps: [], order_refunded_amounts: [] }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        if (sql.includes("INSERT INTO payments_support_refund_effects")) {
          return { rowCount: 1, rows: [{ support_request_id: "sup_01ABC", refund_id: params[4] }] };
        }
        if (sql.includes("SET refund_id = COALESCE(refund_id, $2)")) {
          return { rowCount: 1, rows: [{ refund_id: params[1] }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);
    const event = { ...baseEvent(), type, data: { supportRequestId: "sup_01ABC", orderId: "ord_1", ...data } } as never;

    await handlers[type]?.(event);
    await handlers[type]?.(event);

    expect(issueRefund.mock.calls.map(([params]) => params.refundId)).toEqual([
      "rfd_support_01ABC",
      "rfd_support_01ABC",
    ]);
  });

  it("does not issue a support refund for a cancel-order resolution (handled by order cancellation)", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 1, amount: "12.00" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.resolved"]?.({
      ...baseEvent(),
      type: "support.support-request.resolved",
      data: {
        supportRequestId: "sup_01ABC",
        orderId: "ord_1",
        resolution: {
          resolutionType: "cancel-order",
          refundAmount: null,
          summary: "Buyer cancellation.",
          resolvedAt: "2026-05-31T14:00:00.000Z",
        },
      },
    } as never);

    expect(issueRefund).not.toHaveBeenCalled();
    const insertCall = db.query.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO payments_support_refund_effects"),
    );
    expect(insertCall).toBeUndefined();
  });

  it("gates a return-for-refund resolution: records a pending-return effect without issuing a refund", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 1, amount: "12.00" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1" }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.resolved"]?.({
      ...baseEvent(),
      type: "support.support-request.resolved",
      data: {
        supportRequestId: "sup_01ABC",
        orderId: "ord_1",
        resolution: {
          resolutionType: "return-for-refund",
          refundAmount: null,
          summary: "Seller accepted the return.",
          resolvedAt: "2026-05-31T14:00:00.000Z",
        },
      },
    } as never);

    expect(issueRefund).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledWith(
      expect.stringMatching(/INSERT INTO payments_support_refund_effects[\s\S]*'awaiting-return'/),
      ["sup_01ABC", "sre_01ABC", "ord_1", "pay_1", "12.00", "2026-05-31T14:00:00.000Z"],
    );
  });

  it("moves the pending effect to return-received when the return is recorded as delivered", async () => {
    const db = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund: vi.fn() } as never);

    await handlers["support.support-request.return-delivered"]?.({
      ...baseEvent(),
      type: "support.support-request.return-delivered",
      data: {
        supportRequestId: "sup_01ABC",
        deliveredAt: "2026-06-01T00:00:00.000Z",
        returnRefundReleaseDueAt: "2026-06-06T00:00:00.000Z",
      },
    } as never);

    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("status = 'return-received'"), [
      "sup_01ABC",
      "2026-06-01T00:00:00.000Z",
      "2026-06-06T00:00:00.000Z",
    ]);
  });

  it("moves the pending effect to return-condition-disputed when the seller disputes within the window", async () => {
    const db = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund: vi.fn() } as never);

    await handlers["support.support-request.return-condition-disputed"]?.({
      ...baseEvent(),
      type: "support.support-request.return-condition-disputed",
      data: {
        supportRequestId: "sup_01ABC",
        disputedAt: "2026-06-02T00:00:00.000Z",
      },
    } as never);

    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("status = 'return-condition-disputed'"), [
      "sup_01ABC",
      "2026-06-02T00:00:00.000Z",
    ]);
  });

  it("issues the refund when the return refund releases, re-deriving the amount against live payment state", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 1, amount: "12.00" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT requested_amount")) {
          return {
            rows: [
              {
                requested_amount: "12.00",
                return_shipping_deduction_amount: "2.75",
                resolution_type: "return-for-refund",
              },
            ],
          };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return {
            rows: [{ payment_id: "pay_1", order_refund_caps: [], order_refunded_amounts: [] }],
          };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        if (sql.includes("UPDATE payments_support_refund_effects") && sql.includes("status = 'processing'")) {
          return { rowCount: 1, rows: [{ refund_id: "rfd_claim" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.return-refund-released"]?.({
      ...baseEvent(),
      type: "support.support-request.return-refund-released",
      data: {
        supportRequestId: "sup_01ABC",
        orderId: "ord_1",
        releasedAt: "2026-06-06T00:00:00.000Z",
      },
    } as never);

    expect(issueRefund).toHaveBeenCalledWith(
      expect.objectContaining({ refundId: "rfd_claim", paymentId: "pay_1", amount: "9.25" }),
      expect.objectContaining({ tenantId: "tnt_test" }),
    );
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("status = 'refund-requested'"),
      expect.arrayContaining(["sup_01ABC", "pay_1", "rfd_1"]),
    );
  });

  it("AC2 skips a return refund when shipping deduction exceeds the released amount", async () => {
    const issueRefund = vi.fn();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT requested_amount")) {
          return {
            rows: [
              {
                requested_amount: "5.00",
                return_shipping_deduction_amount: "7.50",
                resolution_type: "return-for-refund",
              },
            ],
          };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return {
            rows: [{ payment_id: "pay_1", order_refund_caps: [], order_refunded_amounts: [] }],
          };
        }
        if (sql.includes("FROM payments_order_inputs")) return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.return-refund-released"]?.({
      ...baseEvent(),
      type: "support.support-request.return-refund-released",
      data: {
        supportRequestId: "sup_01ABC",
        orderId: "ord_1",
        releasedAt: "2026-06-06T00:00:00.000Z",
      },
    } as never);

    expect(issueRefund).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("status = 'skipped'"), [
      "sup_01ABC",
      "Order had no remaining refundable amount when the return refund released.",
      "2026-06-06T00:00:00.000Z",
    ]);
  });

  it("records actual buyer-paid return postage as the pending refund deduction and clears it after a refunding void", async () => {
    const db = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund: vi.fn() } as never);

    await handlers["fulfillment.return-shipment.requested.v2"]?.({
      ...baseEvent(),
      type: "fulfillment.return-shipment.requested.v2",
      data: {
        returnShipmentId: "rsh_01ABC",
        supportRequestId: "sup_01ABC",
        costPayer: "buyer",
        requestedAt: "2026-05-31T14:01:00.000Z",
      },
    } as never);
    await handlers["fulfillment.return-shipment.label-ready.v1"]?.({
      ...baseEvent(),
      type: "fulfillment.return-shipment.label-ready.v1",
      data: {
        returnShipmentId: "rsh_01ABC",
        postageAmountCents: 275,
        postageCurrency: "usd",
        readyAt: "2026-05-31T14:02:00.000Z",
      },
    } as never);
    await handlers["fulfillment.return-shipment.label-voided.v1"]?.({
      ...baseEvent(),
      type: "fulfillment.return-shipment.label-voided.v1",
      data: {
        returnShipmentId: "rsh_01ABC",
        refundStatus: "refunded",
        voidedAt: "2026-05-31T14:03:00.000Z",
      },
    } as never);

    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("payments_return_label_sources"), [
      "rsh_01ABC",
      "sup_01ABC",
      "buyer",
      "2026-05-31T14:01:00.000Z",
    ]);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("return_shipping_deduction_amount = $2"), [
      "rsh_01ABC",
      "2.75",
      "usd",
      "2026-05-31T14:02:00.000Z",
    ]);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("return_shipping_deduction_amount = 0"), [
      "rsh_01ABC",
      "2026-05-31T14:03:00.000Z",
    ]);
  });

  it("skips the return refund release when nothing is pending (idempotent replay)", async () => {
    const issueRefund = vi.fn(async () => ({ outcome: "requested", refundId: "rfd_1", version: 1, amount: "12.00" }));
    const db = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.return-refund-released"]?.({
      ...baseEvent(),
      type: "support.support-request.return-refund-released",
      data: {
        supportRequestId: "sup_01ABC",
        orderId: "ord_1",
        releasedAt: "2026-06-06T00:00:00.000Z",
      },
    } as never);

    expect(issueRefund).not.toHaveBeenCalled();
  });

  function platformCoverageReleasedFact(
    overrides: Partial<{
      coverageId: string | null;
      refundAmount: string;
      allocation: Record<string, unknown>;
    }> = {},
  ) {
    return {
      ...baseEvent(),
      type: "support.support-request.refund-released.v1",
      data: {
        factSchemaVersion: 1,
        supportRequestId: "sup_01ABC",
        remedyId: "rmd_01ABC",
        idempotencyKey: "idem_release_1",
        causationId: "fct_trigger",
        policyVersion: "policy_1",
        occurredAt: "2026-06-06T00:00:00.000Z",
        coverageId: overrides.coverageId === undefined ? "cov_1" : overrides.coverageId,
        refundAmount: overrides.refundAmount ?? "12.00",
        currencyCode: "usd",
        allocation: overrides.allocation ?? {
          sellerFundedAmount: "0.00",
          platformFundedAmount: "12.00",
          currencyCode: "usd",
          fundingKind: "platform-funded",
        },
        refundTrigger: "immediate",
      },
    };
  }

  it("rejects negative captured operands in refund-released.v1 after validating the remedy fact", async () => {
    for (const field of ["cap", "refunded"] as const) {
      const issueRefund = vi.fn();
      const db = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("SELECT order_id, payment_id, status"))
            return { rows: [{ order_id: "ord_1", payment_id: "pay_1", status: "awaiting-return" }] };
          if (sql.includes("FROM payments_payment_pages"))
            return {
              rows: [
                {
                  payment_id: "pay_1",
                  order_refund_caps: [{ orderId: "ord_1", amount: field === "cap" ? "-1.00" : "12.00" }],
                  order_refunded_amounts: [{ orderId: "ord_1", amount: field === "refunded" ? "-1.00" : "0.00" }],
                },
              ],
            };
          if (sql.includes("FROM payments_order_inputs")) return { rows: [{ total_amount: "12.00" }] };
          return { rows: [], rowCount: 0 };
        }),
      };
      await expect(
        buildPaymentsSupportRefundEffectHandlers(db, { issueRefund } as never)[
          "support.support-request.refund-released.v1"
        ]!(platformCoverageReleasedFact() as never),
      ).rejects.toThrow();
      expect(db.query.mock.calls.some(([sql]) => sql.includes("FROM payments_order_inputs"))).toBe(true);
      expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE/.test(sql))).toBe(false);
      expect(issueRefund).not.toHaveBeenCalled();
    }
  });

  it("rejects negative pending and shipping operands in return-refund-released before any money write", async () => {
    for (const field of ["requested", "cap", "refunded", "shipping"] as const) {
      const issueRefund = vi.fn();
      const db = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("SELECT requested_amount::text"))
            return {
              rows: [
                {
                  requested_amount: field === "requested" ? "-1.00" : "12.00",
                  return_shipping_deduction_amount: field === "shipping" ? "-1.00" : "0.00",
                  resolution_type: "return-and-refund",
                },
              ],
            };
          if (sql.includes("FROM payments_payment_pages"))
            return {
              rows: [
                {
                  payment_id: "pay_1",
                  order_refund_caps: [{ orderId: "ord_1", amount: field === "cap" ? "-1.00" : "12.00" }],
                  order_refunded_amounts: [{ orderId: "ord_1", amount: field === "refunded" ? "-1.00" : "0.00" }],
                },
              ],
            };
          if (sql.includes("FROM payments_order_inputs")) return { rows: [{ total_amount: "12.00" }] };
          return { rows: [], rowCount: 0 };
        }),
      };
      await expect(
        buildPaymentsSupportRefundEffectHandlers(db, { issueRefund } as never)[
          "support.support-request.return-refund-released"
        ]!({
          ...baseEvent(),
          data: { supportRequestId: "sup_01ABC", orderId: "ord_1", releasedAt: "2026-10-04T12:00:00.000Z" },
        } as never),
      ).rejects.toThrow();
      expect(db.query.mock.calls.some(([sql]) => sql.includes("FROM payments_order_inputs"))).toBe(true);
      expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE/.test(sql))).toBe(false);
      expect(issueRefund).not.toHaveBeenCalled();
    }
  });

  it("executes a platform-coverage remedy refund carrying remedy and allocation causation", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "requested",
      refundId: "rfd_final",
      version: 1,
      amount: "12.00",
    }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT order_id, payment_id, status")) {
          return { rows: [{ order_id: "ord_1", payment_id: "pay_1", status: "awaiting-return" }] };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1", order_refund_caps: [], order_refunded_amounts: [] }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        if (sql.includes("status = 'processing'")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", payment_id: "pay_1", refund_id: "rfd_01ABC" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.refund-released.v1"]?.(platformCoverageReleasedFact() as never);

    expect(issueRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        refundId: "rfd_01ABC",
        paymentId: "pay_1",
        amount: "12.00",
        causation: expect.objectContaining({
          remedyId: "rmd_01ABC",
          coverageId: "cov_1",
          refundTrigger: "immediate",
          refundTriggerEvidenceRef: "fct_trigger",
          allocation: expect.objectContaining({ fundingKind: "platform-funded", platformFundedAmount: "12.00" }),
        }),
      }),
      expect.objectContaining({ tenantId: "tnt_test" }),
    );
  });

  it("rejects a platform-funded release that lacks the approved coverage reference", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "requested",
      refundId: "rfd_final",
      version: 1,
      amount: "12.00",
    }));
    const db = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(
      handlers["support.support-request.refund-released.v1"]?.(
        platformCoverageReleasedFact({ coverageId: null }) as never,
      ),
    ).rejects.toThrow("A platform-funded remedy fact requires a coverageId.");
    expect(issueRefund).not.toHaveBeenCalled();
  });

  it("routes a remedy release to manual review when the authorized amount exceeds the remaining refundable balance", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "requested",
      refundId: "rfd_final",
      version: 1,
      amount: "12.00",
    }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT order_id, payment_id, status")) {
          return { rows: [{ order_id: "ord_1", payment_id: "pay_1", status: "awaiting-return" }] };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return {
            rows: [
              {
                payment_id: "pay_1",
                order_refund_caps: [],
                order_refunded_amounts: [{ orderId: "ord_1", amount: "7.00" }],
              },
            ],
          };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.refund-released.v1"]?.(platformCoverageReleasedFact() as never);

    expect(issueRefund).not.toHaveBeenCalled();
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining("status = 'manual-review'"),
      expect.arrayContaining(["sup_01ABC"]),
    );
  });

  it("no-ops a remedy release replay once the refund is already processing", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "requested",
      refundId: "rfd_final",
      version: 1,
      amount: "12.00",
    }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT order_id, payment_id, status")) {
          return {
            rows: [{ order_id: "ord_1", payment_id: "pay_1", status: "processing", refund_id: "rfd_01ABC" }],
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.refund-released.v1"]?.(platformCoverageReleasedFact() as never);

    expect(issueRefund).not.toHaveBeenCalled();
    expect(db.query.mock.calls.some(([sql]) => /INSERT|UPDATE/.test(sql))).toBe(false);
  });

  it.each([
    ["reserved", "processing"],
    ["requested", "refund-requested"],
  ] as const)("leaves a %s remedy refund %s with the amount that was reserved", async (outcome, status) => {
    const issueRefund = vi.fn(async () => ({ outcome, refundId: "rfd_01ABC", version: 1, amount: "11.25" }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT order_id, payment_id, status")) {
          return { rows: [{ order_id: "ord_1", payment_id: "pay_1", status: "awaiting-return" }] };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1", order_refund_caps: [], order_refunded_amounts: [] }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        if (sql.includes("status = 'processing',")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", payment_id: "pay_1", refund_id: "rfd_01ABC" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.refund-released.v1"]?.(platformCoverageReleasedFact() as never);

    const writes = db.query.mock.calls
      .map((call) => call as unknown as [string, readonly unknown[]])
      .filter(([sql]) => sql.includes("requested_amount = $4"));
    expect(writes).toHaveLength(1);
    const [sql, values] = writes[0]!;
    expect(values.slice(0, 4)).toEqual(["sup_01ABC", "pay_1", "rfd_01ABC", "11.25"]);
    expect(sql.includes("status = 'refund-requested'")).toBe(status === "refund-requested");
    // A refund that is only reserved keeps its claim, so a redelivery cannot reserve it again.
    expect(sql.includes("AND status = 'processing'")).toBe(status === "processing");
  });

  it("fails the whole event when a remedy refund cannot be reserved", async () => {
    const issueRefund = vi.fn(async () => {
      throw new Error("Refund amount cannot exceed the remaining refundable payment amount.");
    });
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT order_id, payment_id, status")) {
          return { rows: [{ order_id: "ord_1", payment_id: "pay_1", status: "awaiting-return" }] };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1", order_refund_caps: [], order_refunded_amounts: [] }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        if (sql.includes("status = 'processing',")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", payment_id: "pay_1", refund_id: "rfd_01ABC" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(
      handlers["support.support-request.refund-released.v1"]?.(platformCoverageReleasedFact() as never),
    ).rejects.toThrow("Refund amount cannot exceed the remaining refundable payment amount.");
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes("requested_amount = $4"))).toBe(false);
    expect(db.query.mock.calls.some(([sql]) => String(sql).includes("attempts"))).toBe(false);
  });

  it("keeps a remedy release waiting when the payment is not ready for its refund yet", async () => {
    const notReady = new PaymentsDomainError("Payment not found.", "refund_payment_not_ready");
    const issueRefund = vi.fn(async () => {
      throw notReady;
    });
    const db = {
      query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
        if (sql.includes("SELECT waiting_events")) return { rows: [{ waiting_events: null }], rowCount: 1 };
        if (sql.includes("SELECT order_id, payment_id, status")) {
          return { rows: [{ order_id: "ord_1", payment_id: "pay_1", status: "awaiting-return" }] };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1", order_refund_caps: [], order_refunded_amounts: [] }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        if (sql.includes("status = 'processing',")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", payment_id: "pay_1", refund_id: "rfd_01ABC" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await expect(
      handlers["support.support-request.refund-released.v1"]?.(platformCoverageReleasedFact() as never),
    ).resolves.toBeUndefined();

    expect(issueRefund).toHaveBeenCalledTimes(1);
    const kept = db.query.mock.calls.filter(([sql]) => sql.includes("SET waiting_events = $2"));
    expect(kept).toHaveLength(1);
    expect(JSON.parse(String(kept[0]![1]![1]))).toEqual([
      expect.objectContaining({
        type: "support.support-request.refund-released.v1",
        reason: "payments-payment-projection has not caught up with this refund: Payment not found.",
      }),
    ]);
  });

  it("leaves a parked remedy refund for an operator instead of failing the event", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "parked",
      refundId: "rfd_01ABC",
      version: 2,
      amount: "11.25",
      reason: "Refund rfd_01ABC is parked until an operator resumes it.",
    }));
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT order_id, payment_id, status")) {
          return { rows: [{ order_id: "ord_1", payment_id: "pay_1", status: "awaiting-return" }] };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return { rows: [{ payment_id: "pay_1", order_refund_caps: [], order_refunded_amounts: [] }] };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return { rows: [{ order_id: "ord_1", total_amount: "12.00" }] };
        }
        if (sql.includes("status = 'processing',")) {
          return { rowCount: 1, rows: [{ order_id: "ord_1", payment_id: "pay_1", refund_id: "rfd_01ABC" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.refund-released.v1"]?.(platformCoverageReleasedFact() as never);

    const writes = db.query.mock.calls
      .map((call) => call as unknown as [string, readonly unknown[]])
      .filter(([sql]) => sql.includes("requested_amount = $4"));
    expect(writes).toHaveLength(1);
    const [sql, values] = writes[0]!;
    expect(sql).toContain("SET status = 'manual-review'");
    expect(sql).toContain("AND status = 'processing'");
    expect(values.slice(0, 5)).toEqual([
      "sup_01ABC",
      "pay_1",
      "rfd_01ABC",
      "11.25",
      "Refund rfd_01ABC is parked until an operator resumes it.",
    ]);
  });

  it("no-ops a remedy release with no captured-payment-backed effect registered", async () => {
    const issueRefund = vi.fn(async () => ({
      outcome: "requested",
      refundId: "rfd_final",
      version: 1,
      amount: "12.00",
    }));
    const db = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };
    const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, { issueRefund } as never);

    await handlers["support.support-request.refund-released.v1"]?.(platformCoverageReleasedFact() as never);

    expect(issueRefund).not.toHaveBeenCalled();
  });

  const supportEvents = {
    resolved: () => ({
      ...baseEvent(),
      type: "support.support-request.resolved",
      data: {
        supportRequestId: "sup_01ABC",
        orderId: "ord_1",
        resolution: {
          resolutionType: "full-refund",
          refundAmount: null,
          summary: "Immediate resolution.",
          resolvedAt: "2026-05-31T14:00:00.000Z",
        },
      },
    }),
    "return-refund-released": () => ({
      ...baseEvent(),
      type: "support.support-request.return-refund-released",
      data: { supportRequestId: "sup_01ABC", orderId: "ord_1", releasedAt: "2026-06-06T00:00:00.000Z" },
    }),
    "refund-released.v1": () => platformCoverageReleasedFact(),
  } as const;

  /** A support effect that is ready for each kind of event, with the reads of the order's payment as given. */
  function supportReads(reads: Readonly<{ capturedOnPage: boolean; orderRead: boolean; effectRecorded?: boolean }>) {
    return {
      query: vi.fn(async (sql: string, _values?: readonly unknown[]) => {
        if (sql.includes("SELECT waiting_events")) {
          return reads.effectRecorded === false
            ? { rows: [], rowCount: 0 }
            : { rows: [{ waiting_events: null as readonly unknown[] | null }], rowCount: 1 };
        }
        if (sql.includes("SELECT requested_amount")) {
          return {
            rows: [
              {
                requested_amount: "12.00",
                return_shipping_deduction_amount: "0.00",
                resolution_type: "return-for-refund",
              },
            ],
          };
        }
        if (sql.includes("SELECT order_id, payment_id, status")) {
          return { rows: [{ order_id: "ord_1", payment_id: "pay_1", status: "awaiting-return" }] };
        }
        if (sql.includes("FROM payments_payment_creation_reservations")) {
          return { rows: reads.capturedOnPage ? [] : [{ payment_id: "pay_1" }] };
        }
        if (sql.includes("FROM payments_payment_pages")) {
          return {
            rows: reads.capturedOnPage
              ? [{ payment_id: "pay_1", order_refund_caps: [], order_refunded_amounts: [] }]
              : [],
          };
        }
        if (sql.includes("FROM payments_order_inputs")) {
          return {
            rows: reads.orderRead ? [{ order_id: "ord_1", total_amount: "12.00", buyer_account_id: "acc_buyer" }] : [],
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
  }

  const supportEventKinds = ["resolved", "return-refund-released", "refund-released.v1"] as const;

  async function deliver(
    db: ReturnType<typeof supportReads>,
    kind: (typeof supportEventKinds)[number],
    captureRecorded: boolean,
  ) {
    const issueRefund = vi.fn();
    const paymentCaptureIsRecorded = vi.fn(async () => captureRecorded);
    const handlers = buildPaymentsSupportRefundEffectHandlers(
      db as never,
      {
        issueRefund,
        paymentCaptureIsRecorded,
      } as never,
    );
    const failure = await Promise.resolve()
      .then(() => handlers[`support.support-request.${kind}`]?.(supportEvents[kind]() as never))
      .then(
        () => null,
        (error: unknown) => error,
      );
    const writes = db.query.mock.calls.filter(([sql]) => /INSERT|UPDATE/.test(sql));
    return { failure, issueRefund, writes };
  }

  /** The one write of a delivery that only kept its event waiting: the reason the event waits. */
  function reasonKept(writes: ReadonlyArray<readonly unknown[]>): string {
    expect(writes).toHaveLength(1);
    const [sql, values] = writes[0] as [string, readonly unknown[]];
    expect(sql).toContain("SET waiting_events = $2");
    const events = JSON.parse(String(values[1])) as Array<{ reason: string }>;
    expect(events).toHaveLength(1);
    return events[0]!.reason;
  }

  it.each(supportEventKinds)("keeps %s waiting while a recorded capture is not on the payment page", async (kind) => {
    const db = supportReads({ capturedOnPage: false, orderRead: true });

    const { failure, issueRefund, writes } = await deliver(db, kind, true);

    expect(failure).toBeNull();
    expect(reasonKept(writes)).toContain("payments-payment-projection");
    expect(issueRefund).not.toHaveBeenCalled();
    const lookup = db.query.mock.calls.find(([sql]) => sql.includes("FROM payments_payment_creation_reservations"));
    expect(lookup?.[1]).toEqual(["ord_1", "acc_buyer"]);
  });

  it.each(supportEventKinds)(
    "keeps %s waiting while the order of a captured payment has not been read",
    async (kind) => {
      const db = supportReads({ capturedOnPage: true, orderRead: false });

      const { failure, issueRefund, writes } = await deliver(db, kind, true);

      expect(failure).toBeNull();
      expect(reasonKept(writes)).toContain("payments-order-input-projection");
      expect(issueRefund).not.toHaveBeenCalled();
    },
  );

  it("asks for a release again when its effect has no row to keep it on", async () => {
    const db = supportReads({ capturedOnPage: true, orderRead: false, effectRecorded: false });

    const { failure, issueRefund, writes } = await deliver(db, "return-refund-released", true);

    expect(isTransientProjectionError(failure)).toBe(true);
    expect((failure as Error).message).toContain("payments-order-input-projection");
    expect(issueRefund).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it.each([
    ["resolved", "skipped", "Captured payment was not found for support refund."],
    ["return-refund-released", "failed", "Captured payment was not found when the return refund released."],
    ["refund-released.v1", "failed", "Captured payment was not found when the remedy refund released."],
  ] as const)("ends %s without a refund when no captured payment is recorded", async (kind, status, message) => {
    const db = supportReads({ capturedOnPage: false, orderRead: true });

    const { failure, issueRefund, writes } = await deliver(db, kind, false);

    expect(failure).toBeNull();
    expect(issueRefund).not.toHaveBeenCalled();
    // Only a remedy's release is also put in front of an operator: its amount and its split would be lost with it.
    expect(writes).toHaveLength(kind === "refund-released.v1" ? 2 : 1);
    const [sql, values] = writes[0] as unknown as [string, readonly unknown[]];
    expect(`${sql} ${JSON.stringify(values)}`).toContain(status);
    expect(values).toContain(message);
    if (writes[1]) expect(JSON.stringify(writes[1])).toContain("support-remedy-refund-not-made");
  });

  describe("a decision that waits on a read model", () => {
    const withId = (event: unknown, id: string) => ({ ...(event as object), id }) as never;
    type Db = { query: { mock: { calls: unknown[][] } } };
    /** The statements that keep or clear the events waiting on an effect. */
    const keeping = (db: Db) =>
      db.query.mock.calls
        .map(([sql, values]) => [String(sql), values as readonly unknown[]] as const)
        .filter(([sql]) => sql.includes("waiting_events") && /INSERT|UPDATE|DELETE/.test(sql));
    const refundsWithRecordedCapture = () =>
      ({ issueRefund: vi.fn(), paymentCaptureIsRecorded: vi.fn(async () => true) }) as never;
    const waitingResolution = {
      id: "evt_resolved_waits",
      type: "support.support-request.resolved",
      data: {
        supportRequestId: "sup_01ABC",
        orderId: "ord_1",
        resolution: {
          resolutionType: "return-for-refund",
          refundAmount: "12.00",
          summary: "Return the item for a refund.",
          resolvedAt: "2026-05-31T14:00:00.000Z",
        },
      },
      tenantId: "tnt_test",
      audit: { performedByUserId: "usr_test", forAccountId: "acc_buyer" },
      trace: null,
      occurredAt: "2026-05-31T14:00:00.000Z",
      recordedAt: "2026-05-31T14:00:00.000Z",
      reason: "payments-payment-projection has not applied the capture of payment pay_1 yet.",
      since: "2026-05-31T14:00:05.000Z",
    };
    const returnDelivered = (id: string) =>
      withId(
        {
          ...baseEvent(),
          type: "support.support-request.return-delivered",
          data: {
            supportRequestId: "sup_01ABC",
            deliveredAt: "2026-06-03T00:00:00.000Z",
            returnRefundReleaseDueAt: "2026-06-08T00:00:00.000Z",
          },
        },
        id,
      );
    /** The reads of `supportReads`, on an effect that already has events waiting. */
    function supportReadsWithWaiting(
      reads: Parameters<typeof supportReads>[0],
      waiting: readonly unknown[] | null,
    ): ReturnType<typeof supportReads> {
      const db = supportReads(reads);
      const read = db.query.getMockImplementation()!;
      db.query.mockImplementation(async (sql: string, values?: readonly unknown[]) =>
        sql.includes("SELECT waiting_events")
          ? { rows: [{ waiting_events: waiting }], rowCount: 1 }
          : read(sql, values),
      );
      return db;
    }

    it("keeps a resolution on a row that is not a decision and ends normally", async () => {
      const db = supportReads({ capturedOnPage: false, orderRead: true, effectRecorded: false });
      const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, refundsWithRecordedCapture());
      const event = withId(supportEvents.resolved(), "evt_resolved_waits");

      await expect(handlers["support.support-request.resolved"]?.(event)).resolves.toBeUndefined();

      const [[sql, values], ...others] = keeping(db);
      expect(others).toEqual([]);
      expect(sql).toContain("INSERT INTO payments_support_refund_effects");
      expect(sql).toContain("'awaiting-source'");
      expect(sql).not.toContain("skipped");
      expect(values).toEqual(expect.arrayContaining(["sup_01ABC", "sre_01ABC", "ord_1"]));
      expect(JSON.parse(String(values[1]))).toEqual([
        expect.objectContaining({
          id: "evt_resolved_waits",
          type: "support.support-request.resolved",
          reason: expect.stringContaining("payments-payment-projection"),
        }),
      ]);
    });

    it("keeps a release on its existing effect", async () => {
      const db = supportReadsWithWaiting({ capturedOnPage: true, orderRead: false }, null);
      const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, refundsWithRecordedCapture());
      const event = withId(supportEvents["return-refund-released"](), "evt_release_waits");

      await expect(handlers["support.support-request.return-refund-released"]?.(event)).resolves.toBeUndefined();

      const [[sql, values], ...others] = keeping(db);
      expect(others).toEqual([]);
      expect(sql).toContain("UPDATE payments_support_refund_effects");
      expect(sql).toContain("SET waiting_events = $2");
      expect(JSON.parse(String(values[1]))).toEqual([
        expect.objectContaining({ id: "evt_release_waits", type: "support.support-request.return-refund-released" }),
      ]);
    });

    it("keeps a later event of the request behind one that still waits, without applying it", async () => {
      const db = supportReadsWithWaiting({ capturedOnPage: false, orderRead: true }, [waitingResolution]);
      const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, refundsWithRecordedCapture());

      await expect(
        handlers["support.support-request.return-delivered"]?.(returnDelivered("evt_delivered_later")),
      ).resolves.toBeUndefined();

      const [[sql, values], ...others] = keeping(db);
      expect(others).toEqual([]);
      expect(sql).toContain("SET waiting_events = $2");
      expect(JSON.parse(String(values[1])).map((entry: { id: string }) => entry.id)).toEqual([
        "evt_resolved_waits",
        "evt_delivered_later",
      ]);
      expect(db.query.mock.calls.some(([statement]) => String(statement).includes("status = 'return-received'"))).toBe(
        false,
      );
    });

    it("decides the waiting events of a request in the order they were recorded once it can", async () => {
      const waiting = [
        waitingResolution,
        {
          ...waitingResolution,
          id: "evt_delivered_later",
          type: "support.support-request.return-delivered",
          data: {
            supportRequestId: "sup_01ABC",
            deliveredAt: "2026-06-03T00:00:00.000Z",
            returnRefundReleaseDueAt: "2026-06-08T00:00:00.000Z",
          },
        },
      ];
      const db = supportReadsWithWaiting({ capturedOnPage: true, orderRead: true }, waiting);
      const refunds = refundsWithRecordedCapture();
      const handlers = buildPaymentsSupportRefundEffectHandlers(db as never, refunds);

      // The same event is delivered again; it is already waiting, so it is not kept twice.
      await handlers["support.support-request.return-delivered"]?.(returnDelivered("evt_delivered_later"));

      const statements = db.query.mock.calls.map(([statement]) => String(statement));
      const pending = statements.findIndex((statement) => statement.includes("'awaiting-return'"));
      const received = statements.findIndex((statement) => statement.includes("SET status = 'return-received'"));
      const cleared = statements.findIndex((statement) => statement.includes("SET waiting_events = NULL"));
      expect(pending).toBeGreaterThanOrEqual(0);
      expect(received).toBeGreaterThan(pending);
      expect(cleared).toBeGreaterThan(received);
      expect(statements.filter((statement) => statement.includes("SET status = 'return-received'"))).toHaveLength(1);
      expect((refunds as { issueRefund: ReturnType<typeof vi.fn> }).issueRefund).not.toHaveBeenCalled();
    });
  });
});
