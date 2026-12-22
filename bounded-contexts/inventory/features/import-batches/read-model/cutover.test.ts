import { describe, expect, it, vi } from "vitest";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createInventoryCutoverAuthorityForPool } from "../../../support/runtime-support/services";
import { activateCutoverBaseline, readCutoverOutboundHold } from "./cutover";

describe("inventory cutover authority", () => {
  it("refuses activation until the seller confirms the old writer stopped", async () => {
    const db = { query: vi.fn() } as unknown as PgQueryable;
    await expect(
      activateCutoverBaseline(db, { accountId: "account", runId: "run", oldWriterStopped: false }),
    ).rejects.toMatchObject({ reason: "old-writer-not-stopped" });
    expect(db.query).not.toHaveBeenCalled();
  });

  it("holds outbound writes while the baseline awaits its post-stop shadow", async () => {
    const db = {
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            account_id: "account",
            baseline_id: "baseline",
            run_id: "run",
            source: "ledger",
            digest: "d".repeat(64),
            status: "awaiting-shadow",
            old_writer_stopped_at: "2026-12-17T00:00:00.000Z",
            shadow_batch_id: null,
            shadow_verified_at: null,
            drift: null,
          },
        ],
      }),
    } as unknown as PgQueryable;
    await expect(readCutoverOutboundHold(db, "account")).resolves.toEqual({ held: true, reason: "cutover" });
  });

  it("leaves accounts without a cutover baseline on the existing outbound path", async () => {
    const db = { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as PgQueryable;
    await expect(readCutoverOutboundHold(db, "account")).resolves.toEqual({ held: false, reason: null });
  });

  it("reads through the caller's transaction only when both contexts share one pool", async () => {
    const queryable = () => ({ query: vi.fn().mockResolvedValue({ rows: [] }), connect: vi.fn() });
    const [inventory, channels, transaction] = [queryable(), queryable(), queryable()];
    const read = (callerPool: ReturnType<typeof queryable>) =>
      createInventoryCutoverAuthorityForPool(
        inventory as unknown as PgTransactionalPool,
        callerPool as unknown as PgTransactionalPool,
      ).readOutboundHold("account", transaction as unknown as PgQueryable);

    await read(inventory);
    expect(transaction.query).toHaveBeenCalledTimes(1);
    expect(inventory.query).not.toHaveBeenCalled();

    // A separate Inventory database has no such table, so the Channels transaction must not be asked.
    await read(channels);
    expect(transaction.query).toHaveBeenCalledTimes(1);
    expect(inventory.query).toHaveBeenCalledTimes(1);
  });
});
