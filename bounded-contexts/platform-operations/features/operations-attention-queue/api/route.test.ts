import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { PlatformOperationsApiEnv } from "../../../api";
import type { PlatformOperationsServices } from "../../../support/runtime-support/services";
import { createOperationsAttentionRoutes } from "./route";

const actor = (permissions: readonly string[] | null) =>
  permissions === null
    ? null
    : {
        sessionId: "ses_attention",
        tenantId: "tnt_chase_sets",
        userId: "usr_attention",
        accountId: "acc_attention",
        membershipId: "mem_attention",
        roleKey: "platform-admin",
        permissions: [...permissions],
      };

function createServices(overrides: Partial<PlatformOperationsServices> = {}) {
  return {
    supportRequests: {
      listSupportOperationsQueue: vi.fn(async () => ({ items: [], total: 0 })),
    },
    platformFeedback: {
      listPlatformFeedback: vi.fn(async () => ({ items: [], total: 0 })),
    },
    ...overrides,
  } as unknown as PlatformOperationsServices;
}

function buildApp(services: PlatformOperationsServices, permissions: readonly string[] | null) {
  const app = new Hono<PlatformOperationsApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor(permissions));
    await next();
  });
  app.route("/operations-attention", createOperationsAttentionRoutes(services));
  return app;
}

describe("operations attention API", () => {
  it.each([
    ["projection-operations.view", ["projection-poison-event", "projection-blocked-stream", "wake-stalled-job"]],
    ["support.platform.manage", ["support-request-deadline"]],
    ["support.manage", []],
    ["platform-feedback.view", ["platform-feedback-unreviewed"]],
  ] as const)("returns only sources visible to %s", async (permission, ids) => {
    const services = createServices();
    const response = await buildApp(services, [permission]).request("/operations-attention");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      items: [],
      degraded: permission === "projection-operations.view",
      sources: ids.map((id) => ({
        id,
        status: permission === "projection-operations.view" ? "unavailable" : "available",
        itemCount: 0,
        total: permission === "projection-operations.view" ? "unknown" : 0,
        ...(permission === "projection-operations.view" ? { reason: "not-mounted" } : {}),
      })),
    });
  });

  it("returns an empty queue for an authenticated actor without queue permissions", async () => {
    const services = createServices();
    const response = await buildApp(services, ["accounts.view"]).request("/operations-attention");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      items: [],
      rollup: { total: 0, bySeverity: { critical: 0, warning: 0, info: 0 }, bySource: expect.any(Object) },
      sources: [],
      degraded: false,
    });
    expect(services.supportRequests.listSupportOperationsQueue).not.toHaveBeenCalled();
    expect(services.platformFeedback.listPlatformFeedback).not.toHaveBeenCalled();
  });

  it("requires an authenticated actor before reading any source", async () => {
    const services = createServices();
    const response = await buildApp(services, null).request("/operations-attention");

    expect(response.status).toBe(401);
    expect(services.supportRequests.listSupportOperationsQueue).not.toHaveBeenCalled();
    expect(services.platformFeedback.listPlatformFeedback).not.toHaveBeenCalled();
  });

  it("uses an authoritative support total only when the page covers it", async () => {
    const items = Array.from({ length: 100 }, (_, index) => ({
      support_request_id: `req-${index}`,
      display_reference: `CASE-${index}`,
      seller_response_due_at: null,
      support_review_due_at: null,
      seller_condition_attestation_due_at: null,
      updated_at: "2026-07-14T00:00:00.000Z",
    }));
    const listSupportOperationsQueue = vi.fn(async () => ({ items, total: 100 }));
    const services = createServices({ supportRequests: { listSupportOperationsQueue } } as never);
    const response = await buildApp(services, ["support.platform.manage"]).request("/operations-attention");
    expect((await response.json()).sources).toEqual([
      { id: "support-request-deadline", status: "available", itemCount: 100, total: 100 },
    ]);

    listSupportOperationsQueue.mockResolvedValueOnce({ items, total: 101 });
    const truncated = await buildApp(services, ["support.platform.manage"]).request("/operations-attention");
    expect((await truncated.json()).sources).toEqual([
      { id: "support-request-deadline", status: "available", itemCount: 100, total: "unknown" },
    ]);
  });

  it("uses an authoritative feedback total only when the page covers it", async () => {
    const items = Array.from({ length: 100 }, (_, index) => ({
      feedback_id: `fb-${index}`,
      topic: "checkout",
      submitted_at: "2026-07-14T00:00:00.000Z",
    }));
    const listPlatformFeedback = vi.fn(async () => ({ items, total: 100 }));
    const services = createServices({ platformFeedback: { listPlatformFeedback } } as never);
    const response = await buildApp(services, ["platform-feedback.view"]).request("/operations-attention");
    expect((await response.json()).sources).toEqual([
      { id: "platform-feedback-unreviewed", status: "available", itemCount: 100, total: 100 },
    ]);

    listPlatformFeedback.mockResolvedValueOnce({ items, total: 101 });
    const truncated = await buildApp(services, ["platform-feedback.view"]).request("/operations-attention");
    expect((await truncated.json()).sources).toEqual([
      { id: "platform-feedback-unreviewed", status: "available", itemCount: 100, total: "unknown" },
    ]);
  });

  it("lists unshipped orders whose payment was lost in a dispute to operators who may look one up", async () => {
    const order = { order_id: "ord_1", display_reference: "ORD-A1", dispute_lost_at: "2026-07-14T10:00:00.000Z" };
    const listOrdersHeldAfterLostDispute = vi.fn(async () => ({ items: [order], total: 1 as number | "unknown" }));
    const services = createServices({ listOrdersHeldAfterLostDispute });
    vi.useFakeTimers({ now: new Date("2026-07-14T12:00:00.000Z"), toFake: ["Date"] });
    try {
      const response = await buildApp(services, ["support.platform.manage"]).request("/operations-attention");
      await expect(response.json()).resolves.toMatchObject({
        items: [{ id: "order-dispute-lost:ord_1", severity: "warning" }],
        sources: [
          { id: "support-request-deadline" },
          { id: "order-dispute-lost", status: "available", itemCount: 1, total: 1 },
        ],
        degraded: false,
      });
      // The job that cancels such orders gets an hour first.
      expect(listOrdersHeldAfterLostDispute).toHaveBeenCalledExactlyOnceWith({
        lostBefore: "2026-07-14T11:00:00.000Z",
        limit: 100,
      });
    } finally {
      vi.useRealTimers();
    }

    await buildApp(services, ["support.manage"]).request("/operations-attention");
    expect(listOrdersHeldAfterLostDispute).toHaveBeenCalledTimes(1);
  });

  it("lists orders held past their payment deadline to operators who may look one up", async () => {
    const order = {
      order_id: "ord_1",
      display_reference: "ORD-A1",
      payment_deadline_at: "2026-07-13T12:00:00.000Z",
    };
    const listOrdersPastPaymentDeadline = vi.fn(async () => ({ items: [order], total: 1 as number | "unknown" }));
    const services = createServices({ listOrdersPastPaymentDeadline });
    vi.useFakeTimers({ now: new Date("2026-07-14T12:00:00.000Z"), toFake: ["Date"] });
    try {
      const response = await buildApp(services, ["support.platform.manage"]).request("/operations-attention");
      await expect(response.json()).resolves.toMatchObject({
        items: [{ id: "order-payment-overdue:ord_1", severity: "critical" }],
        sources: [
          { id: "support-request-deadline", status: "available", itemCount: 0, total: 0 },
          { id: "order-payment-overdue", status: "available", itemCount: 1, total: 1 },
        ],
        degraded: false,
      });
      // The sweep gets fifteen minutes to settle an order before it is an operator's work.
      expect(listOrdersPastPaymentDeadline).toHaveBeenCalledExactlyOnceWith({
        deadlineBefore: "2026-07-14T11:45:00.000Z",
        limit: 100,
      });
    } finally {
      vi.useRealTimers();
    }

    await buildApp(services, ["support.manage"]).request("/operations-attention");
    expect(listOrdersPastPaymentDeadline).toHaveBeenCalledTimes(1);
    // A host without Ordering has no orders to hold.
    const withoutOrdering = await buildApp(createServices(), ["support.platform.manage"]).request(
      "/operations-attention",
    );
    await expect(withoutOrdering.json()).resolves.toMatchObject({
      sources: [{ id: "support-request-deadline" }],
      degraded: false,
    });
  });

  it("lists payment fraud signals once each to operators who may look an order up", async () => {
    const listPaymentFraudSignals = vi.fn(async () => ({
      items: [
        {
          event_id: "evt_1",
          kind: "warning" as const,
          payment_id: "pay_1",
          order_ids: ["ord_1"],
          received_at: "2026-07-14T11:00:00.000Z",
        },
      ],
      complete: true,
    }));
    const services = createServices({ listPaymentFraudSignals });
    vi.useFakeTimers({ now: new Date("2026-07-14T12:00:00.000Z"), toFake: ["Date"] });
    try {
      const response = await buildApp(services, ["support.platform.manage"]).request("/operations-attention");
      await expect(response.json()).resolves.toMatchObject({
        items: [{ id: "payment-fraud-signal:ord_1:evt_1", severity: "critical" }],
        sources: [
          { id: "support-request-deadline", status: "available" },
          { id: "payment-fraud-signal", status: "available", itemCount: 1, total: 1 },
        ],
        degraded: false,
      });
      expect(listPaymentFraudSignals).toHaveBeenCalledExactlyOnceWith({
        receivedAfter: "2026-06-30T12:00:00.000Z",
        openReviewAfter: "2026-04-15T12:00:00.000Z",
        perKind: 200,
      });

      const [signal] = (await listPaymentFraudSignals()).items;
      listPaymentFraudSignals.mockResolvedValueOnce({ items: [signal!], complete: false });
      const partial = await buildApp(services, ["support.platform.manage"]).request("/operations-attention");
      await expect(partial.json()).resolves.toMatchObject({
        items: [
          { id: "payment-fraud-signal:ord_1:evt_1" },
          { id: "payment-fraud-signal::incomplete", summary: { code: "fraudSignalsIncomplete" } },
        ],
        sources: [{ id: "support-request-deadline" }, { id: "payment-fraud-signal", itemCount: 2, total: "unknown" }],
      });
      listPaymentFraudSignals.mockClear();
    } finally {
      vi.useRealTimers();
    }
    await buildApp(services, ["support.manage"]).request("/operations-attention");
    expect(listPaymentFraudSignals).not.toHaveBeenCalled();
  });

  it("answers fixed words for a source that failed and logs the cause", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const listSupportOperationsQueue = vi.fn(async () => {
      throw new Error('relation "support_request_pages" does not exist');
    });
    try {
      const response = await buildApp(createServices({ supportRequests: { listSupportOperationsQueue } } as never), [
        "support.platform.manage",
      ]).request("/operations-attention");
      expect(response.status).toBe(200);
      expect((await response.json()).sources).toEqual([
        {
          id: "support-request-deadline",
          status: "unavailable",
          itemCount: 0,
          total: "unknown",
          reason: "source unavailable",
        },
      ]);
      expect(warn.mock.calls).toEqual([
        [
          "[platform-operations] a source of the operations attention queue could not be read",
          {
            type: "operations_attention.source_unavailable",
            source: "support-request-deadline",
            error: 'relation "support_request_pages" does not exist',
          },
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the words for a wake status the host could not give", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const operationsAttentionRuntimeReads = {
        loadBlockedProjections: async () => [],
        loadWakeStatus: async () => null,
      };
      const response = await buildApp(createServices({ operationsAttentionRuntimeReads } as never), [
        "projection-operations.view",
      ]).request("/operations-attention");
      expect((await response.json()).sources[2]).toMatchObject({
        id: "wake-stalled-job",
        status: "unavailable",
        reason: "wake status unavailable",
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("marks projection sources not-mounted when the host port is absent", async () => {
    const response = await buildApp(createServices(), ["projection-operations.view"]).request("/operations-attention");
    const body = await response.json();
    expect(body.degraded).toBe(true);
    expect(body.sources).toEqual([
      {
        id: "projection-poison-event",
        status: "unavailable",
        itemCount: 0,
        total: "unknown",
        reason: "not-mounted",
      },
      {
        id: "projection-blocked-stream",
        status: "unavailable",
        itemCount: 0,
        total: "unknown",
        reason: "not-mounted",
      },
      {
        id: "wake-stalled-job",
        status: "unavailable",
        itemCount: 0,
        total: "unknown",
        reason: "not-mounted",
      },
    ]);
  });
});
