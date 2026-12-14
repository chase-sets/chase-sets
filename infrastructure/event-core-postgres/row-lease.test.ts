import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RowLeaseLostError, rowLeaseTableSql, tryWithRowLease, withRowLease } from "./row-lease";
import type { PgQueryable } from "./types";

type Statement = Readonly<{ sql: string; values: readonly unknown[] }>;

// A one-key lease table: acquisition succeeds while `holder` is null, renewal while the holder matches.
function leaseDb(options: Readonly<{ renew?: "confirm" | "refuse" | "fail"; release?: "ok" | "fail" }> = {}) {
  const statements: Statement[] = [];
  let holder: string | null = null;
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    statements.push({ sql, values });
    if (sql.includes("INSERT INTO")) {
      if (holder !== null) return { rows: [] };
      holder = values[1] as string;
      return { rows: [{ holder_id: holder }] };
    }
    if (sql.includes("UPDATE")) {
      if (options.renew === "fail") throw new Error("synthetic renewal failure");
      if (options.renew === "refuse" || holder !== values[1]) return { rows: [] };
      return { rows: [{ holder_id: holder }] };
    }
    if (sql.includes("DELETE FROM")) {
      if (options.release === "fail") throw new Error("synthetic release failure");
      if (holder === values[1]) holder = null;
      return { rows: [] };
    }
    return { rows: [] };
  });
  return {
    db: { query } as unknown as PgQueryable,
    statements,
    hold: (value: string | null) => {
      holder = value;
    },
    holder: () => holder,
    kinds: () => statements.map(({ sql }) => (sql.includes("INSERT INTO") ? "INSERT" : sql.trim().split(/\s+/)[0])),
  };
}

const options = { table: "synthetic_leases", key: "synthetic-key", ttlMs: 30_000 } as const;

describe("row leases", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates a keyed lease table and rejects unsafe table names before SQL", async () => {
    expect(rowLeaseTableSql("synthetic_leases")).toContain("CREATE TABLE IF NOT EXISTS synthetic_leases (");
    expect(() => rowLeaseTableSql("leases; DROP TABLE x")).toThrow("Invalid SQL identifier");
    const lease = leaseDb();
    await expect(tryWithRowLease(lease.db, { ...options, table: "bad-name" }, async () => 1)).rejects.toThrow(
      "Invalid SQL identifier",
    );
    await expect(tryWithRowLease(lease.db, { ...options, ttlMs: 0 }, async () => 1)).rejects.toThrow("ttlMs");
    await expect(
      tryWithRowLease(lease.db, { ...options, renewIntervalMs: options.ttlMs }, async () => 1),
    ).rejects.toThrow("shorter than ttlMs");
    expect(lease.statements).toEqual([]);
  });

  it("runs the work while held and releases the lease afterwards", async () => {
    const lease = leaseDb();
    const attempt = await tryWithRowLease(lease.db, options, async () => {
      expect(lease.holder()).not.toBeNull();
      return "done";
    });
    expect(attempt).toEqual({ acquired: true, value: "done" });
    expect(lease.kinds()).toEqual(["INSERT", "DELETE"]);
    expect(lease.statements[0]!.values).toEqual(["synthetic-key", lease.statements[1]!.values[1], 30_000]);
    expect(lease.holder()).toBeNull();
  });

  it("refuses at once without running the work while another holder has the lease", async () => {
    const lease = leaseDb();
    lease.hold("other-holder");
    const work = vi.fn(async () => "never");
    expect(await tryWithRowLease(lease.db, options, work)).toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
    expect(lease.kinds()).toEqual(["INSERT"]);
    expect(lease.holder()).toBe("other-holder");
  });

  it("releases the lease and preserves the work error, even when the release fails", async () => {
    const failure = new Error("synthetic work failure");
    const released = leaseDb();
    await expect(
      tryWithRowLease(released.db, options, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(released.kinds()).toEqual(["INSERT", "DELETE"]);
    expect(released.holder()).toBeNull();

    const unreleased = leaseDb({ release: "fail" });
    await expect(
      tryWithRowLease(unreleased.db, options, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it("reports a release failure after successful work", async () => {
    const lease = leaseDb({ release: "fail" });
    await expect(tryWithRowLease(lease.db, options, async () => "done")).rejects.toThrow("synthetic release failure");
  });

  it("renews the lease while the work runs and stops renewing once it settles", async () => {
    const lease = leaseDb();
    let finish!: () => void;
    const attempt = tryWithRowLease(
      lease.db,
      options,
      (held) =>
        new Promise<void>((resolve) => {
          finish = () => {
            held.throwIfLost();
            resolve();
          };
        }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lease.kinds()).toEqual(["INSERT", "UPDATE", "UPDATE", "UPDATE"]);
    finish();
    await expect(attempt).resolves.toEqual({ acquired: true, value: undefined });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lease.kinds()).toEqual(["INSERT", "UPDATE", "UPDATE", "UPDATE", "DELETE"]);
  });

  it("reports the lease lost once a renewal is refused", async () => {
    const lease = leaseDb({ renew: "refuse" });
    const attempt = tryWithRowLease(lease.db, options, async (held) => {
      held.throwIfLost();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(() => held.throwIfLost()).toThrow(RowLeaseLostError);
      return "observed";
    });
    await expect(attempt).resolves.toEqual({ acquired: true, value: "observed" });
    expect(lease.kinds()).toEqual(["INSERT", "UPDATE", "DELETE"]);
  });

  it("keeps the last confirmed expiry through failed renewals and reports loss once it passes", async () => {
    const lease = leaseDb({ renew: "fail" });
    const attempt = tryWithRowLease(lease.db, options, async (held) => {
      await vi.advanceTimersByTimeAsync(29_000);
      held.throwIfLost();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(() => held.throwIfLost()).toThrow(RowLeaseLostError);
      return "observed";
    });
    await expect(attempt).resolves.toEqual({ acquired: true, value: "observed" });
  });

  it("waits for a held lease and runs once the holder releases it", async () => {
    const lease = leaseDb();
    lease.hold("other-holder");
    const work = vi.fn(async () => "admitted");
    const waiting = withRowLease(lease.db, { ...options, pollIntervalMs: 250 }, work);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(work).not.toHaveBeenCalled();
    expect(lease.kinds().filter((kind) => kind === "INSERT").length).toBeGreaterThan(1);
    lease.hold(null);
    await vi.advanceTimersByTimeAsync(250);
    await expect(waiting).resolves.toBe("admitted");
    expect(work).toHaveBeenCalledOnce();
    expect(lease.holder()).toBeNull();
  });
});
