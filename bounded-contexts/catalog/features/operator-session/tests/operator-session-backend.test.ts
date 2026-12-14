import { expect, it, vi } from "vitest";
import { withPgTransaction, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { withOperatorSessionBackend } from "../api/operation";

function failingBackend(options: { contended?: number; idleInTransactionSessionTimeoutMillis?: number } = {}) {
  const statements: string[] = [];
  const release = vi.fn();
  let contended = options.contended ?? 0;
  const client: PgPoolClient = {
    async query<Row>(sql: string) {
      statements.push(sql);
      if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ locked: contended-- <= 0 } as Row] };
      if (sql === "synthetic failure") throw new Error("synthetic driver failure");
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

it("discards the lock transaction after a failed statement and preserves the caller's fixed failure", async () => {
  const fake = failingBackend();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failure = new Error("scope-observations-unavailable");
  try {
    await expect(
      withOperatorSessionBackend(fake.pool, async (bound) => {
        try {
          await withPgTransaction(bound, (transaction) => transaction.query("synthetic failure"));
        } catch {
          await expect(bound.query("SELECT forbidden after failure")).rejects.toMatchObject({
            code: "custody-unavailable",
          });
          throw failure;
        }
      }),
    ).rejects.toBe(failure);
    expect(fake.statements).not.toContain("SELECT forbidden after failure");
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
