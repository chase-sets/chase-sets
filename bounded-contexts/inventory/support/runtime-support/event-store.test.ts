import { describe, expect, it, vi } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createInventoryEventReader, createInventoryEventStore } from "./event-store";
import { createInventoryMutationRuntime } from "./mutation-attempt";

describe("Inventory event store", () => {
  const pool = { query: vi.fn(), connect: vi.fn() } as unknown as PgTransactionalPool;
  const reads = ["readAll", "readStream", "readStreamInTransaction"];

  it("hands out no append that skips closing the stock reservations", () => {
    expect(Object.keys(createInventoryEventReader(pool)).sort()).toEqual(reads);
    const store = createInventoryEventStore(pool);
    expect(Object.keys(store).sort()).toEqual(["events", "stockReservations"]);
    const { events, stockReservations } = store;
    expect(Object.keys(events).sort()).toEqual(reads);
    // Features get this one: its two appends go through the reservations.
    expect(Object.keys(createInventoryMutationRuntime(pool, events, stockReservations).eventStore).sort()).toEqual([
      "appendToStream",
      "appendToStreams",
      "readAll",
      "readStream",
    ]);
  });
});
