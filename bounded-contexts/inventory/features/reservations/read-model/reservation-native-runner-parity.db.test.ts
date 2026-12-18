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
import { inventoryReservationSchemaSql } from "./schema";

const name = "reservation_runner_parity";
const identity = "inventory-reservation-projection";
const key = identity + ":inventory:v1";
const leaseName = "projection-group:inventory." + identity;
const eventTypes = [
  "inventory.reservation.confirmed",
  "inventory.reservation.rejected",
  "inventory.reservation.released",
];
const roles = ["reservation_source_reader", "reservation_target_writer", "reservation_lease_writer"] as const;
const schemas = [
  "reservation_events",
  "reservation_native",
  "reservation_control",
  "reservation_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.INVENTORY_RESERVATION_RUNNER_URL,
    marker = process.env.INVENTORY_RESERVATION_RUNNER_MARKER,
    binary = process.env.INVENTORY_RESERVATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.INVENTORY_RESERVATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/reservation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/reservation_runner_parity$/u.test(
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
    throw new Error("invalid reservation runner fixture");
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
          [name, "reservation-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc])
    await target.query(composeModuleSchemaSql({ schemaSql: inventoryReservationSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO reservation_source_reader",
  );
  // A pass upserts and the reset truncates; no row of the read model is deleted.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON inventory_reservation_pages TO reservation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO reservation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO reservation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO reservation_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO reservation_lease_writer",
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
  if (!result.acquired) throw new Error("incumbent could not acquire the reservation lease");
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
// Timestamps as the server renders them.
async function reservations(db: PgQueryable) {
  return (
    await db.query(
      `SELECT reservation_request_id,order_id,seller_account_id,inventory_item_id,quantity,hold_id,status,rejection_reason,
        released_at::text AS released_at,updated_at::text AS updated_at FROM inventory_reservation_pages ORDER BY reservation_request_id`,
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
  const dir = await mkdtemp(join(tmpdir(), "reservation-runner-"));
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
        if (!(await done)) throw new Error("reservation runner exited without receipt");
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
  "replays stored reservation facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing reservation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_reservation_fixture",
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
      const request = (id: string, extra: JsonObject = {}): JsonObject => ({
        reservationRequestId: id,
        orderId: "ord_1",
        sellerAccountId: "acc_seller",
        inventoryItemId: "itm_1",
        quantity: 2,
        ...extra,
      });
      const stream = (id: string) => "inventory.reservation-" + id;
      const confirmed = (id: string, extra: JsonObject = {}) =>
        appendTo(stream(id), "inventory.reservation.confirmed", request(id, { holdId: "hld_" + id, ...extra }));
      const rejected = (id: string, extra: JsonObject = {}) =>
        appendTo(stream(id), "inventory.reservation.rejected", request(id, { reason: "insufficient stock", ...extra }));
      const released = (id: string, releasedAt: unknown = "2026-12-03T00:00:00.000Z") =>
        appendTo(stream(id), "inventory.reservation.released", {
          reservationRequestId: id,
          releasedAt,
        } as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "reservation-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "reservation-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await reservations(native)).toEqual(await reservations(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A confirmation with numbers, booleans and a numeric string bound
        // through String into text and integer columns; a rejection; a
        // confirmation released with an offset timestamp; a confirmation
        // rejected later on its stream (the upsert clears the hold); a release
        // of a request never confirmed, which updates nothing.
        await confirmed("rsv_a", { sellerAccountId: 42, quantity: "3", holdId: true });
        await rejected("rsv_b");
        await confirmed("rsv_c");
        await released("rsv_c", "2026-12-03T00:00:00.123456+05:30");
        await confirmed("rsv_d");
        await rejected("rsv_d", { reason: "seller cancelled", quantity: 1 });
        await released("rsv_none");
        // The same types off the inventory. prefix, and another type on a
        // reservation stream, are read by neither side.
        await appendTo("ordering.reservation-rsv_x", "inventory.reservation.confirmed", request("rsv_x"));
        await appendTo(stream("rsv_a"), "inventory.reservation.requested", request("rsv_a"));
        note("a", await probe());
        await ts();
        await parity();
        expect((await reservations(native)).find((r) => r.reservation_request_id === "rsv_d")).toMatchObject({
          status: "rejected",
          hold_id: null,
          rejection_reason: "seller cancelled",
        });
        expect((await reservations(native)).find((r) => r.reservation_request_id === "rsv_a")).toMatchObject({
          seller_account_id: "42",
          hold_id: "true",
          quantity: 3,
        });
        console.info("a: confirm, reject, release, re-decide, absent target, prefix and type filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await released("rsv_a");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "reservation-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "reservation-incumbent" });
        await confirmed("rsv_b", { quantity: 5 });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "reservation-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO inventory_reservation_pages VALUES ('rsv_stray','ord_stray','acc_stray','itm_stray',1,NULL,'confirmed',NULL,NULL,now())",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "reservation-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect((await reservations(native)).map((r) => r.reservation_request_id)).not.toContain("rsv_stray");
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const rows = await reservations(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await reservations(native)).toEqual(rows);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE reservation_dependent (request text REFERENCES inventory_reservation_pages (reservation_request_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await reservations(native)).toEqual(rows);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE reservation_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // A zero quantity (CHECK), a fractional quantity (integer syntax), an
        // absent order (NOT NULL) and an invalid release time fail in
        // PostgreSQL on both sides and quarantine their streams, deferring a
        // stream's later facts, while another stream keeps moving.
        await confirmed("rsv_e", { quantity: 0 });
        await released("rsv_e");
        await confirmed("rsv_f", { quantity: 1.5 });
        const noOrder = request("rsv_g", { holdId: "hld_g" });
        delete noOrder.orderId;
        await appendTo(stream("rsv_g"), "inventory.reservation.confirmed", noOrder);
        await released("rsv_b", "not a date");
        await rejected("rsv_h");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("rsv_f") }));
        note("d-retry-none", await probe({ retry: stream("rsv_none_blocked") }));
        note(
          "d-retry-incumbent",
          JSON.stringify(
            await leased(otherControl, "reservation-incumbent", (ctx) =>
              incumbent(inc, source).runner.retryBlockedStream(stream("rsv_f"), ctx),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL rejections quarantine the same streams; retries match");

        // An array member (a PostgreSQL array literal) and an object member
        // (its JSON.stringify text) bound directly: the incumbent writes each as
        // text; the native runner stalls the group without writing, and the
        // incumbent applies each on handback.
        for (const [label, id, extra, stored] of [
          ["c", "rsv_c2", { orderId: ["ord_1"] }, { order_id: '{"ord_1"}' }],
          ["o", "rsv_o", { reason: { en: "x" } }, { rejection_reason: '{"en":"x"}' }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = label === "c" ? await confirmed(id, extra as JsonObject) : await rejected(id, extra as JsonObject);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await reservations(native)).map((r) => r.reservation_request_id)).not.toContain(id);
          note(label + "-incumbent", String((await ts(native, control, "reservation-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await reservations(native)).find((r) => r.reservation_request_id === id)).toMatchObject(stored);
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild. The
        // native replay stalls at the array fact, so its rebuild needs a handback.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "reservation-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        expect(await reservations(native)).toEqual(
          (await reservations(inc)).filter((r) => !["rsv_c2", "rsv_o"].includes(String(r.reservation_request_id))),
        );
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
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
        "h-rebuild=recovery stalled",
        "d=applied 17 6",
        'd-blocked=[["inventory.reservation-rsv_b",0],["inventory.reservation-rsv_e",1],["inventory.reservation-rsv_f",0],["inventory.reservation-rsv_g",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        expect.stringMatching(/^d-retry-incumbent=\{.*"state":"still-blocked","inspectedEvents":1,"appliedEvents":0,/u),
        // A stalled fact fails the pass; nothing past it commits.
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 18 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 19 0",
        // The native replay stalls at the stored array fact (a refused page).
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'inventory.inventory-reservation-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  300_000,
);
