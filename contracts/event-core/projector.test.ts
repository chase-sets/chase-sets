import { describe, expect, it, vi } from "vitest";
import { createProjectionHandlerSet, createTransactionalProjectorHandlerMap } from "./projector";
import { buildTransportEvent } from "./test-support";
import type { TransportEvent } from "./transport";

const event: TransportEvent = buildTransportEvent(
  "catalog.catalog-item.published",
  {},
  {
    id: "evt_test",
    streamId: "catalog.item-cat_test",
    tenantId: "tnt_test",
    audit: { performedByUserId: "user_test", forAccountId: "account_test" },
    timing: { occurredAt: "2026-05-26T00:00:00.000Z", recordedAt: "2026-05-26T00:00:00.000Z" },
  },
);

describe("projection of the native host", () => {
  const eventTypes = ["authenticity.case.opened"];
  const handlers = { "authenticity.case.opened": async () => undefined };

  it("names its events and has no handlers", () => {
    const set = createProjectionHandlerSet({ projectionName: "cases", handlers: {}, eventTypes, nativeHost: true });
    expect(set).toMatchObject({ nativeHost: true, eventTypes, handlers: {} });
    expect(createProjectionHandlerSet({ projectionName: "cases", handlers })).not.toHaveProperty("nativeHost");
  });

  it("is refused without events, with a handler, or applied with the commit", () => {
    for (const config of [
      { handlers: {} },
      { handlers: {}, eventTypes: [] },
      { handlers, eventTypes },
      { handlers: {}, eventTypes, inlineApply: true },
    ])
      expect(() => createProjectionHandlerSet({ projectionName: "cases", nativeHost: true, ...config })).toThrow(
        "must name its event types and register no handlers",
      );
  });
});

describe("transactional projection handlers", () => {
  it("requires the transaction-scoped projection database", async () => {
    const handler = vi.fn(async () => undefined);
    const handlers = createTransactionalProjectorHandlerMap({
      "catalog.catalog-item.published": handler,
    });

    await expect(handlers["catalog.catalog-item.published"]?.(event)).rejects.toThrow(
      "requires the transaction-scoped projection database",
    );

    const db = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    };
    const throwIfLeaseLost = vi.fn();
    await handlers["catalog.catalog-item.published"]?.(event, { db, throwIfLeaseLost });

    expect(handler).toHaveBeenCalledWith(event, { db, throwIfLeaseLost });
    const readSourceStreamHistory = vi.fn(async () => [event]);
    await handlers["catalog.catalog-item.published"]?.(event, { db, throwIfLeaseLost, readSourceStreamHistory });
    expect(handler).toHaveBeenLastCalledWith(event, { db, throwIfLeaseLost, readSourceStreamHistory });
    expect(await readSourceStreamHistory()).toEqual([event]);
  });
});
