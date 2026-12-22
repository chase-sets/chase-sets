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
import { module as fulfillment } from "../../../index";
import { FULFILLMENT_RETURN_SHIPMENT_PROJECTION as identity } from "../api/runtime";

const name = "fulfillment_return_shipment_runner_parity";
const key = identity + ":fulfillment:v1";
const leaseName = "projection-group:fulfillment." + identity;
const eventTypes = [
  "fulfillment.return-shipment.cancelled.v1",
  "fulfillment.return-shipment.carrier-accepted.v1",
  "fulfillment.return-shipment.delivered.v1",
  "fulfillment.return-shipment.duplicate-intake-scan-observed.v1",
  "fulfillment.return-shipment.exception-raised.v1",
  "fulfillment.return-shipment.expired.v1",
  "fulfillment.return-shipment.facility-intake-completed.v1",
  "fulfillment.return-shipment.facility-intake-corrected.v1",
  "fulfillment.return-shipment.in-transit-recorded.v1",
  "fulfillment.return-shipment.label-purchase-failed.v1",
  "fulfillment.return-shipment.label-ready.v1",
  "fulfillment.return-shipment.label-voided.v1",
  "fulfillment.return-shipment.requested.v1",
  "fulfillment.return-shipment.requested.v2",
  "fulfillment.unidentified-return-package.reconciled.v1",
  "fulfillment.unidentified-return-package.recorded.v1",
];
const roles = [
  "return_shipment_source_reader",
  "return_shipment_target_writer",
  "return_shipment_lease_writer",
] as const;
const schemas = [
  "return_shipment_events",
  "return_shipment_native",
  "return_shipment_control",
  "return_shipment_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.FULFILLMENT_RETURN_SHIPMENT_RUNNER_URL,
    marker = process.env.FULFILLMENT_RETURN_SHIPMENT_RUNNER_MARKER,
    binary = process.env.FULFILLMENT_RETURN_SHIPMENT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.FULFILLMENT_RETURN_SHIPMENT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_return_shipment_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_return_shipment_runner_parity$/u.test(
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
    throw new Error("invalid fulfillment return shipment runner fixture");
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
          [name, "fulfillment-return-shipment-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(fulfillment));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO return_shipment_source_reader",
  );
  // The handlers delete nothing, and the API's provider event table is not
  // touched. The replay-only reset clears the subscription's ledger, checkpoint
  // and marker and no rows.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON fulfillment_return_shipment_customer_pages,fulfillment_return_shipment_operator_pages,fulfillment_unidentified_return_package_pages TO return_shipment_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO return_shipment_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO return_shipment_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO return_shipment_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO return_shipment_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Fulfillment's own return shipment subscription from its handler
// set; the runner reads its source from a separate schema here so the native side
// can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = fulfillment.createServices(createProjectionAwarePool(target), {});
  const sets = fulfillment.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("fulfillment", target, source, {
    subscriptionName: "fulfillment." + identity,
    handlerKind: "projection",
    sourceContextName: "fulfillment",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["fulfillment."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("fulfillment", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (fulfillment.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "fulfillment",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...fulfillment, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the return shipment lease");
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
    [key, identity],
  );
  return rows[0];
}
// Every column as the server's JSON text, so numeric scale, jsonb rendering
// and timestamptz normalization are the stored ones.
async function pages(db: PgQueryable) {
  const tables = [
    ["fulfillment_return_shipment_customer_pages", "return_shipment_id"],
    ["fulfillment_return_shipment_operator_pages", "return_shipment_id"],
    ["fulfillment_unidentified_return_package_pages", "unidentified_package_id"],
  ] as const;
  const rows: string[] = [];
  for (const [table, id] of tables)
    rows.push(
      ...(await db.query(`SELECT p.${id} || ' ' || to_jsonb(p)::text AS page FROM ${table} p ORDER BY 1`)).rows.map(
        (row) => `${table} ${String(row.page)}`,
      ),
    );
  return rows;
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
  const dir = await mkdtemp(join(tmpdir(), "return-shipment-runner-"));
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
        if (!(await done)) throw new Error("return shipment runner exited without receipt");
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
  "replays stored return shipment facts natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing return shipment fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_return_shipment_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: Record<string, unknown>) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const at = "2026-12-01T00:00:00.000Z";
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`;
      const returnStream = (id: string) => "fulfillment.return-shipment-" + id;
      const fact = (id: string, type: string, data: Record<string, unknown>) =>
        appendTo(returnStream(id), "fulfillment.return-shipment." + type, { returnShipmentId: id, ...data });
      const packageFact = (id: string, type: string, data: Record<string, unknown>) =>
        appendTo("fulfillment.unidentified-return-package-" + id, "fulfillment.unidentified-return-package." + type, {
          unidentifiedPackageId: id,
          ...data,
        });
      const address = (city: string) => ({ name: "Example", line1: "1 Example St", city, state: "NJ" });
      const facility = {
        destinationType: "platform-facility",
        facilityId: "fac_east",
        configVersion: "v1",
        selectionPolicyVersion: "facility-selection-v1",
        displayName: "Pok\u00e9mon Returns",
        displayInstructions: "Include the packing slip.",
        region: "us-east",
        postalAddress: address("Newark"),
      };
      const seller = {
        destinationType: "original-seller",
        snapshotVersion: "seller-v3",
        displayName: "Example Seller",
        displayInstructions: "Leave at the door.",
        region: "us-west",
        postalAddress: address("Reno"),
      };
      const requested = (id: string, data: Record<string, unknown> = {}, version = "v2") =>
        fact(id, "requested." + version, {
          remedyId: "rmd_" + id,
          supportRequestId: "sup_1",
          orderId: "ord_1",
          outboundShipmentId: "shp_1",
          ...(version === "v2" ? { affectedOrderLineIds: ["orl_1"] } : {}),
          returnDirective: "return-to-platform",
          shipFromSnapshot: address("Trenton"),
          destinationSnapshot: facility,
          packageRequirements: { sleeve: true, maxWeightOunces: 1.5 },
          costPayer: "platform",
          costAllocationReference: null,
          shipByDeadlineAt: day(10),
          returnByDeadlineAt: day(20),
          metadata: { policyVersion: "return-policy-v1", idempotencyKey: "idem_" + id },
          requestedAt: at,
          ...data,
        });
      const labelReady = (id: string, data: Record<string, unknown> = {}) =>
        fact(id, "label-ready.v1", {
          carrierName: "USPS",
          trackingIdentifier: "9400",
          labelProviderReference: "ref_label",
          labelDocumentUrl: "https://labels.example/" + id,
          postageProviderName: "shippo",
          postageProviderMode: "test",
          postageProviderShipmentId: "psh_1",
          postageProviderLabelId: "pl_1",
          postageAmountCents: 451,
          estimatedPostageAmountCents: null,
          postageCurrency: "USD",
          readyAt: day(2),
          ...data,
        });
      const raised = (id: string, raisedAt: string, data: Record<string, unknown> = {}) =>
        fact(id, "exception-raised.v1", { exceptionType: "delayed", notes: "no scans", raisedAt, ...data });
      const discrepancy = (sku: string, data: Record<string, unknown> = {}) => ({
        type: "missing-item",
        sku,
        owner: "usr_ops",
        nextAction: "contact-buyer",
        ...data,
      });
      const received = (id: string, data: Record<string, unknown> = {}) =>
        fact(id, "facility-intake-completed.v1", {
          intake: {
            receivedAt: day(6),
            disposition: "accepted",
            custodyIdentifier: "bin-" + id,
            measuredWeightOunces: 2.5,
            discrepancies: [],
            ...data,
          },
        });
      const corrected = (id: string, data: Record<string, unknown> = {}) =>
        fact(id, "facility-intake-corrected.v1", {
          correction: {
            correctionId: "cor_1",
            custodyIdentifier: null,
            owner: null,
            nextAction: null,
            reason: "mislabelled bin",
            correctedAt: day(7),
            ...data,
          },
        });
      const recorded = (id: string, data: Record<string, unknown> = {}) =>
        packageFact(id, "recorded.v1", {
          facilityId: "fac_east",
          stationId: "stn_1",
          operatorUserId: "usr_ops",
          receivedAt: day(3),
          packageCondition: "intact",
          sealCondition: "sealed",
          measuredWeightOunces: 3.25,
          evidence: [{ attachmentId: "att_1" }],
          custodyIdentifier: "bin-" + id,
          notes: null,
          owner: "usr_ops",
          nextAction: "identify",
          ...data,
        });
      const ts = (db = inc, c = otherControl, owner = "return-shipment-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "return-shipment-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await pages(native)).toEqual(await pages(inc));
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
      const OPERATOR = "fulfillment_return_shipment_operator_pages",
        CUSTOMER = "fulfillment_return_shipment_customer_pages",
        PACKAGE = "fulfillment_unidentified_return_package_pages";
      const page = async (id: string, table = OPERATOR) =>
        (await pages(native))
          .filter((p) => p.startsWith(`${table} ${id} `))
          .map((p) => JSON.parse(p.slice(table.length + id.length + 2)) as Record<string, unknown>);

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A return to a facility: a refused label, its replacement, carrier
        // scans, two exceptions, intake with discrepancies, corrections that
        // change some of their members, and repeated scans.
        await requested("rsh_a");
        await fact("rsh_a", "label-purchase-failed.v1", {
          failureReason: "provider-rejected",
          failureDetail: "address not found",
          postageProviderName: "shippo",
          failedAt: day(1),
        });
        await labelReady("rsh_a");
        await fact("rsh_a", "carrier-accepted.v1", { occurredAt: day(3), detail: null });
        await fact("rsh_a", "in-transit-recorded.v1", { occurredAt: day(4), detail: "Departed \u201cNewark\u201d" });
        await raised("rsh_a", day(4));
        await raised("rsh_a", day(5), { exceptionType: "damaged", notes: null });
        await fact("rsh_a", "delivered.v1", { deliveredAt: day(5), detail: "Dock 4" });
        await received("rsh_a", {
          discrepancies: [discrepancy("sku_1"), discrepancy("sku_2", { owner: null, nextAction: null })],
        });
        await corrected("rsh_a", { owner: "usr_lead" });
        await corrected("rsh_a", { custodyIdentifier: "bin-9", nextAction: "refund", correctedAt: day(8) });
        // An earlier scan keeps the page's time; a later one moves it.
        await fact("rsh_a", "duplicate-intake-scan-observed.v1", { facilityId: "fac_east", observedAt: day(2) });
        await fact("rsh_a", "duplicate-intake-scan-observed.v1", { facilityId: "fac_east", observedAt: day(9) });
        // Version 1 names no lines and returns to the seller; its label is voided and it is cancelled.
        await requested("rsh_b", { destinationSnapshot: seller, costAllocationReference: "alloc_1" }, "v1");
        await labelReady("rsh_b", { postageAmountCents: "0", estimatedPostageAmountCents: 500 });
        await fact("rsh_b", "label-voided.v1", { refundStatus: "submitted", refundReference: null, voidedAt: day(3) });
        await fact("rsh_b", "cancelled.v1", { cancelledAt: day(4), reason: "buyer kept the card" });
        // One that expires without its reason, and one requested again, which restarts its lists and keeps its status.
        await requested("rsh_c");
        await fact("rsh_c", "expired.v1", { expiredAt: day(20) });
        await requested("rsh_d");
        await raised("rsh_d", day(2));
        await fact("rsh_d", "in-transit-recorded.v1", { occurredAt: day(3), detail: null });
        await requested("rsh_d", { remedyId: "rmd_again", affectedOrderLineIds: null, requestedAt: day(5) });
        // A correction and a scan of a return with no intake, and facts for a return that was never requested.
        await corrected("rsh_c", { owner: "usr_lead" });
        await fact("rsh_c", "duplicate-intake-scan-observed.v1", { observedAt: day(21) });
        await fact("rsh_none", "delivered.v1", { deliveredAt: day(5), detail: null });
        // Packages no return matches: recorded again, then reconciled; and one with no weight.
        await recorded("urp_a");
        await recorded("urp_a", { notes: "torn corner", measuredWeightOunces: "3.250" });
        await packageFact("urp_a", "reconciled.v1", {
          returnShipmentId: "rsh_a",
          reconciledByUserId: "usr_lead",
          reconciledAt: day(8),
          reason: "matching insert",
        });
        await recorded("urp_b", { measuredWeightOunces: null, evidence: null });
        await packageFact("urp_none", "reconciled.v1", { returnShipmentId: "rsh_a", reconciledAt: day(8) });
        // A fact outside the prefix and other types are passed over.
        await appendTo("fulfillments.return-shipment-rsh_z", "fulfillment.return-shipment.requested.v2", {});
        await fact("rsh_c", "provider-event-received.v1", {});
        note("a", await probe());
        await ts();
        await parity();
        expect(await page("rsh_a")).toMatchObject([
          {
            status: "received",
            label_status: "ready",
            label_failure_reason: null,
            postage_amount_cents: 451,
            current_exception_type: null,
            affected_order_line_ids: ["orl_1"],
            milestones: ["requested", "ready-to-ship", "carrier-accepted", "in-transit", "delivered", "received"].map(
              (status) => ({ status }),
            ),
            exceptions: [{ exceptionType: "delayed" }, { exceptionType: "damaged", notes: null }],
            facility_intake: {
              custodyIdentifier: "bin-9",
              lastCorrectedAt: day(8),
              discrepancies: [
                { sku: "sku_1", owner: "usr_lead", nextAction: "refund" },
                { sku: "sku_2", owner: "usr_lead", nextAction: "refund" },
              ],
            },
            intake_corrections: [{ owner: "usr_lead" }, { nextAction: "refund" }],
            duplicate_intake_scan_count: 2,
          },
        ]);
        expect(await page("rsh_a", CUSTOMER)).toMatchObject([
          { status: "received", destination_city: "Newark", current_exception_type: null },
        ]);
        expect(await page("rsh_b")).toMatchObject([
          {
            status: "cancelled",
            facility_id: null,
            facility_config_version: "seller-v3",
            selection_policy_version: "seller-v3",
            affected_order_line_ids: [],
            label_status: "voided",
            postage_amount_cents: 0,
          },
        ]);
        expect(await page("rsh_b", CUSTOMER)).toMatchObject([{ label_status: "voided", label_document_url: null }]);
        expect(await page("rsh_c")).toMatchObject([
          { status: "expired", facility_intake: null, milestones: [{}, { status: "expired" }] },
        ]);
        expect(((await page("rsh_c"))[0]!.milestones as object[])[1]).not.toHaveProperty("detail");
        expect(await page("rsh_d")).toMatchObject([
          {
            status: "in-transit",
            remedy_id: "rmd_again",
            affected_order_line_ids: null,
            milestones: [{ status: "requested", occurredAt: day(5) }],
            exceptions: [],
          },
        ]);
        expect(await page("urp_a", PACKAGE)).toMatchObject([
          { notes: "torn corner", return_shipment_id: "rsh_a", reconciliation_reason: "matching insert" },
        ]);
        expect(await page("urp_b", PACKAGE)).toMatchObject([{ measured_weight_ounces: null, evidence: null }]);
        for (const [id, table] of [
          ["rsh_none", OPERATOR],
          ["rsh_z", OPERATOR],
          ["urp_none", PACKAGE],
        ] as const)
          expect(await page(id, table)).toEqual([]);
        console.info("a: labels, scans, exceptions, intake, corrections, packages, repeated requests and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await labelReady("rsh_c");
        await requested("rsh_f");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "return-shipment-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "return-shipment-incumbent" });
        await fact("rsh_f", "carrier-accepted.v1", { occurredAt: day(3), detail: null });
        const handedBack = await token(control);
        expect(note("b-native", await probe())).toMatch(/^applied /);
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "return-shipment-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows and settle revision 1, as the incumbent's own sync does on its
        // target. A stray row on each side shows that nothing is truncated,
        // and a missing page comes back.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `INSERT INTO fulfillment_unidentified_return_package_pages
              SELECT (jsonb_populate_record(p, '{"unidentified_package_id":"stray","custody_identifier":"bin-stray"}')).*
              FROM fulfillment_unidentified_return_package_pages p WHERE unidentified_package_id='urp_b'`,
          );
          await db.query("DELETE FROM fulfillment_return_shipment_operator_pages WHERE return_shipment_id='rsh_a'");
        }
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "return-shipment-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await page("stray", PACKAGE)).toMatchObject([{ custody_identifier: "bin-stray" }]);
        expect(await page("rsh_a")).toMatchObject([{ status: "received", duplicate_intake_scan_count: 2 }]);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: a replay over kept rows settles revision 1 with the incumbent's rows");

        // An operator's rebuild replays even a current group and adds no entry
        // to a list a second time.
        const kept = await pages(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pages(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL rejects a missing member, a time, count or weight that is
        // not one, a second package in one bin and a correction of an intake
        // whose discrepancies are not a list. The handler throws over a missing
        // destination, address, metadata, intake or correction. Each
        // quarantines its stream on both sides with nothing written, and later
        // facts on it are deferred while another stream moves.
        await requested("rsh_q1", { orderId: undefined });
        await requested("rsh_q2", { requestedAt: "soon" });
        await labelReady("rsh_q2");
        await requested("rsh_q3", { destinationSnapshot: null });
        await requested("rsh_q4", { destinationSnapshot: { ...seller, postalAddress: undefined } });
        await requested("rsh_q5", { metadata: null });
        await requested("rsh_q6", { metadata: "none" });
        await requested("rsh_q7", { shipFromSnapshot: undefined });
        await requested("rsh_q8");
        await labelReady("rsh_q8", { postageAmountCents: 4.5 });
        await requested("rsh_q9");
        await fact("rsh_q9", "facility-intake-completed.v1", {});
        await requested("rsh_qa");
        await fact("rsh_qa", "facility-intake-corrected.v1", { correction: null });
        await requested("rsh_qb");
        await received("rsh_qb", { discrepancies: "none" });
        await corrected("rsh_qb");
        await recorded("urp_q1", { custodyIdentifier: "bin-urp_a" });
        await recorded("urp_q2", { measuredWeightOunces: "heavy" });
        await requested("rsh_g");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        for (const id of ["rsh_q3", "rsh_q4", "rsh_q5"])
          for (const table of [OPERATOR, CUSTOMER]) expect(await page(id, table)).toEqual([]);
        expect(await page("rsh_q9")).toMatchObject([{ status: "requested", facility_intake: null }]);
        expect(await page("rsh_g")).toHaveLength(1);
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        for (const [label, id] of [
          ["d-retry", "rsh_q1"],
          ["d-retry-throw", "rsh_q3"],
        ] as const) {
          note(label, await probe({ retry: returnStream(id) }));
          const retried = await leased(otherControl, "return-shipment-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(returnStream(id), ctx),
          );
          note(label + "-incumbent", String(retried.state));
        }
        note("d-retry-none", await probe({ retry: returnStream("none_blocked") }));
        await parity();
        console.info("d: PostgreSQL rejections and handler throws quarantine the same streams; retries match");

        // Binds this port does not build stall the native group without
        // writing: an array and an object where the incumbent binds text, and
        // an object in a destination. The incumbent applies each on handback.
        const stalls: [string, string, () => Promise<number>][] = [
          ["c", "rsh_s1", () => requested("rsh_s1", { returnDirective: ["a", "b,c"] })],
          ["o", "rsh_s2", () => requested("rsh_s2", { costAllocationReference: { code: "r" } })],
          ["r", "rsh_s3", () => requested("rsh_s3", { destinationSnapshot: { ...facility, region: ["x", 1] } })],
        ];
        const stalledAt: Record<string, number> = {};
        for (const [label, id, append] of stalls) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const position = await append();
          stalledAt[label] = position;
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(position - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(position), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the pages unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await page(id)).toEqual([]);
          note(label + "-incumbent", String((await ts(native, control, "return-shipment-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await page("rsh_s1")).toMatchObject([{ return_directive: '{"a","b,c"}' }]);
        expect(await page("rsh_s2")).toMatchObject([{ cost_allocation_reference: '{"code":"r"}' }]);
        expect(await page("rsh_s3", CUSTOMER)).toMatchObject([{ destination_region: '{"x","1"}' }]);
        console.info("c, o, r: unported binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild. Nothing is
        // truncated, so the rows the incumbent wrote stay on both sides.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const held = await pages(native);
        note("e-steps", await recoverUntilSettled(probe));
        // The native replay stops at the first unported fact, not at the
        // blocked streams: its ledger and checkpoint show where.
        const atC = (await ledger(native)).find((r) => Number(r.global_position) === stalledAt.c);
        note("e-native-c", atC ? String(atC.status) : "none");
        note("e-native-checkpoint", String(Number((await checkpoint(native))?.pos ?? Number.NaN) - stalledAt.c!));
        let incumbentRebuild = "completed";
        await leased(otherControl, "return-shipment-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        expect(await pages(native)).toEqual(held);
        expect(await pages(inc)).toEqual(held);
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: replay with blocked streams and unported facts");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 33 31",
  "b-incumbent=2",
  "b-native=applied 36 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 36 0",
  "g-steps=reset,completed",
  "g-after=applied 36 0",
  "d=applied 56 20",
  'd-blocked=[["fulfillment.return-shipment-rsh_q1",0],["fulfillment.return-shipment-rsh_q2",1],["fulfillment.return-shipment-rsh_q3",0],["fulfillment.return-shipment-rsh_q4",0],["fulfillment.return-shipment-rsh_q5",0],["fulfillment.return-shipment-rsh_q6",0],["fulfillment.return-shipment-rsh_q7",0],["fulfillment.return-shipment-rsh_q8",0],["fulfillment.return-shipment-rsh_q9",0],["fulfillment.return-shipment-rsh_qa",0],["fulfillment.return-shipment-rsh_qb",0],["fulfillment.unidentified-return-package-urp_q1",0],["fulfillment.unidentified-return-package-urp_q2",0]]',
  "d-retry=still blocked",
  "d-retry-incumbent=still-blocked",
  "d-retry-throw=still blocked",
  "d-retry-throw-incumbent=still-blocked",
  "d-retry-none=already resolved",
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 57 0",
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 58 0",
  "r-native=page refused",
  "r-incumbent=1",
  "r-resume=applied 59 0",
  "e-steps=reset,recovery database error",
  "e-native-c=transient",
  "e-native-checkpoint=-1",
  "e-incumbent=Projection group 'fulfillment.fulfillment-return-shipment-projection' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
];
