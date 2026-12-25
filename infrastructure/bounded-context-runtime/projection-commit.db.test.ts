import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPostgresEventStore,
  isPgRetryableTransientError,
  PgTransactionRolledBackError,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import {
  createProjectionAwarePool,
  runInProjectionDbContext,
  withProjectionTransaction,
} from "./projection-transactions";
import { bootstrapContextDatabase } from "./schema";
import { createSubscriptionRunner } from "./subscriptions";
import {
  closeMultiContextTestPools,
  createAccountUserTestRequestContext,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "./test-support";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

describeDb("a projection transaction whose handler swallowed a failed statement", () => {
  let pools: Readonly<Record<"marketplace" | "ordering", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["marketplace", "ordering"], "projection_commit");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.ordering.query("CREATE TABLE written (id text PRIMARY KEY)");
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  const write = (db: PgQueryable, id: string) => db.query("INSERT INTO written (id) VALUES ($1)", [id]);
  const written = async () =>
    (await pools.ordering.query<{ id: string }>("SELECT id FROM written ORDER BY id")).rows.map(({ id }) => id);
  const swallowFailure = (db: PgQueryable) => db.query("SELECT 1 / 0").catch(() => undefined);
  const inHandler = <T>(work: (db: PgTransactionalPool) => Promise<T>) =>
    withProjectionTransaction(pools.ordering, undefined, (client) =>
      runInProjectionDbContext(client, () => work(createProjectionAwarePool(pools.ordering))),
    );

  it("refuses to report writes that were not made", async () => {
    const afterCommit = vi.fn(async () => undefined);
    const failure = await inHandler(async (db) => {
      await write(db, "lost");
      db.runAfterCommit!("work", afterCommit);
      await swallowFailure(db);
      return "written";
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PgTransactionRolledBackError);
    expect(isPgRetryableTransientError(failure)).toBe(false);
    expect(afterCommit).not.toHaveBeenCalled();
    expect(await written()).toEqual([]);
    // The backend goes back to the pool outside any transaction.
    await write(pools.ordering, "next");
    expect(await written()).toEqual(["next"]);
  });

  it("refuses a nested transaction's commit without ending the enclosing one", async () => {
    let nested: unknown;
    await inHandler(async (db) => {
      await write(db, "before");
      nested = await withPgTransaction(db, async (client) => {
        await write(client, "lost");
        await swallowFailure(client);
      }).catch((error: unknown) => error);
      await write(db, "after");
    });

    expect(nested).toBeInstanceOf(PgTransactionRolledBackError);
    expect(await written()).toEqual(["after", "before"]);
  });

  it("undoes the work around a nested transaction that was refused", async () => {
    await expect(
      inHandler(async (db) => {
        await write(db, "before");
        await withPgTransaction(db, async (client) => {
          await swallowFailure(client);
        }).catch(() => undefined);
        await write(db, "after");
        throw new Error("handler failed");
      }),
    ).rejects.toThrow("handler failed");

    expect(await written()).toEqual([]);
  });

  it("answers a nested COMMIT and ROLLBACK as PostgreSQL would", async () => {
    await inHandler(async (db) => {
      const client = await db.connect();
      await client.query("BEGIN");
      expect(await client.query("COMMIT")).toMatchObject({ command: "COMMIT" });
      await client.query("BEGIN");
      await swallowFailure(client);
      expect(await client.query("COMMIT")).toMatchObject({ command: "ROLLBACK" });
      // Ending more than it began must not reach the enclosing transaction.
      expect(await client.query("ROLLBACK")).toMatchObject({ command: "ROLLBACK" });
      await expect(client.query("COMMIT")).rejects.toThrow("no transaction to commit");
      await write(db, "kept");
    });
    expect(await written()).toEqual(["kept"]);
  });

  it.each(["projection", "reaction"] as const)(
    "blocks only the stream whose %s lost a nested write, and lets the others through",
    async (handlerKind) => {
      for (const contextName of ["marketplace", "ordering"] as const) {
        await bootstrapContextDatabase({ contextName, schemaSql: "" }, pools[contextName]);
      }
      const source = createPostgresEventStore({ pool: pools.marketplace });
      for (const id of ["first", "faulty", "last"]) {
        await source.appendToStream({
          streamId: `marketplace.offer-${id}`,
          expectedVersion: "no_stream",
          context: createAccountUserTestRequestContext().context!,
          events: [{ eventType: "marketplace.offer.accepted", payload: { id } }],
        });
      }
      const target = createProjectionAwarePool(pools.ordering);
      const runner = createSubscriptionRunner("ordering", pools.ordering, pools.marketplace, {
        subscriptionName: "ordering.nested",
        projectionName: "ordering.nested",
        sourceContextName: "marketplace",
        subscriptionVersion: 1,
        handlerKind,
        errorPolicy: "strict-per-stream",
        eventTypes: ["marketplace.offer.accepted"],
        handlers: {
          "marketplace.offer.accepted": async (event) => {
            const { id } = event.data as { id: string };
            await withPgTransaction(target, async (client) => {
              await write(client, id);
              if (id === "faulty") await swallowFailure(client);
            });
          },
        },
      });

      await runner.runOnce();

      expect(await written()).toEqual(["first", "last"]);
      expect(await runner.refreshStatus()).toMatchObject({
        outstandingEventCount: "0",
        blockedStreamCount: 1,
        poisonEventCount: 1,
      });
      const applications = await pools.ordering.query<{ status: string }>(
        "SELECT status FROM event_subscription_applications WHERE projection_key = $1 ORDER BY status",
        [runner.checkpointKey],
      );
      expect(applications.rows.map(({ status }) => status)).toEqual(["applied", "applied", "poison"]);
    },
  );
});
