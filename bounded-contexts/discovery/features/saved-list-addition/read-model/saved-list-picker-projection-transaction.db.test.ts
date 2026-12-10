import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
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
import {
  createPgPool,
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as discovery } from "../../../index";
import { buildDiscoverySavedListPickerProjectionHandlers } from "../integrations/collections/projection";
import { discoverySavedListPickerSchemaSql } from "./schema";

const name = "picker_projection_parity";
const identity = "discovery-saved-list-picker-projection";
const key = `${identity}:collections:v1`;
const streamId = "collections.saved-list-picker_fixture";
const listId = "picker_fixture";
const schemas = ["picker_events", "picker_incumbent", "picker_native", "picker_rebuild"] as const;
const fixtureSettings = {
  url: process.env.DISCOVERY_PICKER_TX_PARITY_URL,
  marker: process.env.DISCOVERY_PICKER_TX_PARITY_MARKER,
  binary: process.env.DISCOVERY_PICKER_TX_PARITY_BINARY,
};

type Settings = Readonly<{ url?: string; marker?: string; binary?: string }>;
type Statement = Readonly<{ sql: string; values: readonly unknown[] }>;
type ProjectionDb = NonNullable<NonNullable<Parameters<ProjectorHandler>[1]>["db"]>;

function configure({ url, marker, binary }: Settings) {
  if (url === undefined && marker === undefined && binary === undefined) return undefined;
  const literal =
    /^postgres(?:ql)?:\/\/picker_projection_parity:[a-f0-9]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/picker_projection_parity$/u;
  const parsed = url && literal.test(url) ? URL.parse(url) : null;
  if (
    !parsed ||
    parsed.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  ) {
    throw new Error("Expected the exact marked loopback picker transaction fixture settings.");
  }
  return { url: parsed, marker: `picker-projection-parity:${marker}`, binary };
}

function pickerSubscription(pool: PgTransactionalPool) {
  const services = discovery.createServices(createProjectionAwarePool(pool), {});
  const found = discovery.buildSubscriptions!(services).filter(
    (entry) => entry.sourceContextName === "collections" && entry.projectionName === identity,
  );
  expect(found).toHaveLength(1);
  return found[0]!;
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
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

function admit(output: unknown, expected: Statement): Statement {
  if (
    !output ||
    typeof output !== "object" ||
    Object.keys(output).length !== 2 ||
    !("sql" in output) ||
    typeof output.sql !== "string" ||
    normalized(output.sql) !== normalized(expected.sql) ||
    !("values" in output) ||
    !Array.isArray(output.values) ||
    output.values.length !== expected.values.length ||
    output.values.some((value, index) => value !== expected.values[index])
  ) {
    throw new Error("Rust picker statement did not match the exact incumbent effect.");
  }
  // The executable cannot supply arbitrary SQL. Execute the incumbent bytes
  // after comparing the Rust statement and every typed parameter.
  return { sql: expected.sql, values: output.values };
}

async function incumbentStatement(event: Parameters<ProjectorHandler>[0]): Promise<Statement> {
  const emitted: Statement[] = [];
  const recording: PgQueryable = {
    async query<Row>(sql: string, values: readonly unknown[] = []) {
      emitted.push({ sql, values });
      const rows: Row[] = [];
      return { rows, rowCount: 1 };
    },
  };
  const handler = buildDiscoverySavedListPickerProjectionHandlers(recording)[event.type];
  if (!handler) throw new Error("No incumbent picker handler.");
  await handler(event);
  if (emitted.length !== 1) throw new Error("Expected one incumbent picker statement.");
  return emitted[0]!;
}

function replacementHandler(binary: string, afterWrite: (db: ProjectionDb, type: string) => Promise<void>) {
  const apply: ProjectorHandler = async (event, context) => {
    const db = context?.db;
    if (!db || event.streamId !== streamId) throw new Error("Expected the owned fixture projection transaction.");
    const expected = await incumbentStatement(event);
    let output: unknown;
    try {
      output = JSON.parse(
        execFileSync(binary, [], {
          input: JSON.stringify([event]),
          env: {},
          encoding: "utf8",
          maxBuffer: 16 * 1024,
          timeout: 5_000,
          stdio: ["pipe", "pipe", "pipe"],
        }),
      );
    } catch {
      throw new Error("Rust picker projection probe failed.");
    }
    if (!Array.isArray(output) || output.length !== 1) throw new Error("Expected one Rust picker statement.");
    const mutation = admit(output[0], expected);
    await db.query(mutation.sql, mutation.values);
    await afterWrite(db, event.type);
  };
  return apply;
}

async function snapshot(db: ProjectionDb) {
  return (await db.query("SELECT * FROM discovery_saved_list_picker ORDER BY list_id")).rows;
}

it("requires separate, complete, literal-loopback settings for the picker transaction case", () => {
  const url = `postgresql://${name}:${"a".repeat(64)}@127.0.0.1:55432/${name}`;
  const marker = "b".repeat(64);
  const binary = process.platform === "win32" ? "C:/fixtures/picker.exe" : "/fixtures/picker";
  expect(configure({})).toBeUndefined();
  expect(configure({ url, marker, binary })?.url.hostname).toBe("127.0.0.1");
  for (const bad of [
    { url, binary },
    { url, marker, binary: "relative" },
    { url, marker, binary: "//remote/picker" },
    { url: url.replace("127.0.0.1", "127.1"), marker, binary },
    { url: url.replace("55432", "5432"), marker, binary },
    { url: url + "?sslmode=disable", marker, binary },
    { url: url.replace(`/${name}`, "/postgres"), marker, binary },
  ]) {
    expect(() => configure(bad)).toThrow("exact marked loopback");
  }
});

it("refuses changed SQL, reordered or differently typed binds and extra fields", () => {
  const expected = { sql: "SELECT $1, $2", values: [listId, 3] };
  expect(admit(expected, expected)).toEqual(expected);
  for (const changed of [
    { ...expected, sql: expected.sql + "; SELECT 1" },
    { ...expected, values: [3, listId] },
    { ...expected, values: [listId, "3"] },
    { ...expected, extra: true },
  ]) {
    expect(() => admit(changed, expected)).toThrow("did not match");
  }
});

it("uses the actual Discovery picker subscription", () => {
  async function refused(): Promise<never> {
    throw new Error("The subscription control cannot access a database.");
  }
  const pool = { query: refused, connect: refused };
  const runner = createSubscriptionRunner("discovery", pool, pool, pickerSubscription(pool));
  expect(runner).toMatchObject({
    subscriptionName: "discovery.collections-saved-list-picker-projection",
    subscriptionVersion: 1,
    checkpointKey: key,
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
});

const config = configure(fixtureSettings);

it.skipIf(!config)(
  "keeps committed picker state through a failed relative mutation, retry, rebuild and incumbent rollback",
  async () => {
    if (!config) throw new Error("Missing picker transaction fixture settings.");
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
                  NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace
                    WHERE nspname NOT IN ('public', 'information_schema')
                      AND nspname !~ '^pg_') AS fresh
           FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_roles r
           WHERE d.datname = $1 AND d.datname = current_database() AND r.rolname = current_user`,
          [name, config.marker],
        );
        expect(rows).toEqual([{ session: name, owner: name, major: 18, marked: true, owns: true, fresh: true }]);
        await db.query("CREATE SCHEMA picker_events");
        await db.query("CREATE SCHEMA picker_incumbent");
        await db.query("CREATE SCHEMA picker_native");
        await db.query("CREATE SCHEMA picker_rebuild");
      });
      initialized = true;
      const source = schemaPool(raw, schemas[0]);
      const incumbent = schemaPool(raw, schemas[1]);
      const selected = schemaPool(raw, schemas[2]);
      const rebuild = schemaPool(raw, schemas[3]);
      await source.query(composeModuleSchemaSql({ schemaSql: "" }));
      for (const target of [incumbent, selected, rebuild]) {
        await target.query(composeModuleSchemaSql({ schemaSql: discoverySavedListPickerSchemaSql }));
      }
      const tsRunner = (target: PgTransactionalPool) =>
        createSubscriptionRunner("discovery", target, source, pickerSubscription(target));
      const nativeRunner = (target: PgTransactionalPool, handler: ProjectorHandler) => {
        const subscription = pickerSubscription(target);
        const handlers = Object.fromEntries(Object.keys(subscription.handlers).map((type) => [type, handler]));
        return createSubscriptionRunner("discovery", target, source, { ...subscription, handlers });
      };
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_picker_fixture",
        audit: { performedByUserId: "usr_picker", forAccountId: "acc_picker" },
      } as EventStoreContext;
      const firstAt = "2026-07-14T00:00:00.000Z";
      const changedAt = "2026-07-14T00:01:00.000Z";
      const fact = (name: string, commandId: string, data: Record<string, unknown>) => ({
        eventType: `collections.saved-list.${name}`,
        payload: { eventSchemaVersion: 1, commandId, listId, ...data },
      });
      const added = (lineId: string, trackedQuantity: number) =>
        fact("line-added", `cmd_add_${lineId}`, {
          lineId,
          product: {
            catalogItemId: `cat_picker_${lineId}`,
            productId: `cat_picker_${lineId}::condition:near-mint`,
            selectedOptions: [{ dimensionId: "condition", optionId: "near-mint" }],
          },
          trackedQuantity,
          privateNotes: null,
          privateTags: [],
          addedAt: changedAt,
        });
      const [first] = await store.appendToStream({
        streamId,
        context,
        expectedVersion: "no_stream",
        events: [
          fact("created", "cmd_create", {
            ownerAccountId: "acc_picker",
            title: "First title",
            description: null,
            visibility: "private",
            createdAt: firstAt,
          }),
        ],
      });
      expect(first).toBeDefined();
      const prior = first!.globalPosition;
      for (const target of [incumbent, selected]) {
        const runner = tsRunner(target);
        expect(runner.checkpointKey).toBe(key);
        await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1, lastGlobalPosition: prior });
        await expect(loadSubscriptionCheckpoint(target, key)).resolves.toBe(prior);
      }
      const initialRows = await snapshot(selected);
      expect(initialRows).toMatchObject([{ list_id: listId, line_count: 0, tracked_unit_count: 0, list_version: 1 }]);
      const changes = await store.appendToStream({
        streamId,
        context,
        expectedVersion: 1,
        events: [
          added("line_1", 3),
          fact("line-changed", "cmd_change", {
            lineId: "line_1",
            trackedQuantity: 2,
            privateNotes: null,
            privateTags: [],
            changedAt,
            changeKind: "changed",
          }),
          added("line_2", 4),
          fact("line-removed", "cmd_remove", { lineId: "line_1", changedAt }),
        ],
      });
      expect(changes).toHaveLength(4);
      const through = changes[3]!.globalPosition;
      const firstChange = { id: String(changes[0]!.eventId), streamId, globalPosition: changes[0]!.globalPosition };
      await expect(tsRunner(incumbent).runOnce()).resolves.toMatchObject({ processed: 4, lastGlobalPosition: through });
      const expected = await snapshot(incumbent);
      expect(expected).toMatchObject([
        { line_count: 1, tracked_unit_count: 4, line_quantities: { line_2: 4 }, list_version: 5 },
      ]);

      let observedMutation = false;
      const failsAfterWrite = replacementHandler(config.binary, async (db, type) => {
        expect(type).toBe("collections.saved-list.line-added");
        await expect(snapshot(db)).resolves.toMatchObject([
          { line_count: 1, tracked_unit_count: 3, line_quantities: { line_1: 3 }, list_version: 2 },
        ]);
        observedMutation = true;
        throw createTransientProjectionError("synthetic picker failure after relative write");
      });
      const firstRun = nativeRunner(selected, failsAfterWrite);
      expect(firstRun.checkpointKey).toBe(key);
      await expect(firstRun.runOnce()).rejects.toThrow("synthetic picker failure after relative write");
      expect(observedMutation).toBe(true);
      await expect(snapshot(selected)).resolves.toEqual(initialRows);
      await expect(loadSubscriptionCheckpoint(selected, key)).resolves.toBe(prior);
      await expect(hasProjectionAppliedEvent(selected, key, firstChange)).resolves.toBe(false);

      const apply = replacementHandler(config.binary, async () => {});
      await expect(nativeRunner(selected, apply).runOnce()).resolves.toMatchObject({
        processed: 4,
        lastGlobalPosition: through,
      });
      await expect(snapshot(selected)).resolves.toEqual(expected);
      await expect(loadSubscriptionCheckpoint(selected, key)).resolves.toBe(through);
      await expect(hasProjectionAppliedEvent(selected, key, firstChange)).resolves.toBe(true);
      await expect(nativeRunner(rebuild, apply).runOnce()).resolves.toMatchObject({
        processed: 5,
        lastGlobalPosition: through,
      });
      await expect(snapshot(rebuild)).resolves.toEqual(expected);

      // Return to the original handler using the same tables and checkpoint.
      await expect(tsRunner(selected).runOnce()).resolves.toMatchObject({ processed: 0, lastGlobalPosition: through });
      await expect(snapshot(selected)).resolves.toEqual(expected);
      const next = await store.appendToStream({ streamId, context, expectedVersion: 5, events: [added("line_3", 1)] });
      expect(next).toHaveLength(1);
      const last = next[0]!.globalPosition;
      for (const target of [incumbent, selected]) {
        await expect(tsRunner(target).runOnce()).resolves.toMatchObject({ processed: 1, lastGlobalPosition: last });
      }
      await expect(snapshot(selected)).resolves.toEqual(await snapshot(incumbent));
      await expect(snapshot(selected)).resolves.toMatchObject([
        { line_count: 2, tracked_unit_count: 5, line_quantities: { line_2: 4, line_3: 1 }, list_version: 6 },
      ]);
    } finally {
      try {
        if (initialized)
          await raw.query("DROP SCHEMA picker_events, picker_incumbent, picker_native, picker_rebuild CASCADE");
      } finally {
        await closeMultiContextTestPools({ pool: raw });
      }
    }
  },
  60_000,
);
