import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RowLeaseContendedError,
  RowLeaseLostError,
  RowLeaseWaitTimeoutError,
  rowLeaseTableSql,
  tryWithRowLease,
  withRowLease,
} from "./row-lease";
import type { PgQueryable, PgTransactionalPool } from "./types";

type Statement = Readonly<{ sql: string; values: readonly unknown[] }>;

// A one-key lease table: acquisition succeeds while `holder` is null, renewal while the holder matches.
function leaseDb(
  options: Readonly<{
    renew?: "confirm" | "refuse" | "fail";
    release?: "ok" | "fail";
    acquireMs?: number;
    legacyFree?: boolean;
    // The next UPDATE succeeds on the server, but its response arrives this much later.
    delayNextUpdateMs?: number;
  }> = {},
) {
  const statements: Statement[] = [];
  let holder: string | null = null;
  let delayNextUpdateMs = options.delayNextUpdateMs;
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    statements.push({ sql, values });
    if (sql.includes("INSERT INTO")) {
      if (options.acquireMs) vi.advanceTimersByTime(options.acquireMs);
      if (holder !== null) return { rows: [] };
      holder = values[1] as string;
      return { rows: [{ holder_id: holder }] };
    }
    if (sql.includes("FOR SHARE")) return { rows: holder === values[1] ? [{ owned: 1 }] : [] };
    if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ free: options.legacyFree ?? true }] };
    if (sql.includes("UPDATE") && delayNextUpdateMs !== undefined && holder === values[1]) {
      const delayMs = delayNextUpdateMs;
      delayNextUpdateMs = undefined;
      vi.advanceTimersByTime(delayMs);
      return { rows: [{ holder_id: values[1] }] };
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
  const release = vi.fn();
  return {
    db: { query } as unknown as PgQueryable,
    pool: { query, connect: async () => ({ query, release }) } as unknown as PgTransactionalPool,
    release,
    statements,
    hold: (value: string | null) => {
      holder = value;
    },
    holder: () => holder,
    kinds: () =>
      statements.map(({ sql }) =>
        sql.includes("INSERT INTO")
          ? "INSERT"
          : sql.includes("FOR SHARE")
            ? "FENCE"
            : sql.includes("advisory_xact_lock")
              ? "LEGACY"
              : sql.trim().split(/\s+/)[0],
      ),
  };
}

const options = { table: "synthetic_leases", key: "synthetic-key", ttlMs: 30_000 } as const;

// Runs each statement through a fenced pool and returns those that ran in a fenced transaction.
async function fencedStatements(lease: ReturnType<typeof leaseDb>, statements: readonly string[]) {
  const fenced: string[] = [];
  await tryWithRowLease(lease.db, options, async (held) => {
    const pool = held.fencedPool(lease.pool);
    for (const sql of statements) {
      const before = lease.statements.length;
      await pool.query(sql);
      if (lease.kinds().slice(before).includes("BEGIN")) fenced.push(sql);
    }
  });
  return fenced;
}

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

  it("refuses, releases and never runs the work when acquisition outlasted the lease", async () => {
    const lease = leaseDb({ acquireMs: 30_000 });
    const work = vi.fn(async () => "never");
    expect(await tryWithRowLease(lease.db, options, work)).toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
    expect(lease.kinds()).toEqual(["INSERT", "DELETE"]);
    expect(lease.holder()).toBeNull();
  });

  it("confirms ownership on the server and reports a takeover before an external effect", async () => {
    const lease = leaseDb();
    const attempt = tryWithRowLease(lease.db, options, async (held) => {
      await held.confirm();
      lease.hold("other-holder");
      await expect(held.confirm()).rejects.toThrow(RowLeaseLostError);
      expect(() => held.throwIfLost()).toThrow(RowLeaseLostError);
      return "observed";
    });
    await expect(attempt).resolves.toEqual({ acquired: true, value: "observed" });
    expect(lease.kinds()).toEqual(["INSERT", "UPDATE", "UPDATE", "DELETE"]);
    expect(lease.holder()).toBe("other-holder");
  });

  it("refuses a confirmation whose successful response arrived after the expiry it set", async () => {
    // Renewals fail during the delay, so only the confirmation's own deadline can report the loss.
    const lease = leaseDb({ renew: "fail", delayNextUpdateMs: 30_000 });
    const remoteEffect = vi.fn();
    const attempt = tryWithRowLease(lease.db, options, async (held) => {
      await held.confirm();
      remoteEffect();
    });
    await expect(attempt).rejects.toThrow(RowLeaseLostError);
    expect(remoteEffect).not.toHaveBeenCalled();
    expect(lease.kinds()).toEqual(["INSERT", "UPDATE", "UPDATE", "DELETE"]);
  });

  it("accepts a confirmation whose response arrived before the expiry it set", async () => {
    const lease = leaseDb({ renew: "fail", delayNextUpdateMs: 29_000 });
    const remoteEffect = vi.fn();
    await tryWithRowLease(lease.db, options, async (held) => {
      await held.confirm();
      remoteEffect();
    });
    expect(remoteEffect).toHaveBeenCalledOnce();
  });

  it("fences a transaction on the held lease row and refuses it after a takeover", async () => {
    const lease = leaseDb();
    await tryWithRowLease(lease.db, options, async (held) => {
      await held.fenceInTransaction(lease.db);
      lease.hold("other-holder");
      await expect(held.fenceInTransaction(lease.db)).rejects.toThrow(RowLeaseLostError);
    });
    expect(lease.kinds()).toEqual(["INSERT", "FENCE", "FENCE", "DELETE"]);
    expect(lease.statements[1]!.sql).toMatch(/expires_at > clock_timestamp\(\)\s+FOR SHARE$/);
  });

  it("refuses a fenced transaction while a session lock holder of the previous release has the legacy key", async () => {
    const lease = leaseDb({ legacyFree: false });
    await tryWithRowLease(lease.db, { ...options, legacySessionLockKey: "legacy-key" }, async (held) => {
      const refusal = held.fenceInTransaction(lease.db);
      await expect(refusal).rejects.toBeInstanceOf(RowLeaseContendedError);
      await expect(refusal).rejects.toBeInstanceOf(RowLeaseLostError);
      await expect(refusal).rejects.toThrow("session advisory lock holder");
    });
    expect(lease.kinds()).toEqual(["INSERT", "FENCE", "LEGACY", "DELETE"]);
    expect(lease.statements[2]!.values).toEqual(["legacy-key"]);
  });

  it("fences writes through a fenced pool just before COMMIT and leaves plain reads alone", async () => {
    const lease = leaseDb();
    await tryWithRowLease(lease.db, { ...options, legacySessionLockKey: "legacy-key" }, async (held) => {
      const fenced = held.fencedPool(lease.pool);
      await fenced.query("SELECT synthetic_read");
      await fenced.query("CALL synthetic_write()");
      lease.hold("other-holder");
      await expect(fenced.query("CALL synthetic_write()")).rejects.toThrow(RowLeaseLostError);
    });
    expect(lease.kinds()).toEqual([
      "INSERT",
      "SELECT",
      "BEGIN",
      "CALL",
      "FENCE",
      "LEGACY",
      "COMMIT",
      "BEGIN",
      "CALL",
      "FENCE",
      "ROLLBACK",
      "DELETE",
    ]);
    expect(lease.statements[5]!.sql).toContain("pg_try_advisory_xact_lock_shared(");
    expect(lease.release).toHaveBeenCalledTimes(2);
  });

  it("fences every statement through a fenced pool except a SELECT with no parenthesis", async () => {
    const lease = leaseDb();
    const reads = [
      "SELECT updated_at FROM t",
      "  select a, b FROM t JOIN u ON u.id = t.id WHERE b = $1 AND c <> $2::text ORDER BY a LIMIT $3",
      "SELECT a FROM t WHERE b = $1 OR b IS NULL",
    ];
    const writes = [
      "  with x AS (SELECT 1) SELECT * FROM x",
      "WITH x AS MATERIALIZED (SELECT a FROM t) SELECT a FROM x WHERE a IN ($1, $2) AND NOT EXISTS (SELECT 1 FROM u)",
      "SELECT a FROM t JOIN LATERAL (SELECT b FROM u) v ON (true) WHERE (a = $1 OR a = ANY ($2))",
      "SELECT a FROM t WHERE b = -($1) OR b >= ($2)",
      "TABLE t",
      "WITH x AS (DELETE FROM t RETURNING 1) SELECT * FROM x",
      "SELECT * FROM t FOR UPDATE",
      "SELECT * FROM t FOR NO KEY UPDATE",
      "SELECT * FROM t FOR SHARE",
      "SELECT * FROM t FOR KEY SHARE",
      "SELECT a INTO archived FROM t",
      "SELECT synthetic_writer($1)",
      'SELECT "SyntheticWriter"($1)',
      "SELECT a FROM t WHERE b = synthetic_schema.synthetic_writer($1)",
      "SELECT count(*) FROM t",
      "SELECT 1; DELETE FROM t",
      "SELECT pg_try_advisory_lock(1)",
      "SELECT nextval('s')",
      "UPDATE t SET a = 1",
      "CALL synthetic_write()",
    ];
    expect(await fencedStatements(lease, [...reads, ...writes])).toEqual(writes);
    expect(lease.kinds().filter((kind) => kind === "COMMIT")).toHaveLength(writes.length);
  });

  it("fences a function call however a comment, qualifier, quote, keyword-like or non-ASCII name disguises it", async () => {
    const lease = leaseDb();
    const writes = [
      "SELECT a FROM t JOIN (SELECT b FROM u) v ON (true)",
      "WITH x AS MATERIALIZED (VALUES (1)) SELECT * FROM x",
      "SELECT materialized(values$arg) FROM (SELECT 1 AS values$arg) AS data",
      "SELECT join(select$x) FROM (SELECT 1 AS select$x) AS data",
      "SELECT lateral(with_x) FROM (SELECT 1 AS with_x) AS data",
      "SELECT public . lateral(1)",
      "SELECT public\n.\nlateral (1)",
      'SELECT "public" . "values"(1)',
      "SELECT a FROM t WHERE b IN (SELECT synthetic_writer($1))",
      "SELECT a FROM t WHERE b = ANY (ARRAY[synthetic_writer($1)])",
      "SELECT pg_advisory_lock /* x */ (1)",
      "SELECT pg_advisory_lock/**/(1)",
      "SELECT pg_advisory_lock /* outer /* nested */ still outer */ (1)",
      "SELECT pg_advisory_lock -- x\n(1)",
      "SELECT pg_advisory_lock--x\r\n(1)",
      "WITH x AS (SELECT pg_advisory_lock /* x */ (1)) SELECT * FROM x",
      "SELECT a FROM t WHERE b = synthetic_writer/* x */($1)",
      "SELECT /* harmless */ a FROM t",
      "SELECT a FROM t -- trailing",
      "SELECT pg_advisory_lock\n\t(1)",
      "SELECT pg_catalog.pg_advisory_lock(1)",
      'SELECT "pg_advisory_lock" (1)',
      'SELECT U&"pg_advisory_lock"(1)',
      "SELECT synthetic_writé(1)",
      "SELECT a FROM t WHERE b = join($1)",
      "SELECT a FROM t WHERE b = materialized ($1)",
      "SELECT a FROM t WHERE b = 1+synthetic_writer($1)",
    ];
    expect(await fencedStatements(lease, writes)).toEqual(writes);
  });

  it("probes the legacy session lock key when confirming before a remote effect", async () => {
    const lease = leaseDb();
    await tryWithRowLease(lease.db, { ...options, legacySessionLockKey: "legacy-key" }, async (held) => {
      await held.confirm();
    });
    expect(lease.kinds()).toEqual(["INSERT", "UPDATE", "LEGACY", "DELETE"]);
    expect(lease.statements[2]!.sql).toContain("pg_try_advisory_xact_lock_shared(hashtextextended($1, 0))");
    expect(lease.statements[2]!.values).toEqual(["legacy-key"]);

    const unkeyed = leaseDb();
    await tryWithRowLease(unkeyed.db, options, async (held) => {
      await held.confirm();
    });
    expect(unkeyed.kinds()).toEqual(["INSERT", "UPDATE", "DELETE"]);
  });

  it("refuses a confirmation while the legacy key is visibly held, without losing the lease", async () => {
    const lease = leaseDb({ legacyFree: false });
    const remoteEffect = vi.fn();
    await tryWithRowLease(lease.db, { ...options, legacySessionLockKey: "legacy-key" }, async (held) => {
      await expect(held.confirm().then(() => remoteEffect())).rejects.toBeInstanceOf(RowLeaseContendedError);
      held.throwIfLost();
    });
    expect(remoteEffect).not.toHaveBeenCalled();
    expect(lease.kinds()).toEqual(["INSERT", "UPDATE", "LEGACY", "DELETE"]);
  });

  it("backs off to the polling cap and stops a contended wait at its deadline", async () => {
    const lease = leaseDb();
    lease.hold("other-holder");
    const work = vi.fn();
    const waiting = withRowLease(
      lease.db,
      {
        ...options,
        pollIntervalMs: 100,
        backoff: { maxIntervalMs: 400, timeoutMs: 1200 },
      },
      work,
    );
    const refusal = expect(waiting).rejects.toBeInstanceOf(RowLeaseWaitTimeoutError);
    await vi.advanceTimersByTimeAsync(1199);
    // Probes at 0, 100, 300, 700 and 1100ms, never again at the deadline.
    expect(lease.kinds()).toEqual(Array(5).fill("INSERT"));
    await vi.advanceTimersByTimeAsync(1);
    await refusal;
    expect(lease.kinds()).toHaveLength(5);
    expect(work).not.toHaveBeenCalled();
    expect(lease.holder()).toBe("other-holder");
  });

  it.each(["ok", "fail"] as const)("keeps a late acquisition retryable when release is %s", async (release) => {
    const lease = leaseDb({ acquireMs: 1201, release });
    const work = vi.fn();
    await expect(
      withRowLease(
        lease.db,
        {
          ...options,
          pollIntervalMs: 100,
          backoff: { maxIntervalMs: 400, timeoutMs: 1200 },
        },
        work,
      ),
    ).rejects.toBeInstanceOf(RowLeaseWaitTimeoutError);
    expect(work).not.toHaveBeenCalled();
    if (release === "ok") expect(lease.holder()).toBeNull();
    else expect(lease.holder()).not.toBeNull();
    expect(lease.kinds()).toEqual(["INSERT", "DELETE"]);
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
