import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it } from "vitest";
import {
  findOpenSupportRequestForOrder,
  getAccountSupportRequest,
  getSupportOperationsRequest,
  getSupportRequestByDisplayReference,
  listBuyerSupportRequests,
  listSupportRequestsReadyForAutoClose,
  listSupportOperationsQueue,
  listSellerSupportRequests,
  projectSupportOperatorPolicy,
} from "./queries";
import { sellerResponseDueSql } from "./seller-response-clock";

type QueryCall = Readonly<{ sql: string; params: readonly unknown[] }>;

function buildDb(calls: QueryCall[], countValue = "0", rows: unknown[] = []): PgQueryable {
  return {
    async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
      calls.push({ sql, params });
      if (sql.includes("COUNT(*)")) {
        return { rows: [{ count: countValue } as Row] };
      }
      return { rows: rows as Row[] };
    },
  };
}

describe("projectSupportOperatorPolicy", () => {
  const row = (overrides: Record<string, unknown> = {}) =>
    ({
      flow_type: "product-not-received",
      status: "open",
      seller_response_due_at: null,
      support_review_due_at: "2026-06-01T02:00:00.000Z",
      seller_condition_attestation_due_at: "2026-06-01T01:00:00.000Z",
      affected_line_items: [{ amount: "12.34", currencyCode: "USD" }],
      pending_offer: null,
      offers: [],
      ...overrides,
    }) as never;

  it("selects the earliest stamped deadline and derives escalation from it", () => {
    expect(projectSupportOperatorPolicy(row(), "2026-06-01T01:30:00.000Z")).toMatchObject({
      deadlineAt: "2026-06-01T01:00:00.000Z",
      recommendedAction: "escalate",
    });
  });

  it("uses resolve for ready cases and only exposes operator-selectable reasons", () => {
    const policy = projectSupportOperatorPolicy(
      row({ status: "ready-for-support", flow_type: "product-not-as-described" }),
      "2026-06-01T00:00:00.000Z",
    );
    expect(policy.recommendedAction).toBe("resolve");
    expect(policy.responsibilityReasons.every((reason) => reason.operatorSelectable)).toBe(true);
    expect(
      policy.responsibilityReasons.some((reason) => reason.code.endsWith("accepted-resolution-without-cause-finding")),
    ).toBe(false);
  });

  it("preserves existing line and latest-offer refund ceiling semantics", () => {
    const policy = projectSupportOperatorPolicy(
      row({
        pending_offer: { refundAmount: "9.00" },
        offers: [{ offeredAt: "2026-05-31T00:00:00.000Z", refundAmount: "8.00" }],
      }),
      "2026-06-01T00:00:00.000Z",
    );
    expect(policy.refundCap).toBe("12.34");
    expect(policy.refundPrefill).toBe("9.00");
  });
});

function operationsRow(overrides: Record<string, unknown> = {}) {
  return {
    support_request_id: "sup_1",
    flow_type: "product-not-received",
    status: "open",
    seller_response_due_at: null,
    support_review_due_at: null,
    seller_condition_attestation_due_at: null,
    affected_line_items: [],
    pending_offer: null,
    offers: [],
    resolution: null,
    remedy_approval: null,
    ...overrides,
  } as never;
}

describe("support operations policy read contracts", () => {
  const now = "2026-06-01T01:00:00.000Z";

  it("projects list policies for null, one, all, and equal deadlines without per-row queries", async () => {
    const calls: QueryCall[] = [];
    const rows = [
      operationsRow({ support_request_id: "sup_null" }),
      operationsRow({ support_request_id: "sup_one", seller_response_due_at: "2026-06-01T03:00:00.000Z" }),
      operationsRow({
        support_request_id: "sup_all",
        seller_response_due_at: "2026-06-01T04:00:00.000Z",
        support_review_due_at: "2026-06-01T02:00:00.000Z",
        seller_condition_attestation_due_at: "2026-06-01T02:00:00.000Z",
      }),
    ];

    const result = await listSupportOperationsQueue(buildDb(calls, "3", rows), { now });

    expect(result.items.map((item) => item.operatorPolicy)).toEqual([
      { deadlineAt: null },
      { deadlineAt: "2026-06-01T03:00:00.000Z" },
      { deadlineAt: "2026-06-01T02:00:00.000Z" },
    ]);
    expect(result.total).toBe(3);
    expect(result.items).toHaveLength(3);
    expect(calls).toHaveLength(2);
  });

  it("projects detail policy equality in one query and returns null for a missing row", async () => {
    const row = operationsRow({
      flow_type: "product-not-as-described",
      status: "ready-for-support",
      seller_response_due_at: "2026-06-01T00:00:00.000Z",
      affected_line_items: [{ amount: "12.00", currencyCode: "USD" }],
    });
    const calls: QueryCall[] = [];
    const result = await getSupportOperationsRequest(buildDb(calls, "1", [row]), "sup_1", now);

    expect(result?.operatorPolicy).toEqual(projectSupportOperatorPolicy(row, now));
    expect(calls).toHaveLength(1);
    expect(await getSupportOperationsRequest(buildDb([], "0", []), "missing", now)).toBeNull();
  });
});

describe("support operations queue read-model query", () => {
  it("guards duplicate intake across every open flow for an order", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls, "0", [
      {
        support_request_id: "sup_existing",
        display_reference: "SUP-EXISTING",
        flow_type: "product-damaged",
        status: "waiting-on-seller",
      },
    ]);

    const existing = await findOpenSupportRequestForOrder(db, { orderId: "ord_1" });

    expect(existing).toMatchObject({ support_request_id: "sup_existing", flow_type: "product-damaged" });
    expect(calls[0]?.sql).toContain("WHERE order_id = $1");
    expect(calls[0]?.sql).not.toContain("flow_type =");
    expect(calls[0]?.params).toEqual(["ord_1"]);
  });

  it("exposes the display reference in queue DTOs and supports indexed reference lookup", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls, "1", [
      { support_request_id: "sup_01", display_reference: "SUP-E6K7M8N9", status: "open", flow_type: "missing-item" },
    ]);

    const result = await getSupportRequestByDisplayReference(db, "SUP-E6K7M8N9");

    expect(result).toEqual({
      support_request_id: "sup_01",
      display_reference: "SUP-E6K7M8N9",
      status: "open",
      flow_type: "missing-item",
    });
    expect(calls[0]?.sql).toContain("WHERE display_reference = $1");
    expect(calls[0]?.params).toEqual(["SUP-E6K7M8N9"]);
  });

  it("applies only the now-timestamp filter when no status, priority, or search is supplied", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportOperationsQueue(db, { now: "2026-06-01T00:00:00.000Z" });

    expect(calls[0]?.params).toEqual(["2026-06-01T00:00:00.000Z"]);
    expect(calls[0]?.sql).not.toContain("status = $2");
    expect(calls[0]?.sql).not.toContain("priority = $2");
    expect(calls[0]?.sql).not.toContain("ILIKE");
  });

  it("filters by status and priority when both are recognized values", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportOperationsQueue(db, {
      now: "2026-06-01T00:00:00.000Z",
      status: "ready-for-support",
      priority: "urgent",
    });

    expect(calls[0]?.sql).toContain("status = $2");
    expect(calls[0]?.sql).toContain("priority = $3");
    expect(calls[0]?.params).toEqual(["2026-06-01T00:00:00.000Z", "ready-for-support", "urgent"]);
  });

  it("ignores unrecognized status and priority filter values", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportOperationsQueue(db, {
      now: "2026-06-01T00:00:00.000Z",
      status: "not-a-real-status",
      priority: "not-a-real-priority",
    });

    expect(calls[0]?.params).toEqual(["2026-06-01T00:00:00.000Z"]);
    expect(calls[0]?.sql).not.toContain("status = $2");
    expect(calls[0]?.sql).not.toContain("priority = $2");
  });

  it("escapes the search term and searches request, order, and account identifiers", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportOperationsQueue(db, { now: "2026-06-01T00:00:00.000Z", search: "ord_100%_test" });

    expect(calls[0]?.sql).toContain("support_request_id ILIKE $2 ESCAPE '\\'");
    expect(calls[0]?.sql).toContain("order_id ILIKE $2 ESCAPE '\\'");
    expect(calls[0]?.sql).toContain("buyer_account_id ILIKE $2 ESCAPE '\\'");
    expect(calls[0]?.sql).toContain("seller_account_id ILIKE $2 ESCAPE '\\'");
    expect(calls[0]?.params).toEqual(["2026-06-01T00:00:00.000Z", "%ord\\_100\\%\\_test%"]);
  });

  it("combines account scoping with status, priority, and search filters using stable parameter ordering", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls, "1", [{ support_request_id: "sup_1" }]);

    await listSupportOperationsQueue(db, {
      now: "2026-06-01T00:00:00.000Z",
      accountId: "acc_seller",
      status: "waiting-on-seller",
      priority: "normal",
      search: "sup1",
      limit: 10,
      offset: 20,
    });

    expect(calls[0]?.params).toEqual([
      "2026-06-01T00:00:00.000Z",
      "acc_seller",
      "waiting-on-seller",
      "normal",
      "%sup1%",
    ]);
    expect(calls[1]?.params).toEqual([
      "2026-06-01T00:00:00.000Z",
      "acc_seller",
      "waiting-on-seller",
      "normal",
      "%sup1%",
      10,
      20,
    ]);
    expect(calls[1]?.sql).toContain("LIMIT $6 OFFSET $7");
  });

  it("orders the attention queue by the earliest deadline before using urgency as a tie-breaker", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportOperationsQueue(db, { now: "2026-06-01T00:00:00.000Z" });

    const itemQuery = calls[1]?.sql ?? "";
    expect(itemQuery.indexOf("LEAST(")).toBeGreaterThan(-1);
    expect(itemQuery.indexOf("CASE WHEN priority = 'urgent'")).toBeGreaterThan(itemQuery.indexOf("LEAST("));
  });

  it("sorts contested cases first, ahead of the deadline ordering", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportOperationsQueue(db, { now: "2026-06-01T00:00:00.000Z" });

    const itemQuery = calls[1]?.sql ?? "";
    const order = itemQuery.slice(itemQuery.lastIndexOf("ORDER BY"));
    const contestedOrderIndex = order.indexOf("CASE WHEN (");
    expect(contestedOrderIndex).toBeGreaterThan(-1);
    expect(contestedOrderIndex).toBeLessThan(order.indexOf("LEAST("));
    expect(itemQuery).toContain(`responses @> '[{"responseType":"challenge-with-evidence"}]'::jsonb`);
    expect(itemQuery).toContain(`offers @> '[{"status":"declined"}]'::jsonb`);
  });

  it("exposes a computed contested flag on queue rows", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportOperationsQueue(db, { now: "2026-06-01T00:00:00.000Z" });

    expect(calls[1]?.sql).toContain("AS contested");
  });

  it("narrows the queue to contested cases when the contested filter is set", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportOperationsQueue(db, { now: "2026-06-01T00:00:00.000Z", contested: true });

    expect(calls[0]?.sql).toContain("escalated_by_role IN ('buyer', 'seller')");
    // Contested is a parameter-free predicate, so no new bind parameters appear.
    expect(calls[0]?.params).toEqual(["2026-06-01T00:00:00.000Z"]);
  });

  it("narrows the queue to overdue cases against the now timestamp when the overdue filter is set", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportOperationsQueue(db, { now: "2026-06-01T00:00:00.000Z", overdue: true });

    expect(calls[0]?.sql).toContain(`${sellerResponseDueSql} <= $1::timestamptz`);
    expect(calls[0]?.sql).toContain("support_review_due_at <= $1::timestamptz");
    expect(calls[0]?.params).toEqual(["2026-06-01T00:00:00.000Z"]);
  });

  it("filters by flow type when it is a recognized flow, ignoring unknown flows", async () => {
    const recognized: QueryCall[] = [];
    const unknown: QueryCall[] = [];

    await listSupportOperationsQueue(buildDb(recognized), {
      now: "2026-06-01T00:00:00.000Z",
      flowType: "product-not-as-described",
    });
    await listSupportOperationsQueue(buildDb(unknown), {
      now: "2026-06-01T00:00:00.000Z",
      flowType: "not-a-real-flow",
    });

    expect(recognized[0]?.sql).toContain("flow_type = $2");
    expect(recognized[0]?.params).toEqual(["2026-06-01T00:00:00.000Z", "product-not-as-described"]);
    expect(unknown[0]?.sql).not.toContain("flow_type = $2");
    expect(unknown[0]?.params).toEqual(["2026-06-01T00:00:00.000Z"]);
  });

  it("keeps flow type after search in the parameter ordering so existing binds are stable", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls, "1", [{ support_request_id: "sup_1" }]);

    await listSupportOperationsQueue(db, {
      now: "2026-06-01T00:00:00.000Z",
      accountId: "acc_seller",
      status: "waiting-on-seller",
      priority: "normal",
      search: "sup1",
      flowType: "return-request",
    });

    expect(calls[0]?.params).toEqual([
      "2026-06-01T00:00:00.000Z",
      "acc_seller",
      "waiting-on-seller",
      "normal",
      "%sup1%",
      "return-request",
    ]);
  });

  it("exposes an explicit legacy responsibility interpretation from pre-change read-model JSON", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls, "0", [
      {
        support_request_id: "sup_legacy",
        flow_type: "product-not-received",
        resolution: {
          resolutionType: "full-refund",
          summary: "Historical refund.",
          refundAmount: "25.00",
          resolvedByAccountId: null,
          resolvedByRole: null,
          resolvedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ]);

    await expect(getSupportOperationsRequest(db, "sup_legacy")).resolves.toMatchObject({
      resolution: {
        responsibility: "undetermined",
        evidenceBasis: { type: "legacy" },
        responsibilityReasonCode: "product-not-received.legacy-resolution-without-responsibility",
      },
    });
  });

  it("keeps live legacy rows auto-close eligible while requiring explicit eligibility for remedy rows", async () => {
    const calls: QueryCall[] = [];
    const db = buildDb(calls);

    await listSupportRequestsReadyForAutoClose(db, { now: "2026-07-14T00:00:00.000Z" });

    expect(calls[0]?.sql).toContain("(closure_eligible = true OR remedy IS NULL)");
    expect(calls[0]?.sql).toContain("auto_close_due_at <= $1::timestamptz");
  });

  it("keeps the buyer label private while preserving tracking for the seller", async () => {
    const shipping = {
      return_shipment_id: "rsh_1",
      status: "ready-to-ship",
      label_status: "ready",
      cost_payer: "seller",
      tracking_identifier: "940011",
      label_document_url: "https://labels.test/private",
    };
    const row = {
      support_request_id: "sup_1",
      buyer_account_id: "acc_buyer",
      seller_account_id: "acc_seller",
      evidence: [],
      responses: [],
      offers: [],
      return_shipping: shipping,
    };
    const sellerList = await listSellerSupportRequests(buildDb([], "1", [row]), {
      sellerAccountId: "acc_seller",
    });
    const sellerDetail = await getAccountSupportRequest(buildDb([], "0", [row]), "sup_1", "acc_seller");
    const buyerDetail = await getAccountSupportRequest(buildDb([], "0", [row]), "sup_1", "acc_buyer");

    expect(sellerList.items[0]?.return_shipping).toMatchObject({
      tracking_identifier: "940011",
      label_document_url: null,
    });
    expect(sellerDetail?.return_shipping?.label_document_url).toBeNull();
    expect(buyerDetail?.return_shipping?.label_document_url).toBe("https://labels.test/private");
  });

  const unusedLabel = ["unused-label-refund-refused", "unused-label-account-changed", "label-purchase-unconfirmed"];
  it.each(unusedLabel)("tells only support about a label a closed return never used: %s", async (failureReason) => {
    const row = {
      support_request_id: "sup_1",
      flow_type: "return-request",
      status: "closed",
      buyer_account_id: "acc_buyer",
      seller_account_id: "acc_seller",
      evidence: [],
      responses: [],
      offers: [],
      return_shipping: {
        return_shipment_id: "rsh_1",
        status: "cancelled",
        label_status: "failed",
        label_document_url: null,
        failure_reason: failureReason,
      },
    };
    const read = [
      (await listBuyerSupportRequests(buildDb([], "1", [row]), { buyerAccountId: "acc_buyer" })).items[0],
      (await listSellerSupportRequests(buildDb([], "1", [row]), { sellerAccountId: "acc_seller" })).items[0],
      await getAccountSupportRequest(buildDb([], "0", [row]), "sup_1", "acc_buyer"),
      await getAccountSupportRequest(buildDb([], "0", [row]), "sup_1", "acc_seller"),
    ];
    for (const customer of read) {
      expect(customer?.return_shipping).toMatchObject({ status: "cancelled", label_status: "pending" });
      expect(customer?.return_shipping).not.toHaveProperty("failure_reason");
    }
    const support = await getSupportOperationsRequest(buildDb([], "0", [row]), "sup_1");
    expect(support?.return_shipping).toMatchObject({
      label_status: "failed",
      failure_reason: failureReason,
    });
  });

  it("tells both sides that an open return's label failed when support has to check its purchase", async () => {
    const row = {
      support_request_id: "sup_1",
      buyer_account_id: "acc_buyer",
      seller_account_id: "acc_seller",
      evidence: [],
      responses: [],
      offers: [],
      return_shipping: { status: "requested", label_status: "failed", failure_reason: "label-purchase-unconfirmed" },
    };
    for (const account of ["acc_buyer", "acc_seller"]) {
      const detail = await getAccountSupportRequest(buildDb([], "0", [row]), "sup_1", account);
      expect(detail?.return_shipping).toMatchObject({ status: "requested", label_status: "failed" });
      expect(detail?.return_shipping).not.toHaveProperty("failure_reason");
    }
  });

  it("returns only what the buyer needs about a return label", async () => {
    const row = (costPayer: string) => ({
      support_request_id: "sup_1",
      buyer_account_id: "acc_buyer",
      seller_account_id: "acc_seller",
      evidence: [],
      responses: [],
      offers: [],
      return_shipping: {
        label_status: "ready",
        cost_payer: costPayer,
        postage_amount_cents: 451,
        postage_currency: "USD",
        failure_reason: "provider-timeout",
      },
    });
    const read = async (costPayer: string) => {
      const list = await listBuyerSupportRequests(buildDb([], "1", [row(costPayer)]), { buyerAccountId: "acc_buyer" });
      const detail = await getAccountSupportRequest(buildDb([], "0", [row(costPayer)]), "sup_1", "acc_buyer");
      expect(list.items[0]?.return_shipping).toEqual(detail?.return_shipping);
      expect(detail?.return_shipping).not.toHaveProperty("failure_reason");
      return detail?.return_shipping;
    };

    expect(await read("seller")).toMatchObject({ postage_amount_cents: null, postage_currency: null });
    expect(await read("buyer")).toMatchObject({ postage_amount_cents: 451, postage_currency: "USD" });

    const seller = await getAccountSupportRequest(buildDb([], "0", [row("seller")]), "sup_1", "acc_seller");
    expect(seller?.return_shipping).toMatchObject({ postage_amount_cents: 451, postage_currency: "USD" });
  });
});

describe("what each party reads of a support case", () => {
  const operator = "acc_operator";
  const operatorText = "for operators";

  /** The names a support request query selects, in order. */
  function selectedColumns(sql: string) {
    const list = sql.slice(sql.indexOf("SELECT") + "SELECT".length, sql.search(/^\s*FROM support_request_pages/m));
    const columns = [""];
    let depth = 0;
    for (const character of list) {
      if (character === "(") depth += 1;
      if (character === ")") depth -= 1;
      if (character === "," && depth === 0) columns.push("");
      else columns[columns.length - 1] += character;
    }
    return columns.map((column) => /(\w+)\s*$/.exec(column)?.[1] ?? "");
  }

  const offer = {
    offerId: "sof_1",
    responseId: "srp_1",
    offeredByAccountId: operator,
    offeredByRole: "support",
    pendingWithRole: "buyer",
    responseType: "offer-partial-refund",
    resolutionType: "partial-refund",
    refundAmount: "5.00",
    summary: "Support offers a partial refund.",
    offeredAt: "2026-06-01T00:00:00.000Z",
    status: "pending",
    decidedByAccountId: null,
    decidedByRole: null,
    decidedAt: null,
    decisionSummary: null,
  };
  const terms = {
    remedy: { kind: "full-refund", amount: "25.00", currencyCode: "usd" },
    allocation: {
      sellerFundedAmount: "0.00",
      platformFundedAmount: "25.00",
      currencyCode: "usd",
      fundingKind: "platform-funded",
    },
    returnDirective: "no-return",
    refundTrigger: "operator-release",
  };

  /** A case with a value in every column the query selects, so a new column shows up here. */
  function fullRow(sql: string, overrides: Record<string, unknown> = {}) {
    const returnShippingColumns = [...sql.matchAll(/'(\w+)', (?:source\.|\()/g)].map((match) => match[1] ?? "");
    const values: Record<string, unknown> = {
      ...Object.fromEntries(selectedColumns(sql).map((name) => [name, `the ${name}`])),
      buyer_account_id: "acc_buyer",
      seller_account_id: "acc_seller",
      flow_type: "product-damaged",
      escalated_by_account_id: operator,
      escalated_by_role: "support",
      escalation_reason: operatorText,
      cancellation_reason: operatorText,
      closure_blocking_reasons: [operatorText],
      next_remedy_action: operatorText,
      remedy_repair_guidance: [operatorText],
      pending_offer: offer,
      resolution: {
        resolutionType: "full-refund",
        summary: "Support approved a refund.",
        refundAmount: "25.00",
        resolvedByAccountId: operator,
        resolvedByRole: "support",
        resolvedAt: "2026-06-02T00:00:00.000Z",
        responsibility: "carrier",
        evidenceBasis: { type: "operator-finding", reference: operatorText },
        responsibilityReasonCode: "product-damaged.carrier-damage",
      },
      remedy: {
        ...terms,
        status: "in-progress",
        authorizationReasonCode: operatorText,
        effects: [
          {
            effect: "operator-release",
            status: "waived",
            facts: [],
            waiver: { actorAccountId: operator, rationale: operatorText },
          },
        ],
        refundReleasedAt: "2026-06-03T00:00:00.000Z",
      },
      remedy_approval: {
        terms,
        status: "authorized",
        proposedByAccountId: operator,
        rationale: operatorText,
        reservationExpiresAt: null,
      },
      return_shipping: Object.fromEntries(returnShippingColumns.map((name) => [name, `the ${name}`])),
    };
    if (selectedColumns(sql).includes("evidence")) {
      const evidence = {
        submittedByAccountId: operator,
        submittedByRole: "support",
        summary: "The carrier's scan.",
        occurredAt: null,
        submittedAt: "2026-06-01T00:00:00.000Z",
        attachments: [],
      };
      values.evidence = [
        { ...evidence, evidenceId: "sev_note", evidenceType: "support-note", summary: operatorText },
        { ...evidence, evidenceId: "sev_scan", evidenceType: "tracking-status" },
        {
          ...evidence,
          evidenceId: "sev_buyer",
          evidenceType: "support-note",
          submittedByAccountId: "acc_buyer",
          submittedByRole: "buyer",
        },
      ];
      values.responses = [
        {
          responseId: "srp_1",
          responseType: "offer-partial-refund",
          submittedByAccountId: operator,
          submittedByRole: "support",
          summary: "Support offers a partial refund.",
          submittedAt: "2026-06-01T00:00:00.000Z",
          offerId: "sof_1",
        },
      ];
      values.offers = [offer];
    }
    return { ...values, ...overrides };
  }

  function caseDb(overrides: Record<string, unknown> = {}): PgQueryable {
    return {
      async query<Row = Record<string, unknown>>(sql: string) {
        return { rows: [(sql.includes("COUNT(*)") ? { count: "1" } : fullRow(sql, overrides)) as Row] };
      },
    };
  }

  const partyColumns = [
    "affected_line_items",
    "buyer_account_id",
    "case_presentation",
    "checklist",
    "closed_at",
    "customerRemedyStatus",
    "display_reference",
    "escalated_at",
    "escalated_by_role",
    "escalation_reason",
    "flow_type",
    "opened_at",
    "opened_by_account_id",
    "opened_by_role",
    "order_id",
    "order_return_context",
    "pending_offer",
    "priority",
    "remedy",
    "resolution",
    "return_condition_disputed_at",
    "return_delivered_at",
    "return_investigation",
    "return_refund_gate_status",
    "return_refund_release_due_at",
    "return_shipping",
    "returnEnding",
    "seller_account_id",
    "seller_condition_attestation_due_at",
    "seller_response_due_at",
    "seller_response_paused",
    "status",
    "support_request_id",
    "support_review_due_at",
    "updated_at",
  ];
  const partyReturnShipping = [
    "cost_payer",
    "label_document_url",
    "label_status",
    "postage_amount_cents",
    "postage_currency",
    "return_by_deadline_at",
    "return_shipment_id",
    "ship_by_deadline_at",
    "status",
    "tracking_identifier",
  ];

  function expectPartyView(row: object | null | undefined, columns: readonly string[]) {
    const sent = JSON.parse(JSON.stringify(row)) as Record<string, object>;
    expect(Object.keys(sent).sort()).toEqual([...columns].sort());
    expect(Object.keys(sent.return_shipping ?? {}).sort()).toEqual(partyReturnShipping);
    expect(JSON.stringify(sent)).not.toContain(operator);
    expect(JSON.stringify(sent)).not.toContain(operatorText);
  }

  it("returns only what each party needs from the list", async () => {
    const buyer = await listBuyerSupportRequests(caseDb(), { buyerAccountId: "acc_buyer" });
    const seller = await listSellerSupportRequests(caseDb(), { sellerAccountId: "acc_seller" });

    expectPartyView(buyer.items[0], [...partyColumns, "nextDeadline"]);
    expectPartyView(seller.items[0], [...partyColumns, "nextDeadline"]);
    expect(buyer.items[0]?.customerRemedyStatus).toMatchObject({ role: "buyer", state: "refund-submitted" });
    expect(seller.items[0]?.customerRemedyStatus).toMatchObject({ role: "seller", state: "refund-submitted" });
  });

  it.each(["buyer", "seller"])("returns only what the %s needs from the case", async (role) => {
    const detail = await getAccountSupportRequest(caseDb(), "sup_1", `acc_${role}`);

    expectPartyView(detail, [...partyColumns, "evidence", "offers", "responses"]);
    expect(detail?.customerRemedyStatus).toMatchObject({ role, state: "refund-submitted" });
    expect(detail?.remedy).toEqual({ status: "in-progress" });
    expect(detail?.resolution).toEqual({
      resolutionType: "full-refund",
      summary: "Support approved a refund.",
      refundAmount: "25.00",
      resolvedByAccountId: null,
      resolvedByRole: "support",
      resolvedAt: "2026-06-02T00:00:00.000Z",
      responsibility: "carrier",
      evidenceBasis: { type: "operator-finding" },
    });
    expect(detail?.evidence.map((entry) => [entry.evidenceId, entry.submittedByAccountId])).toEqual([
      ["sev_scan", null],
      ["sev_buyer", "acc_buyer"],
    ]);
  });

  it("tells a party where a proposed remedy stands before one runs", async () => {
    const status = async (approval: Record<string, unknown>) =>
      (
        await getAccountSupportRequest(
          caseDb({ remedy: null, remedy_approval: { terms, reservationExpiresAt: null, ...approval } }),
          "sup_1",
          "acc_buyer",
        )
      )?.customerRemedyStatus?.state;

    expect(await status({ status: "reservation-pending" })).toBe("awaiting-coverage-approval");
    expect(await status({ status: "expired" })).toBe("expired-deadline");
  });

  it("keeps a party's own reason for asking for review", async () => {
    const detail = await getAccountSupportRequest(
      caseDb({ escalated_by_role: "buyer", escalation_reason: "We could not agree." }),
      "sup_1",
      "acc_seller",
    );

    expect(detail?.escalation_reason).toBe("We could not agree.");
  });

  it("keeps every column for operators", async () => {
    let selected = "";
    const db: PgQueryable = {
      async query<Row = Record<string, unknown>>(sql: string) {
        selected = sql;
        return { rows: [(sql.includes("COUNT(*)") ? { count: "1" } : fullRow(sql)) as Row] };
      },
    };

    const detail = await getSupportOperationsRequest(db, "sup_1");
    expect(detail).toMatchObject(fullRow(selected));
    const queue = await listSupportOperationsQueue(db, {});
    expect(queue.items[0]).toMatchObject(fullRow(selected));
  });
});
