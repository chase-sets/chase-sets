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
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as payments } from "../../../../index";
import { paymentsDisputeEvidenceSourceSchemaSql } from "./dispute-evidence-schema";

const name = "payments_dispute_evidence_runner_parity";
const projection = "payments-fulfillment-dispute-evidence-source-projection";
const key = projection + ":fulfillment:v1";
const leaseName = "projection-group:payments." + projection;
// The manifest subscription's order.
const eventTypes = [
  "fulfillment.shipment.created",
  "fulfillment.shipment.label-attached",
  "fulfillment.shipment.dispatched",
  "fulfillment.shipment.delivered",
  "fulfillment.shipment.cancelled",
  "fulfillment.shipment.returned",
];
const roles = [
  "payments_dispute_evidence_source_reader",
  "payments_dispute_evidence_target_writer",
  "payments_dispute_evidence_lease_writer",
] as const;
const schemas = [
  "payments_dispute_evidence_events",
  "payments_dispute_evidence_native",
  "payments_dispute_evidence_control",
  "payments_dispute_evidence_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PAYMENTS_DISPUTE_EVIDENCE_RUNNER_URL,
    marker = process.env.PAYMENTS_DISPUTE_EVIDENCE_RUNNER_MARKER,
    binary = process.env.PAYMENTS_DISPUTE_EVIDENCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PAYMENTS_DISPUTE_EVIDENCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/payments_dispute_evidence_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/payments_dispute_evidence_runner_parity$/u.test(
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
    throw new Error("invalid payments dispute evidence runner fixture");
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
          [name, "payments-dispute-evidence-runner-parity:" + marker, roles, major],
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
    await target.query(composeModuleSchemaSql({ schemaSql: paymentsDisputeEvidenceSourceSchemaSql }));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO payments_dispute_evidence_source_reader",
  );
  // A pass inserts and updates evidence sources; replay-only
  // recovery truncates nothing. The reset clears the subscription's ledger,
  // checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON payments_fulfillment_dispute_evidence_sources TO payments_dispute_evidence_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO payments_dispute_evidence_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO payments_dispute_evidence_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO payments_dispute_evidence_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO payments_dispute_evidence_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Payments' Fulfillment dispute evidence source subscription from its manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = payments.createServices(createProjectionAwarePool(target), {});
  const matches = payments.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "payments.fulfillment-dispute-evidence-source-projection",
    handlerKind: "projection",
    sourceContextName: "fulfillment",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("payments", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (payments.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "payments",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...payments,
          eventSubscriptions: payments.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the payments dispute evidence lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='fulfillment' AND subscription_version=1`,
    [key, projection],
  );
  return rows[0];
}
// Where the checkpoint and its recovery marker stand, and the group's generation.
async function reached(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription' ORDER BY 1`,
  );
  return { checkpoints: rows, generation: await generation(db) };
}
// Every column as the server renders it. Every time comes from the fact, so
// the rows compare whole.
async function rows(db: PgQueryable) {
  return (
    await db.query<{ r: string }>(
      "SELECT row_to_json(t)::text AS r FROM payments_fulfillment_dispute_evidence_sources t ORDER BY shipment_id",
    )
  ).rows.map((row) => JSON.parse(row.r) as Record<string, unknown>);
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
      [projection],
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
  const dir = await mkdtemp(join(tmpdir(), "payments-dispute-evidence-runner-"));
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
        if (!(await done)) throw new Error("payments dispute evidence runner exited without receipt");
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
  "replays stored Fulfillment facts into Payments' dispute evidence sources natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing payments dispute evidence fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl } = fixture;
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        native,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const context = {
        tenantId: "tnt_payments_dispute_evidence_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (id: string) => "fulfillment.shipment-" + id;
      const event = (id: string, type: string, data: Record<string, unknown>) =>
        appendTo(stream(id), "fulfillment.shipment." + type, { shipmentId: id, ...data } as JsonObject);
      const created = (id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        appendTo(streamId, "fulfillment.shipment.created", {
          shipmentId: id,
          orderId: "ord_1",
          buyerAccountId: "buy_1",
          sellerAccountId: "sel_1",
          createdAt: "2026-12-01T00:00:00.000Z",
          ...data,
        } as JsonObject);
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "payments-dispute-evidence-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "payments-dispute-evidence-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "payments-dispute-evidence-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await reached(native)).toEqual(await reached(inc));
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
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // shp_1 is created with a destination and lines, labelled, dispatched
        // and delivered to a changed order and buyer with no destination or
        // tracking (keeping the label's), then re-created, which keeps its
        // status. shp_2 is bare, created at an offset time, and returned.
        // shp_3 is labelled before it exists (touching nothing), created
        // with values JavaScript stringifies as they are, and cancelled.
        // shp_4 is created on a stream outside fulfillment.shipment-. Another
        // Fulfillment type passes by.
        await created("shp_1", {
          shippingDestinationSnapshot: { name: "Ada", postalCode: "78701", lat: 1.5 },
          lines: [{ lineId: "l1", quantity: 2 }],
        });
        await event("shp_1", "label-attached", {
          shippingMethod: "ground",
          carrierName: "UPS",
          trackingIdentifier: "1Z",
          attachedAt: "2026-12-01T01:00:00.000Z",
        });
        await event("shp_1", "dispatched", { dispatchedAt: "2026-12-01T02:00:00.000Z" });
        await event("shp_1", "delivered", {
          orderId: "ord_1b",
          buyerAccountId: "buy_2",
          trackingIdentifier: null,
          deliveredAt: "2026-12-02T00:00:00.000Z",
        });
        await created("shp_2", { orderId: 7, createdAt: "2026-12-02T03:00:00+02:00" });
        await event("shp_3", "label-attached", { carrierName: "USPS", attachedAt: "2026-12-02T04:00:00Z" });
        await created("shp_3", { shippingDestinationSnapshot: false, lines: "ab" });
        await event("shp_3", "cancelled", { cancelledAt: "2026-12-02T05:00:00Z" });
        await created("shp_1", {
          shippingDestinationSnapshot: { name: "Bea" },
          lines: [],
          createdAt: "2026-12-03T00:00:00.000Z",
        });
        await event("shp_1", "label-voided", { voidedAt: "2026-12-03T01:00:00Z" });
        await created("shp_4", {}, "other.shipment-shp_4");
        await event("shp_2", "returned", { returnedAt: "2026-12-03T02:00:00Z" });
        note("a", await probe());
        await ts("a");
        await parity();
        const a = await rows(native);
        expect(
          a.map((r) => [
            r.shipment_id,
            r.order_id,
            r.buyer_account_id,
            r.status,
            r.tracking_identifier,
            r.shipping_destination_snapshot,
            r.lines,
          ]),
        ).toEqual([
          ["shp_1", "ord_1", "buy_1", "delivered", "1Z", { name: "Bea" }, []],
          ["shp_2", "7", "buy_1", "returned", null, null, []],
          ["shp_3", "ord_1", "buy_1", "cancelled", null, false, "ab"],
          ["shp_4", "ord_1", "buy_1", "created", null, null, []],
        ]);
        console.info(
          "a: upserts, re-creation, statuses, an early update, stringified values, a foreign stream and filters",
        );

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await event("shp_4", "dispatched", { dispatchedAt: "2026-12-04T00:00:00Z" });
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "payments-dispute-evidence-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await event("shp_2", "delivered", {
          orderId: "ord_2",
          buyerAccountId: "buy_3",
          shippingDestinationSnapshot: { name: "Cy", line1: "2 Elm" },
          trackingIdentifier: "T2",
          deliveredAt: "2026-12-05T00:00:00Z",
        });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "payments-dispute-evidence-native" });
        await ts("b");
        await parity();
        const b = (await rows(native))[1]!;
        expect([b.order_id, b.status, b.tracking_identifier, b.shipping_destination_snapshot]).toEqual([
          "ord_2",
          "delivered",
          "T2",
          { name: "Cy", line1: "2 Elm" },
        ]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await rows(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        // shp_3's label arrived before its creation, so the first pass
        // updated nothing; a replay over the kept row applies it, on both
        // sides. Nothing else changes.
        const replayed = await rows(native);
        const unlabelled = (r: Record<string, unknown>) => ({ ...r, carrier_name: null, label_attached_at: null });
        expect(replayed.map(unlabelled)).toEqual(kept.map(unlabelled));
        expect(
          replayed
            .filter((r, i) => r.carrier_name !== kept[i]!.carrier_name)
            .map((r) => [r.shipment_id, r.carrier_name]),
        ).toEqual([["shp_3", "USPS"]]);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows, applying an early label");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(replayed);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL's rejections, each on its own stream: a creation time
        // that is not a time (deferring a later valid creation), a missing
        // order, a dispatch time that is a number, a label time that is not
        // a time after a valid creation, and a missing seller. Each
        // quarantines its stream while shp_1 keeps moving.
        await created("q1", { createdAt: "abc" });
        await created("q1");
        await created("q2", { orderId: null });
        await event("q3", "dispatched", { dispatchedAt: 5 });
        await created("q4");
        await event("q4", "label-attached", { attachedAt: "nope" });
        await created("q5", { sellerAccountId: null });
        await event("shp_1", "cancelled", { cancelledAt: "2026-12-06T00:00:00Z" });
        note("d", await probe());
        await ts("d");
        await parity();
        expect((await rows(native)).map((r) => [r.shipment_id, r.status])).toEqual([
          ["q4", "created"],
          ["shp_1", "cancelled"],
          ["shp_2", "delivered"],
          ["shp_3", "cancelled"],
          ["shp_4", "dispatched"],
        ]);
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "payments-dispute-evidence-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: PostgreSQL's rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify(await generation(native)));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The type filter passes over one fact.
        "a=applied 12 11",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 14 1",
        "r=applied 14 13",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 14 0",
        "g-steps=reset,completed",
        "g-after=applied 14 0",
        // Five rejections, the creation q1 defers, q4's creation and shp_1's cancellation.
        "d=applied 22 8",
        'd-blocked=[["fulfillment.shipment-q1",1],["fulfillment.shipment-q2",0],["fulfillment.shipment-q3",0],["fulfillment.shipment-q4",0],["fulfillment.shipment-q5",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'payments.payments-fulfillment-dispute-evidence-source-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
