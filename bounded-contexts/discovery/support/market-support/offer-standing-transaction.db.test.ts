import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  hasProjectionAppliedEvent,
  loadSubscriptionCheckpoint,
} from "@chase-sets/bounded-context-runtime";
import { closeMultiContextTestPools } from "@chase-sets/bounded-context-runtime/test-support";
import { createTransientProjectionError, type ProjectorHandler } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import {
  createPgPool,
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import {
  realtimeOutboxSchemaSql,
  recordRealtimeProjectionPatch,
  type RealtimeProjectionPatch,
} from "@chase-sets/platform-runtime/realtime";
import { module as discovery } from "../../index";
import { buildDiscoveryBuyerOfferStandingHandlers } from "./offer-standing";
import { discoveryMarketSchemaSql } from "./schema";

const fixture = "offer_standing_parity";
const projection = "discovery.offer-standing-projection";
const checkpoint = `${projection}:marketplace:v1`;
const account = "acc_standing";
const offer = "off_standing";
const streamId = `marketplace.seller-listing-availability_${account}`;
const schemas = ["standing_events", "standing_incumbent", "standing_native"] as const;
type Settings = Readonly<{ url?: string; marker?: string; binary?: string }>;
type ProjectionEvent = Parameters<ProjectorHandler>[0];
type ProjectionDb = NonNullable<NonNullable<Parameters<ProjectorHandler>[1]>["db"]>;
type Effect = Readonly<{
  sourceGlobalPosition: string;
  projectionName: string;
  patchKey: string;
  recordedAt: string;
  patch: RealtimeProjectionPatch;
}>;
type Query = Readonly<{
  kind: "update" | "submitted" | "load";
  sql: string;
  values: readonly unknown[];
}>;
type Step = Query | Readonly<{ kind: "record"; effect: Effect }>;

function localBinary(binary: string | undefined): binary is string {
  return Boolean(binary && isAbsolute(binary) && !/^[/\\]{2}/u.test(binary));
}

function configure({ url, marker, binary }: Settings) {
  if (url === undefined && marker === undefined && binary === undefined) return undefined;
  const literal =
    /^postgres(?:ql)?:\/\/offer_standing_parity:[a-f0-9]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/offer_standing_parity$/u;
  const parsed = url && literal.test(url) ? URL.parse(url) : null;
  if (!parsed || parsed.port === "5432" || !marker || !/^[a-f0-9]{64}$/u.test(marker) || !localBinary(binary)) {
    throw new Error("Expected the exact marked loopback offer standing settings.");
  }
  return { url: parsed, marker: `offer-standing-parity:${marker}`, binary };
}

function subscription(pool: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(pool), {});
  const matches = discovery.buildSubscriptions!(services).filter(
    (entry) => entry.sourceContextName === "marketplace" && entry.projectionName === projection,
  );
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

function scopedPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [`${schema}, pg_catalog`]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

const normalized = (sql: string) => sql.replace(/\s+/gu, " ").trim();

function observeStep(steps: Step[], sql: string, values: readonly unknown[]) {
  const statement = normalized(sql);
  const kind = statement.startsWith("WITH previous AS (")
    ? "update"
    : statement.startsWith("SELECT offer_id FROM discovery_offer_demand_matches")
      ? "submitted"
      : statement.startsWith("SELECT offer.*, account.seller_slug")
        ? "load"
        : undefined;
  if (kind) steps.push({ kind, sql, values });
  if (statement.startsWith("INSERT INTO realtime_projection_outbox (")) {
    steps.push({
      kind: "record",
      effect: {
        sourceGlobalPosition: String(values[0]),
        projectionName: String(values[1]),
        patchKey: String(values[2]),
        patch: JSON.parse(String(values[4])) as RealtimeProjectionPatch,
        recordedAt: String(values[5]),
      },
    });
  }
}

function admit(step: Step | undefined, message: unknown): Step {
  // Ignore formatting only. SQL and binds sent to Postgres are the real
  // incumbent bytes/typed values, never text supplied by the child.
  if (step && step.kind !== "record" && typeof message === "object" && message && "sql" in message) {
    expect(typeof message.sql).toBe("string");
    expect({ ...message, sql: normalized(String(message.sql)) }).toStrictEqual({
      ...step,
      sql: normalized(step.sql),
    });
  } else {
    expect(message).toStrictEqual(step);
  }
  if (!step) throw new Error("Offer standing sent an unadmitted operation.");
  return step;
}

async function execute(
  binary: string,
  event: ProjectionEvent,
  steps: readonly Step[],
  apply: (step: Step) => Promise<unknown>,
) {
  const child = spawn(binary, [], {
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 5_000,
    windowsHide: true,
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin.on("error", () => child.kill());
  let bytes = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 128 * 1024) child.kill();
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let next = 0;
  let done = false;
  try {
    child.stdin.write(JSON.stringify(event) + "\n");
    for await (const line of lines) {
      expect(bytes).toBeLessThanOrEqual(128 * 1024);
      expect(done).toBe(false);
      const message: unknown = JSON.parse(line);
      if (typeof message === "object" && message && "kind" in message && message.kind === "done") {
        expect(message).toStrictEqual({ kind: "done" });
        expect(next).toBe(steps.length);
        done = true;
        child.stdin.end();
        continue;
      }
      const step = admit(steps[next++], message);
      const result = await apply(step);
      child.stdin.write(JSON.stringify(result) + "\n");
    }
    expect(await closed).toBe(0);
    expect(done).toBe(true);
  } finally {
    child.stdin.destroy();
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

async function applyStep(db: ProjectionDb, step: Step) {
  if (step.kind === "record") {
    const sameTransaction: PgQueryable = {
      async query<Row>(sql: string, values?: readonly unknown[]) {
        const result = await db.query<Row>(sql, values);
        return { ...result, rows: [...result.rows] };
      },
    };
    await recordRealtimeProjectionPatch(sameTransaction, { ...step.effect, topics: step.effect.patch.topics });
    return null;
  }
  const { rows } = await db.query<Record<string, unknown>>(step.sql, step.values);
  if (step.kind === "update") return rows.length > 0;
  if (step.kind === "submitted") return rows.map((row) => row.offer_id);
  return rows[0] ?? null;
}

async function snapshot(db: ProjectionDb) {
  const standing = await db.query(
    "SELECT account_id, offers_away, away_stream_version FROM discovery_buyer_offer_standing ORDER BY account_id",
  );
  const outbox = await db.query(
    `SELECT source_global_position::text, projection_name, patch_key, topics, payload_json::jsonb AS patch
     FROM realtime_projection_outbox ORDER BY source_global_position, patch_key`,
  );
  const topicHeads = await db.query(
    `SELECT h.topic, o.source_global_position::text, o.patch_key
     FROM realtime_projection_topic_heads h JOIN realtime_projection_outbox o ON o.outbox_id = h.outbox_id
     ORDER BY h.topic`,
  );
  return { standing: standing.rows, outbox: outbox.rows, topicHeads: topicHeads.rows };
}

it("refuses unmarked, partial and nonliteral standing transaction settings", () => {
  const url = `postgresql://${fixture}:${"a".repeat(64)}@127.0.0.1:55432/${fixture}`;
  const marker = "b".repeat(64);
  const binary = process.platform === "win32" ? "C:/fixtures/standing.exe" : "/fixtures/standing";
  expect(configure({})).toBeUndefined();
  expect(configure({ url, marker, binary })?.marker).toBe(`offer-standing-parity:${marker}`);
  for (const bad of [
    { url, binary },
    { url, marker, binary: "//remote/standing" },
    { url: url.replace("127.0.0.1", "127.1"), marker, binary },
    { url: url.replace("55432", "5432"), marker, binary },
    { url: url + "?sslmode=disable", marker, binary },
    { url: url.replace(`/${fixture}`, "/postgres"), marker, binary },
  ]) {
    expect(() => configure(bad)).toThrow("exact marked loopback");
  }
});

it("binds the actual Discovery subscription without allowing a database call", () => {
  async function refused(): Promise<never> {
    throw new Error("The subscription control cannot access a database.");
  }
  const pool = { query: refused, connect: refused };
  const runner = createSubscriptionRunner("discovery", pool, pool, subscription(pool));
  expect(runner).toMatchObject({ checkpointKey: checkpoint, subscriptionVersion: 1 });
  expect(Object.keys(subscription(pool).handlers).sort()).toEqual([
    "marketplace.seller-listing-availability.offers-disabled",
    "marketplace.seller-listing-availability.offers-enabled",
  ]);
});

it("refuses extra statements and altered SQL, typed binds or effect order", () => {
  const step: Step = { kind: "update", sql: "SELECT $1, $2", values: [account, 3] };
  expect(admit(step, { ...step, sql: " SELECT $1,  $2 " })).toBe(step);
  for (const changed of [
    { ...step, sql: step.sql + "; SELECT 1" },
    { ...step, values: [account, "3"] },
    { ...step, kind: "record" },
    { ...step, extra: true },
  ]) {
    expect(() => admit(step, changed)).toThrow();
  }
  expect(() => admit(undefined, step)).toThrow();
});

const protocolProbe = process.env.DISCOVERY_OFFER_STANDING_TX_PROTOCOL_PROBE;
it.skipIf(protocolProbe === undefined)(
  "requires the Rust probe to honor the transaction's no-change answer",
  async () => {
    if (!localBinary(protocolProbe)) throw new Error("Expected an absolute local transaction probe.");
    const event = buildTransportEvent(
      "marketplace.seller-listing-availability.offers-enabled",
      { accountId: account },
      {
        id: "evt_standing",
        streamId,
        streamVersion: 7,
        globalPosition: "19",
        timing: { occurredAt: "2026-07-14T00:00:00Z", recordedAt: "2026-07-14T00:00:00Z" },
      },
    );
    const steps: Step[] = [];
    const recording: PgQueryable = {
      async query<Row>(sql: string, values: readonly unknown[] = []) {
        observeStep(steps, sql, values);
        return { rows: [] as Row[], rowCount: 0 };
      },
    };
    await buildDiscoveryBuyerOfferStandingHandlers(recording)[event.type]!(event);
    expect(steps.map((step) => step.kind)).toEqual(["update"]);
    let dispatched = 0;
    await execute(protocolProbe, event, steps, async () => {
      dispatched++;
      return false;
    });
    expect(dispatched).toBe(1);
    // If the fixture mistakenly tells Rust an update changed standing, the
    // resulting SELECT must fail admission against this no-change transcript.
    await expect(execute(protocolProbe, event, steps, async () => true)).rejects.toThrow();
  },
);

const config = configure({
  url: process.env.DISCOVERY_OFFER_STANDING_TX_URL,
  marker: process.env.DISCOVERY_OFFER_STANDING_TX_MARKER,
  binary: process.env.DISCOVERY_OFFER_STANDING_TX_BINARY,
});

it.skipIf(!config)(
  "commits standing, buyer offer patches and checkpoint together across native failure, retry and incumbent rollback",
  async () => {
    if (!config) throw new Error("Missing offer standing transaction settings.");
    const raw = createPgPool(config.url.href, {
      max: 3,
      connectionTimeoutMillis: 5_000,
      statementTimeoutMillis: 5_000,
    });
    let initialized = false;
    try {
      await withPgTransaction(raw, async (db) => {
        const { rows } = await db.query(
          `SELECT session_user::text AS session, current_user::text AS owner,
                  current_setting('server_version_num')::integer / 10000 AS major,
                  shobj_description(d.oid, 'pg_database') = $2 AS marked,
                  d.datdba = r.oid AND NOT r.rolsuper AS owns,
                  NOT EXISTS (SELECT 1 FROM pg_namespace
                    WHERE nspname NOT IN ('public', 'information_schema') AND nspname !~ '^pg_') AS fresh
           FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_roles r
           WHERE d.datname = $1 AND d.datname = current_database() AND r.rolname = current_user`,
          [fixture, config.marker],
        );
        expect(rows).toEqual([{ session: fixture, owner: fixture, major: 18, marked: true, owns: true, fresh: true }]);
        await db.query("CREATE SCHEMA standing_events");
        await db.query("CREATE SCHEMA standing_incumbent");
        await db.query("CREATE SCHEMA standing_native");
      });
      initialized = true;
      const source = scopedPool(raw, schemas[0]);
      const incumbent = scopedPool(raw, schemas[1]);
      const target = scopedPool(raw, schemas[2]);
      await source.query(composeModuleSchemaSql({ schemaSql: "" }));
      for (const pool of [incumbent, target]) {
        await pool.query(composeModuleSchemaSql({ schemaSql: discoveryMarketSchemaSql }));
        await pool.query(realtimeOutboxSchemaSql);
        await pool.query("INSERT INTO discovery_market_accounts (account_id, seller_slug) VALUES ($1, 'standing')", [
          account,
        ]);
        await pool.query(
          `INSERT INTO discovery_offer_demand_matches
           (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount,
            price_currency_code, offer_stream_version, created_at, updated_at)
           VALUES ($1, $2, 'cat_standing', 'prd_standing', 'Fixture', '10.00', 'USD', 1,
                   '2026-07-14T00:00:00Z', '2026-07-14T00:00:00Z')`,
          [offer, account],
        );
      }
      const original = (pool: PgTransactionalPool) =>
        createSubscriptionRunner("discovery", pool, source, subscription(pool));
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_standing",
        audit: { performedByUserId: "usr_standing", forAccountId: account },
      } as EventStoreContext;
      const append = (version: number, states: readonly ("enabled" | "disabled")[]) =>
        store.appendToStream({
          context,
          streamId,
          expectedVersion: version === 0 ? "no_stream" : version,
          events: states.map((state, index) => ({
            eventType: `marketplace.seller-listing-availability.offers-${state}`,
            payload: { eventSchemaVersion: 1, commandId: `cmd_standing_${version + index + 1}`, accountId: account },
          })),
        });
      const [first] = await append(0, ["enabled"]);
      for (const pool of [incumbent, target]) {
        await expect(original(pool).runOnce()).resolves.toMatchObject({ processed: 1 });
        await expect(loadSubscriptionCheckpoint(pool, checkpoint)).resolves.toBe(first!.globalPosition);
      }
      const prior = await snapshot(target);
      expect(prior).toMatchObject({
        standing: [{ account_id: account, offers_away: false, away_stream_version: 1 }],
        outbox: [],
        topicHeads: [],
      });
      const events = await append(1, ["disabled", "disabled", "enabled"]);
      const through = events[2]!.globalPosition;
      const recorded = new Map<string, Step[]>();
      const ordinary = subscription(incumbent);
      const recorders = Object.fromEntries(
        Object.entries(ordinary.handlers).map(([type, handler]) => {
          const record: ProjectorHandler = async (event, ctx) => {
            const db = ctx?.db;
            if (!db) throw new Error("Incumbent is not inside the projection transaction.");
            const steps: Step[] = [];
            await handler(event, {
              ...ctx,
              db: {
                query<Row>(sql: string, values: readonly unknown[] = []) {
                  observeStep(steps, sql, values);
                  return db.query<Row>(sql, values);
                },
              },
            });
            recorded.set(event.globalPosition, steps);
          };
          return [type, record];
        }),
      );
      const baseline = createSubscriptionRunner("discovery", incumbent, source, { ...ordinary, handlers: recorders });
      await expect(baseline.runOnce()).resolves.toMatchObject({ processed: 3, lastGlobalPosition: through });
      expect(recorded.get(events[0]!.globalPosition)?.map((step) => step.kind)).toEqual([
        "update",
        "submitted",
        "load",
        "record",
      ]);
      expect(recorded.get(events[1]!.globalPosition)?.map((step) => step.kind)).toEqual(["update"]);
      expect(recorded.get(events[2]!.globalPosition)?.map((step) => step.kind)).toEqual([
        "update",
        "submitted",
        "load",
        "record",
      ]);
      const native = (failAfterPatch: boolean) => {
        const owned = subscription(target);
        const run: ProjectorHandler = async (event, ctx) => {
          const db = ctx?.db;
          const expected = recorded.get(event.globalPosition);
          if (!db || !expected || event.streamId !== streamId)
            throw new Error("Native standing lacks its owned transaction or exact incumbent statement sequence.");
          await execute(config.binary, event, expected, (step) => applyStep(db, step));
          if (failAfterPatch) {
            expect(event.globalPosition).toBe(events[0]!.globalPosition);
            expect(await snapshot(db)).toMatchObject({
              standing: [{ account_id: account, offers_away: true, away_stream_version: 2 }],
              outbox: [{ patch_key: `offer-away:${offer}`, patch: { changes: [{ op: "remove", id: offer }] } }],
              topicHeads: [{ topic: "item:cat_standing" }, { topic: "public:market" }],
            });
            throw createTransientProjectionError("synthetic standing failure after durable effects");
          }
        };
        const handlers = Object.fromEntries(Object.keys(owned.handlers).map((type) => [type, run]));
        return createSubscriptionRunner("discovery", target, source, { ...owned, handlers });
      };
      const change = { id: String(events[0]!.eventId), streamId, globalPosition: events[0]!.globalPosition };
      await expect(native(true).runOnce()).rejects.toThrow("synthetic standing failure after durable effects");
      await expect(snapshot(target)).resolves.toEqual(prior);
      await expect(loadSubscriptionCheckpoint(target, checkpoint)).resolves.toBe(first!.globalPosition);
      await expect(hasProjectionAppliedEvent(target, checkpoint, change)).resolves.toBe(false);
      await expect(native(false).runOnce()).resolves.toMatchObject({ processed: 3, lastGlobalPosition: through });
      await expect(loadSubscriptionCheckpoint(target, checkpoint)).resolves.toBe(through);
      await expect(hasProjectionAppliedEvent(target, checkpoint, change)).resolves.toBe(true);
      const expected = await snapshot(incumbent);
      expect(expected).toMatchObject({
        standing: [{ account_id: account, offers_away: false, away_stream_version: 4 }],
        outbox: [
          { source_global_position: events[0]!.globalPosition, patch: { changes: [{ op: "remove", id: offer }] } },
          { source_global_position: through, patch: { changes: [{ op: "upsert", id: offer }] } },
        ],
        topicHeads: [
          { topic: "item:cat_standing", source_global_position: through },
          { topic: "public:market", source_global_position: through },
        ],
      });
      await expect(snapshot(target)).resolves.toEqual(expected);
      await expect(original(target).runOnce()).resolves.toMatchObject({ processed: 0, lastGlobalPosition: through });
      const [last] = await append(4, ["disabled"]);
      for (const pool of [incumbent, target]) {
        await expect(original(pool).runOnce()).resolves.toMatchObject({
          processed: 1,
          lastGlobalPosition: last!.globalPosition,
        });
      }
      const rolledBack = await snapshot(target);
      expect(rolledBack).toEqual(await snapshot(incumbent));
      expect(rolledBack.standing).toMatchObject([{ offers_away: true, away_stream_version: 5 }]);
      expect(rolledBack.outbox).toHaveLength(3);
    } finally {
      try {
        if (initialized) await raw.query("DROP SCHEMA standing_events, standing_incumbent, standing_native CASCADE");
      } finally {
        await closeMultiContextTestPools({ pool: raw });
      }
    }
  },
  60_000,
);
