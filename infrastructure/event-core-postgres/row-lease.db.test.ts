import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createIsolatedPostgresTestSchema, type IsolatedPostgresTestSchema } from "./postgres-db-test-support";
import { createPgPool } from "./pool";
import { RowLeaseLostError, rowLeaseTableSql, tryWithRowLease, withRowLease } from "./row-lease";
import type { PgQueryable, PgTransactionalPool } from "./types";

const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for row lease DB proof.");
const describeDb = adminUrl ? describe : describe.skip;
type EndablePool = PgTransactionalPool & Readonly<{ end: () => Promise<void> }>;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

// A one-connection client pool stands in for a size-1 PgBouncer transaction pool: every caller shares one
// backend, so a session advisory lock would be reentrant here, and a held connection would block other callers.
describeDb("row leases on one shared connection", { timeout: 30_000 }, () => {
  let schema: IsolatedPostgresTestSchema;
  let single: EndablePool;
  const table = "row_lease_proof_leases";
  const options = { table, key: "synthetic-key", ttlMs: 30_000 } as const;

  beforeAll(async () => {
    schema = await createIsolatedPostgresTestSchema(adminUrl!, "row_lease");
    await schema.pool.query(rowLeaseTableSql(table));
    const url = new URL(adminUrl!);
    url.searchParams.set("options", `-c search_path=${schema.schemaName}`);
    single = createPgPool(url.toString(), { max: 1, connectionTimeoutMillis: 3_000 }) as EndablePool;
  });
  beforeEach(async () => {
    await schema.pool.query(`TRUNCATE ${table}`);
  });
  afterAll(async () => {
    await single?.end();
    await schema?.close();
  });

  const rows = async () =>
    (await schema.pool.query<{ lease_key: string }>(`SELECT lease_key FROM ${table} ORDER BY lease_key`)).rows;

  it("shows a session advisory lock is reentrant on a shared backend, which is why leases replace it", async () => {
    const take = async () =>
      (
        await single.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended('row-lease-proof', 0)) AS locked",
        )
      ).rows[0]!.locked;
    try {
      expect(await take()).toBe(true);
      expect(await take()).toBe(true);
    } finally {
      await single.query("SELECT pg_advisory_unlock_all()");
    }
  });

  it("excludes a second holder on the shared backend and frees the connection while held", async () => {
    const entered = gate();
    const finish = gate();
    const first = tryWithRowLease(single, options, async () => {
      entered.open();
      await finish.opened;
      return "first";
    });
    await entered.opened;
    try {
      expect(await rows()).toEqual([{ lease_key: "synthetic-key" }]);
      const second = vi.fn(async () => "second");
      expect(await tryWithRowLease(single, options, second)).toEqual({ acquired: false });
      expect(second).not.toHaveBeenCalled();
      expect(await tryWithRowLease(single, { ...options, key: "other-key" }, async () => "other")).toEqual({
        acquired: true,
        value: "other",
      });
    } finally {
      finish.open();
    }
    expect(await first).toEqual({ acquired: true, value: "first" });
    expect(await rows()).toEqual([]);
    expect(await tryWithRowLease(single, options, async () => "after")).toEqual({ acquired: true, value: "after" });
  });

  it("sweeps other keys' long-expired leases when acquiring", async () => {
    await schema.pool.query(
      `INSERT INTO ${table} (lease_key, holder_id, expires_at) VALUES
       ('crashed-key', 'crashed-holder', clock_timestamp() - interval '2 hours'),
       ('recent-key', 'recent-holder', clock_timestamp() - interval '1 minute'),
       ('live-key', 'live-holder', clock_timestamp() + interval '1 hour')`,
    );
    expect(await tryWithRowLease(single, options, async () => rows())).toEqual({
      acquired: true,
      value: [{ lease_key: "live-key" }, { lease_key: "recent-key" }, { lease_key: "synthetic-key" }],
    });
    expect(await rows()).toEqual([{ lease_key: "live-key" }, { lease_key: "recent-key" }]);
  });

  it("releases the lease when the work fails", async () => {
    const failure = new Error("synthetic work failure");
    await expect(
      tryWithRowLease(single, options, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await rows()).toEqual([]);
  });

  it("serializes waiting holders in order of release", async () => {
    const order: string[] = [];
    const entered = gate();
    const finish = gate();
    const first = withRowLease(single, { ...options, pollIntervalMs: 20 }, async () => {
      order.push("first:start");
      entered.open();
      await finish.opened;
      order.push("first:end");
    });
    await entered.opened;
    let attempts = 0;
    const counting: PgQueryable = {
      query: ((sql: string, values?: readonly unknown[]) => {
        if (sql.includes("INSERT INTO")) attempts += 1;
        return single.query(sql, values);
      }) as PgQueryable["query"],
    };
    const second = withRowLease(counting, { ...options, pollIntervalMs: 20 }, async () => {
      order.push("second");
    });
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(3));
    expect(order).toEqual(["first:start"]);
    finish.open();
    await Promise.all([first, second]);
    expect(order).toEqual(["first:start", "first:end", "second"]);
    expect(await rows()).toEqual([]);
  });

  it("lets a new holder take over an expired lease, and the old holder then sees the loss", async () => {
    const renewed = gate();
    const lost = gate();
    const finish = gate();
    const stale = tryWithRowLease(single, { ...options, renewIntervalMs: 50 }, async (lease) => {
      await renewed.opened;
      await vi.waitFor(() => expect(() => lease.throwIfLost()).toThrow(RowLeaseLostError), { timeout: 5_000 });
      lost.open();
      await finish.opened;
      return "stale";
    });
    await vi.waitFor(async () => expect(await rows()).toEqual([{ lease_key: "synthetic-key" }]));
    await schema.pool.query(`UPDATE ${table} SET expires_at = clock_timestamp() - interval '1 second'`);
    const takeover = await tryWithRowLease(single, options, async () => {
      renewed.open();
      await lost.opened;
      return "takeover";
    });
    expect(takeover).toEqual({ acquired: true, value: "takeover" });
    finish.open();
    expect(await stale).toEqual({ acquired: true, value: "stale" });
    expect(await rows()).toEqual([]);
  });
});
