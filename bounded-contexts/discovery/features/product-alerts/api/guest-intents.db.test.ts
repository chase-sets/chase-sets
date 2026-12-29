import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as discoveryModule } from "../../../index";
import { createProductAlertRuntime } from "./runtime";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for the guest Product Alert DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

const OWNER = "anon_db_1";
const context = {
  tenantId: "tnt_discovery" as never,
  audit: { performedByUserId: "usr_buyer" as never, forAccountId: "acc_buyer" as never },
};

let pool: PgTransactionalPool;

/** What an API process holds; `db` and `eventStore` let a test stop it between two writes. */
function apiProcess(parts: { db?: PgQueryable; eventStore?: EventStore } = {}) {
  return createProductAlertRuntime({
    eventStore: parts.eventStore ?? createPostgresEventStore({ pool }),
    checkpointStore: undefined as never,
    db: parts.db ?? pool,
    pool,
  });
}

const save = (item: number, anonymousOwnerId = OWNER) =>
  apiProcess().createAnonymousProductAlertIntent({
    anonymousOwnerId,
    sourcePath: `/items/card-${item}?market=watch`,
    marketSide: "listing",
    catalogItemId: `cat_${item}`,
    productId: `cat_${item}::`,
    selectedOptions: [],
    thresholdAmount: "20.00",
    thresholdCurrencyCode: "USD",
  });

const claim = (intentId: string, runtime = apiProcess()) =>
  runtime.claimAnonymousProductAlertIntent({ anonymousOwnerId: OWNER, intentId, accountId: "acc_buyer" }, context);

async function intents(anonymousOwnerId = OWNER) {
  const found = await pool.query<{ status: string; claimed_alert_id: string | null }>(
    "SELECT status, claimed_alert_id FROM discovery_anonymous_product_alert_intents WHERE anonymous_owner_id = $1",
    [anonymousOwnerId],
  );
  return found.rows;
}

async function createdAlertIds() {
  const found = await pool.query<{ id: string }>(
    "SELECT payload->>'alertId' AS id FROM event_store_events WHERE event_type = 'discovery.product-alert.created'",
    [],
  );
  return found.rows.map((row) => row.id);
}

describeDb("guest Product Alert intents", () => {
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["discovery"], "discovery_guest_alerts");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).discovery;
    await resetMultiContextTestSchemas({ discovery: pool });
    await bootstrapContextDatabase(discoveryModule, pool);
    await pool.query(
      `INSERT INTO discovery_item_detail_pages (catalog_item_id, status)
       SELECT 'cat_' || n, 'active' FROM generate_series(1, 40) AS n`,
      [],
    );
  }, 120_000);

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  beforeEach(async () => {
    await pool.query("DELETE FROM discovery_anonymous_product_alert_intents", []);
    await pool.query("DELETE FROM event_store_streams", []);
  });

  it("creates the alert on the next try when a process stops right after it claimed the intent", async () => {
    const { intent_id: intentId } = await save(1);
    const stopped: PgQueryable = {
      query: async (sql: string, params?: readonly unknown[]) => {
        const result = await pool.query(sql, params);
        if (sql.includes("SET status = 'claimed'")) throw new Error("The process stopped.");
        return result as never;
      },
    };
    await expect(claim(intentId, apiProcess({ db: stopped }))).rejects.toThrow("The process stopped.");
    const [stored] = await intents();
    expect(stored!.status).toBe("claimed");
    expect(await createdAlertIds()).toEqual([]);

    const answers = await Promise.all([claim(intentId), claim(intentId), claim(intentId)]);

    expect(answers.map((answer) => answer.claimed_alert_id)).toEqual(Array(3).fill(stored!.claimed_alert_id));
    expect(await createdAlertIds()).toEqual([stored!.claimed_alert_id]);
  });

  it("keeps one alert when the answer to its append is lost", async () => {
    const { intent_id: intentId } = await save(1);
    const store = createPostgresEventStore({ pool });
    const eventStore: EventStore = {
      ...store,
      appendToStream: async (input) => {
        await store.appendToStream(input);
        throw new Error("Connection terminated unexpectedly");
      },
    };

    const answer = await claim(intentId, apiProcess({ eventStore }));
    await claim(intentId);

    expect(await createdAlertIds()).toEqual([answer.claimed_alert_id]);
    expect(await intents()).toEqual([{ status: "claimed", claimed_alert_id: answer.claimed_alert_id }]);
  });

  it("claims an intent once for concurrent requests", async () => {
    const { intent_id: intentId } = await save(1);

    const answers = await Promise.all(Array.from({ length: 6 }, () => claim(intentId)));

    expect(new Set(answers.map((answer) => answer.claimed_alert_id)).size).toBe(1);
    expect(await createdAlertIds()).toEqual([answers[0]!.claimed_alert_id]);
  });

  it("keeps at most 20 intents for a guest who saves many at once, and leaves other guests alone", async () => {
    for (let item = 1; item <= 15; item += 1) await save(item);

    const answers = await Promise.allSettled([
      ...Array.from({ length: 15 }, (_, index) => save(16 + index)),
      save(16, "anon_db_2"),
    ]);

    const refused = answers.filter((answer) => answer.status === "rejected");
    expect(refused).toHaveLength(10);
    for (const { reason } of refused) expect(reason.message).toContain("Too many saved Watch alerts.");
    expect(await intents()).toHaveLength(20);
    expect(await intents("anon_db_2")).toHaveLength(1);
  });

  it("keeps one intent when a guest saves the same alert several times at once", async () => {
    const answers = await Promise.all(Array.from({ length: 8 }, () => save(1)));

    expect(new Set(answers.map((answer) => answer.intent_id)).size).toBe(1);
    expect(await intents()).toHaveLength(1);
  });

  it("does not wait for good behind another request of the same guest", async () => {
    const other = await pool.connect();
    try {
      await other.query("BEGIN", []);
      await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `discovery.guest-product-alerts:${OWNER}`,
      ]);
      await expect(save(1)).rejects.toMatchObject({ code: "55P03" });
    } finally {
      await other.query("ROLLBACK", []);
      other.release();
    }
    await expect(save(1)).resolves.toMatchObject({ status: "active" });
  });
});
