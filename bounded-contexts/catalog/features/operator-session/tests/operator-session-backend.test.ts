import { expect, it, vi } from "vitest";
import { withPgTransaction, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { guardSamePoolReentry } from "@chase-sets/event-core-postgres/same-pool-reentry-guard";
import { takeSamePoolReentryViolations } from "@chase-sets/event-core-postgres/same-pool-reentry-test-support";
import { withOperatorSessionBackend } from "../api/operation";

function failingBackend(
  options: { contended?: number; idleInTransactionSessionTimeoutMillis?: number; lostConnectionOn?: string } = {},
) {
  const statements: string[] = [];
  const release = vi.fn();
  let contended = options.contended ?? 0;
  const client: PgPoolClient = {
    async query<Row>(sql: string) {
      statements.push(sql);
      if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: contended-- <= 0 } as Row] };
      if (sql === "synthetic failure") throw new Error("synthetic driver failure");
      if (sql === options.lostConnectionOn)
        throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" });
      return { rows: [] as Row[] };
    },
    release,
  };
  const pool: PgTransactionalPool = {
    query: client.query,
    connect: async () => client,
    idleInTransactionSessionTimeoutMillis: options.idleInTransactionSessionTimeoutMillis,
  };
  return { pool, release, statements };
}

it("tracks a raw-pool checkout from a transaction using the bound savepoint client", async () => {
  const { pool } = failingBackend();
  guardSamePoolReentry(pool);
  await withOperatorSessionBackend(pool, (bound) =>
    withPgTransaction(bound, async () => {
      await bound.query("SELECT on held client");
      const second = await pool.connect();
      second.release();
    }),
  );
  expect(takeSamePoolReentryViolations()).toHaveLength(1);
});

it("holds the lock in one transaction and runs nested transactions as savepoints inside it", async () => {
  const fake = failingBackend({ idleInTransactionSessionTimeoutMillis: 15_000 });
  await expect(
    withOperatorSessionBackend(fake.pool, async (bound) => {
      await bound.query("SELECT outside nested transaction");
      return withPgTransaction(bound, async (transaction) => {
        await transaction.query("SELECT inside nested transaction");
        return "done";
      });
    }),
  ).resolves.toBe("done");
  expect(fake.statements).toEqual([
    "BEGIN",
    "SELECT set_config('idle_in_transaction_session_timeout', $1, true)",
    "SELECT pg_try_advisory_xact_lock($1::bigint) AS locked",
    "SELECT outside nested transaction",
    expect.stringMatching(/^SAVEPOINT operator_session_\d+$/),
    "SELECT set_config('idle_in_transaction_session_timeout', $1, true)",
    "SELECT inside nested transaction",
    expect.stringMatching(/^RELEASE SAVEPOINT operator_session_\d+$/),
    "COMMIT",
  ]);
  expect(fake.statements).not.toContainEqual(expect.stringContaining("pg_advisory_unlock"));
  expect(fake.release).toHaveBeenCalledWith(undefined);
});

it("retries a contended lock in a fresh transaction so a waiter never holds a backend between attempts", async () => {
  const fake = failingBackend({ contended: 2 });
  await expect(withOperatorSessionBackend(fake.pool, async () => "done")).resolves.toBe("done");
  const lock = "SELECT pg_try_advisory_xact_lock($1::bigint) AS locked";
  expect(fake.statements).toEqual(["BEGIN", lock, "ROLLBACK", "BEGIN", lock, "ROLLBACK", "BEGIN", lock, "COMMIT"]);
});

it("commits writes a nested transaction committed before a business refusal", async () => {
  const fake = failingBackend();
  const refusal = new Error("authority-lost");
  await expect(
    withOperatorSessionBackend(fake.pool, async (bound) => {
      await withPgTransaction(bound, (transaction) => transaction.query("UPDATE synthetic revoke"));
      throw refusal;
    }),
  ).rejects.toBe(refusal);
  expect(fake.statements.at(-1)).toBe("COMMIT");
  expect(fake.release).toHaveBeenCalledWith(undefined);
});

it("rolls back a nested transaction to its savepoint when its work refuses", async () => {
  const fake = failingBackend();
  const refusal = new Error("grant-invalid");
  await expect(
    withOperatorSessionBackend(fake.pool, async (bound) => {
      await withPgTransaction(bound, async (transaction) => {
        await transaction.query("UPDATE synthetic grant");
        throw refusal;
      }).catch(() => undefined);
      return "after refusal";
    }),
  ).resolves.toBe("after refusal");
  const savepoint = fake.statements.find((sql) => sql.startsWith("SAVEPOINT "))!.slice("SAVEPOINT ".length);
  expect(fake.statements.slice(-3)).toEqual([
    `ROLLBACK TO SAVEPOINT ${savepoint}`,
    `RELEASE SAVEPOINT ${savepoint}`,
    "COMMIT",
  ]);
});

it("rolls a failed statement back to its savepoint so the caller can record the failure and commit", async () => {
  const fake = failingBackend();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failure = new Error("scope-observations-unavailable");
  try {
    await expect(
      withOperatorSessionBackend(fake.pool, async (bound) => {
        try {
          await withPgTransaction(bound, async (transaction) => {
            await transaction.query("synthetic failure");
          });
        } catch (error) {
          expect(error).toMatchObject({ code: "custody-unavailable" });
          await bound.query("UPDATE synthetic failed run");
          throw failure;
        }
      }),
    ).rejects.toBe(failure);
    const savepoint = fake.statements.find((sql) => sql.startsWith("SAVEPOINT "))!.slice("SAVEPOINT ".length);
    expect(fake.statements.slice(-5)).toEqual([
      "synthetic failure",
      `ROLLBACK TO SAVEPOINT ${savepoint}`,
      `RELEASE SAVEPOINT ${savepoint}`,
      "UPDATE synthetic failed run",
      "COMMIT",
    ]);
    expect(fake.release).toHaveBeenCalledWith(undefined);
  } finally {
    warn.mockRestore();
  }
});

it("refuses statements in a failed savepoint until it rolls back, and refuses to commit it", async () => {
  const fake = failingBackend();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(
      withOperatorSessionBackend(fake.pool, async (bound) => {
        const client = await bound.connect();
        await client.query("BEGIN");
        await expect(client.query("synthetic failure")).rejects.toMatchObject({ code: "custody-unavailable" });
        await expect(client.query("SELECT after failure")).rejects.toMatchObject({ code: "custody-unavailable" });
        await client.query("COMMIT");
        return "not a success";
      }),
    ).rejects.toMatchObject({ code: "custody-unavailable" });
    expect(fake.statements).not.toContain("SELECT after failure");
    expect(fake.statements).not.toContainEqual(expect.stringMatching(/^RELEASE SAVEPOINT/));
    expect(fake.statements).not.toContain("COMMIT");
    expect(fake.release).toHaveBeenCalledWith(expect.objectContaining({ code: "custody-unavailable" }));
  } finally {
    warn.mockRestore();
  }
});

it("discards the lock transaction when a statement inside a savepoint loses its connection", async () => {
  const fake = failingBackend({ lostConnectionOn: "SELECT lost connection" });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(
      withOperatorSessionBackend(fake.pool, async (bound) => {
        await withPgTransaction(bound, (transaction) => transaction.query("SELECT lost connection")).catch(
          () => undefined,
        );
        return "not a success";
      }),
    ).rejects.toMatchObject({ code: "custody-unavailable" });
    expect(fake.statements).not.toContainEqual(expect.stringMatching(/^ROLLBACK TO SAVEPOINT/));
    expect(fake.statements).not.toContain("COMMIT");
    expect(fake.release).toHaveBeenCalledWith(expect.objectContaining({ code: "custody-unavailable" }));
  } finally {
    warn.mockRestore();
  }
});

it("never returns success after a swallowed backend failure", async () => {
  const fake = failingBackend();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(
      withOperatorSessionBackend(fake.pool, async (bound) => {
        await bound.query("synthetic failure").catch(() => undefined);
        return "not a success";
      }),
    ).rejects.toMatchObject({ code: "custody-unavailable" });
    expect(fake.statements).not.toContain("COMMIT");
    expect(fake.release).toHaveBeenCalledWith(expect.objectContaining({ code: "custody-unavailable" }));
  } finally {
    warn.mockRestore();
  }
});

it("never commits a nested transaction its work left open", async () => {
  const fake = failingBackend();
  await expect(
    withOperatorSessionBackend(fake.pool, async (bound) => {
      const client = await bound.connect();
      await client.query("BEGIN");
      await client.query("UPDATE synthetic unfinished");
      return "not a success";
    }),
  ).rejects.toMatchObject({ code: "custody-unavailable" });
  expect(fake.statements).not.toContain("COMMIT");
  expect(fake.release).toHaveBeenCalledWith(expect.objectContaining({ code: "custody-unavailable" }));
});

it.each(["COMMIT", "ROLLBACK", "END", "BEGIN ISOLATION LEVEL SERIALIZABLE", "COMMIT AND CHAIN"])(
  "refuses %s outside a nested transaction so work cannot end the lock transaction",
  async (statement) => {
    const fake = failingBackend();
    await expect(
      withOperatorSessionBackend(fake.pool, async (bound) => {
        await bound.query(statement);
        return "not a success";
      }),
    ).rejects.toMatchObject({ code: "custody-unavailable" });
    expect(fake.statements).not.toContain(statement);
  },
);
