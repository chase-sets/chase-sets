import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  localProjectionCheckpointKey,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as inventory } from "../../../index";
import { inventoryHoldSchemaSql } from "../../holds/read-model/schema";
import { inventoryItemSchemaSql } from "../../inventory-items/read-model/schema";
import { inventoryRestockDecisionSchemaSql } from "../../restock-decisions/read-model/schema";
import { inventoryStorageLocationSchemaSql } from "./schema";

const name = "storage_location_runner_parity";
const identity = "inventory-storage-location-projection";
const key = identity + ":inventory:v1";
const leaseName = "projection-group:inventory." + identity;
const eventTypes = [
  "inventory.storage-location.archived",
  "inventory.storage-location.created",
  "inventory.storage-location.updated",
];
const roles = ["location_source_reader", "location_target_writer", "location_lease_writer"] as const;
const schemas = [
  "location_events",
  "location_native",
  "location_control",
  "location_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.INVENTORY_STORAGE_LOCATION_RUNNER_URL,
    marker = process.env.INVENTORY_STORAGE_LOCATION_RUNNER_MARKER,
    binary = process.env.INVENTORY_STORAGE_LOCATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_STORAGE_LOCATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/storage_location_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/storage_location_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid storage location runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof schemas)[number]): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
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

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "storage-location-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [source, native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  // The group's reset locks the locations with the items, holds and restock
  // decisions that hang off them, so both targets carry all four tables.
  const linked = [
    inventoryStorageLocationSchemaSql,
    inventoryItemSchemaSql,
    inventoryRestockDecisionSchemaSql,
    inventoryHoldSchemaSql,
  ].join("\n");
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql({ schemaSql: linked }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO location_source_reader",
  );
  // A pass upserts and updates; the reset deletes every location after locking
  // the linked tables (SHARE ROW EXCLUSIVE needs UPDATE on each) and reading
  // whether any item exists. It clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON inventory_storage_locations TO location_target_writer;
        GRANT SELECT,UPDATE ON inventory_items,inventory_holds,inventory_restock_decisions TO location_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO location_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO location_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO location_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO location_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Inventory's own handler set into a local subscription; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = inventory.createServices(createProjectionAwarePool(target), {});
  const sets = inventory.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("inventory", target, source, {
    subscriptionName: "inventory." + identity,
    handlerKind: "projection",
    sourceContextName: "inventory",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["inventory."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("inventory", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = inventory.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "inventory",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...inventory, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the storage location lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='inventory' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Timestamps as the server renders them and the address as stored jsonb text.
async function locations(db: PgQueryable) {
  return (
    await db.query(
      `SELECT storage_location_id,account_id,name,description,ship_from_code,ship_from_address::text AS ship_from_address,
        is_archived,updated_at::text AS updated_at FROM inventory_storage_locations ORDER BY storage_location_id`,
    )
  ).rows;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key],
      )
    ).rows,
  };
}

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [identity],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "storage-location-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control] = roles.map((role, i) => {
        const u = new URL(config.url);
        u.username = role;
        u.password = passwords[i]!;
        u.hostname = "localhost";
        u.port = String(proxy.port);
        u.search = new URLSearchParams({
          sslmode: "verify-full",
          uselibpqcompat: "true",
          sslrootcert: fixtureCaPath(dir),
        }).toString();
        return u.href;
      });
      const probe = async (input: ProbeInput = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 55_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("storage location runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "replays stored storage location facts natively with the incumbent's rows, ledger, quarantine, reset and handback",
  async () => {
    if (!config) throw new Error("missing storage location fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_location_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      let head = 0;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        head = Number(fact!.globalPosition);
        return head;
      }
      const stream = (id: string) => "inventory.storage-location-" + id;
      const fields = (id: string, extra: JsonObject = {}): JsonObject => ({
        storageLocationId: id,
        name: "Shelf " + id,
        description: null,
        shipFromCode: "US-TX",
        shipFromAddress: { line1: "1 Main", postalCode: "75001" },
        ...extra,
      });
      const created = (id: string, extra: JsonObject = {}) =>
        appendTo(stream(id), "inventory.storage-location.created", fields(id, { accountId: "acc_seller", ...extra }));
      const updated = (id: string, extra: JsonObject = {}) =>
        appendTo(stream(id), "inventory.storage-location.updated", fields(id, extra));
      const archived = (id: string) =>
        appendTo(stream(id), "inventory.storage-location.archived", { storageLocationId: id });
      const ts = (db = inc, c = otherControl, owner = "location-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "location-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await locations(native)).toEqual(await locations(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        // Recovery steps until one settles or refuses, starting after `first`.
        const recoverUntilSettled = async (first?: string) => {
          const steps = first ? [first] : [];
          const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
          for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
            steps.push(await probe({ step: "recover" }));
          return steps.join(",");
        };
        note("empty", await probe());
        // Address members with the number shapes JSON.stringify sends after
        // PostgreSQL's jsonb text, escapes, and a name bound through String, on
        // a location nothing later changes; an update replacing name,
        // description and address; an archive; a re-creation that un-archives;
        // an update of a location never created.
        await created("loc_n", {
          name: 42,
          shipFromAddress: {
            line1: 'q"\u00e9\n',
            big: 12345678901234567890,
            sum: 0.30000000000000004,
            exp: 1e21,
            tiny: 5e-324,
            nested: { z: [true, null] },
          },
        });
        await created("loc_a");
        await updated("loc_a", { name: "Back room", description: "Behind the counter", shipFromAddress: {} });
        await created("loc_b");
        await archived("loc_b");
        await created("loc_b", { description: "again" });
        await updated("loc_none");
        // The same types off the inventory. prefix, and another type on a
        // location stream, are read by neither side.
        await appendTo("catalog.storage-location-loc_x", "inventory.storage-location.created", fields("loc_x"));
        await appendTo(stream("loc_a"), "inventory.storage-location.renamed", { storageLocationId: "loc_a" });
        note("a", await probe());
        await ts();
        await parity();
        expect((await locations(native)).find((r) => r.storage_location_id === "loc_n")).toMatchObject({ name: "42" });
        console.info("a: create, update, archive, re-create, absent target, prefix and type filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await updated("loc_b", { name: "Handed over" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "location-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "location-incumbent" });
        await archived("loc_a");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "location-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step reset (lock, check for
        // items, delete) and replay to the incumbent's rows, then settle
        // revision 1, as the incumbent's own sync does on its target. A stray
        // row on each side shows the delete ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code) VALUES ('loc_stray','acc_stray','Stray','X')",
          );
        }
        note("f-steps", await recoverUntilSettled());
        let settled = "completed";
        await leased(otherControl, "location-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await locations(native)).map((r) => r.storage_location_id)).not.toContain("loc_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: reset and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it.
        const rows = await locations(native);
        note("g-steps", await recoverUntilSettled(await probe({ step: "rebuild" })));
        expect(await locations(native)).toEqual(rows);
        note("g-after", await probe());

        // While an item stands on a location both resets refuse, and the
        // refusal leaves the rows and generation untouched.
        const item =
          "INSERT INTO inventory_items (item_id,account_id,catalog_catalog_item_id,product_id,storage_location_id,total_quantity) VALUES ('itm_1','acc_seller','cat_1','prd_1','loc_a',1)";
        for (const db of [native, inc]) await db.query(item);
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await locations(native)).toEqual(rows);
        expect(await generation(native)).toEqual(serving);
        let refused = "completed";
        await leased(otherControl, "location-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          refused = error instanceof Error ? error.message : "rejected";
        });
        note("h-incumbent", refused);
        for (const db of [native, inc]) await db.query("DELETE FROM inventory_items");
        note("h-after", await recoverUntilSettled());
        await leased(otherControl, "location-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await parity();
        console.info("g, h: operator rebuild, and an item refuses the reset on both sides");

        // A missing address or name (NOT NULL), also through an update, fails
        // in PostgreSQL on both sides and quarantines its stream, deferring the
        // stream's later facts, while another stream keeps moving.
        const noAddress = fields("loc_d", { accountId: "acc_seller" });
        delete noAddress.shipFromAddress;
        await appendTo(stream("loc_d"), "inventory.storage-location.created", noAddress);
        await updated("loc_d");
        await created("loc_e");
        const noUpdatedAddress = fields("loc_e");
        delete noUpdatedAddress.shipFromAddress;
        await appendTo(stream("loc_e"), "inventory.storage-location.updated", noUpdatedAddress);
        await created("loc_f", { name: null });
        await updated("loc_b", { name: "Still moving" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("loc_e") }));
        note("d-retry-none", await probe({ retry: stream("loc_none_blocked") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "location-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(stream("loc_e"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // An array member: node-postgres binds a PostgreSQL array literal, which
        // the incumbent writes as text; the native runner stalls the group
        // without writing, and the incumbent applies it on handback.
        {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await created("loc_c", { accountId: ["acc_seller"] });
          note("c-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await locations(native)).map((r) => r.storage_location_id)).not.toContain("loc_c");
          note("c-incumbent", String((await ts(native, control, "location-incumbent")).processed));
          note("c-resume", await probe());
          await ts();
          await parity();
          expect((await locations(native)).find((r) => r.storage_location_id === "loc_c")).toMatchObject({
            account_id: '{"acc_seller"}',
          });
        }
        console.info("c: an array bind stalls the native group; the incumbent applies it on handback");

        // A lost recovery marker with blocked streams and the array fact in the
        // history: both reset and replay and complete no rebuild. The native
        // replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled());
        let incumbentRebuild = "completed";
        await leased(otherControl, "location-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        expect(await locations(native)).toEqual(
          (await locations(inc)).filter((r) => r.storage_location_id !== "loc_c"),
        );
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: reset and replay with blocked streams stalls the rebuild on both");
      });
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 9 7",
        "b-incumbent=1",
        "b-native=applied 11 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 11 0",
        "g-steps=reset,completed",
        "g-after=applied 11 0",
        // The native reset refuses without deleting; the incumbent's throws.
        "h-rebuild=recovery stalled",
        "h-incumbent=Cannot reset Inventory storage locations while items exist; reset dependent items first, then rebuild locations, items and holds/restock decisions in order.",
        "h-after=current",
        "d=applied 17 6",
        'd-blocked=[["inventory.storage-location-loc_d",1],["inventory.storage-location-loc_e",0],["inventory.storage-location-loc_f",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        expect.stringMatching(/^d-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
        // A stalled fact fails the pass; nothing past it commits.
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 18 0",
        // The native replay stalls at the stored array fact (a refused page).
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'inventory.inventory-storage-location-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);
