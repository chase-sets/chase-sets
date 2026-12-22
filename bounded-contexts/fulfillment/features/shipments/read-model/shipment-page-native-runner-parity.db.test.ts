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
import { fulfillmentShipmentSchemaMigrations } from "./schema";

const name = "fulfillment_shipment_page_runner_parity";
const identity = "fulfillment-shipment-projection";
const key = identity + ":fulfillment:v1";
const leaseName = "projection-group:fulfillment." + identity;
const eventTypes = [
  "fulfillment.shipment.cancellation-conflict-recorded",
  "fulfillment.shipment.cancelled",
  "fulfillment.shipment.created",
  "fulfillment.shipment.delivered",
  "fulfillment.shipment.dispatched",
  "fulfillment.shipment.exception-raised",
  "fulfillment.shipment.label-attached",
  "fulfillment.shipment.label-purchase-failed",
  "fulfillment.shipment.label-refund-status-recorded",
  "fulfillment.shipment.label-voided",
  "fulfillment.shipment.package-prepared",
  "fulfillment.shipment.packing-line-confirmed",
  "fulfillment.shipment.packing-line-quantity-set",
  "fulfillment.shipment.packing-line-unconfirmed",
  "fulfillment.shipment.packing-started",
  "fulfillment.shipment.returned",
];
const roles = ["shipment_page_source_reader", "shipment_page_target_writer", "shipment_page_lease_writer"] as const;
const schemas = [
  "shipment_page_events",
  "shipment_page_native",
  "shipment_page_control",
  "shipment_page_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.FULFILLMENT_SHIPMENT_PAGE_RUNNER_URL,
    marker = process.env.FULFILLMENT_SHIPMENT_PAGE_RUNNER_MARKER,
    binary = process.env.FULFILLMENT_SHIPMENT_PAGE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.FULFILLMENT_SHIPMENT_PAGE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_shipment_page_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_shipment_page_runner_parity$/u.test(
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
    throw new Error("invalid fulfillment shipment page runner fixture");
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
          [name, "fulfillment-shipment-page-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(fulfillment));
    // The deployed unique indexes, which a migration adds concurrently.
    for (const index of [
      "fulfillment_shipment_pages_display_reference_key ON fulfillment_shipment_pages (display_reference) WHERE display_reference <> ''",
      "fulfillment_shipment_pages_postage_label_idx ON fulfillment_shipment_pages (postage_provider_name, postage_provider_label_id) WHERE postage_provider_label_id IS NOT NULL",
    ]) {
      const [, definition] = index.split(" ON ");
      const migration = fulfillmentShipmentSchemaMigrations
        .flatMap((entry) => entry.statements ?? [])
        .find((sql) => String(sql).includes("CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS " + index.split(" ")[0]));
      expect(String(migration).replace(/\s+/gu, " ")).toContain(definition);
      await target.query("CREATE UNIQUE INDEX " + index);
    }
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO shipment_page_source_reader",
  );
  // A creation removes the shipment's lines; nothing else is deleted, and the
  // API's postage tables are not touched. The replay-only reset clears the
  // subscription's ledger, checkpoint and marker and no rows.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON fulfillment_shipment_pages,fulfillment_shipment_exception_pages,fulfillment_label_address_override_audit_pages,fulfillment_shipment_tenant_resolutions TO shipment_page_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON fulfillment_shipment_line_pages TO shipment_page_target_writer;
        GRANT SELECT,INSERT ON fulfillment_shipment_conflict_pages TO shipment_page_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO shipment_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO shipment_page_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO shipment_page_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO shipment_page_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Fulfillment's own shipment page subscription from its handler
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
  if (!result.acquired) throw new Error("incumbent could not acquire the shipment page lease");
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
    ["fulfillment_shipment_pages", "shipment_id"],
    ["fulfillment_shipment_line_pages", "shipment_id, line_index, line_id"],
    ["fulfillment_shipment_exception_pages", "shipment_id, raised_at"],
    ["fulfillment_shipment_conflict_pages", "shipment_id, order_id, conflict_kind, origin"],
    ["fulfillment_label_address_override_audit_pages", "shipment_id, recorded_at"],
    ["fulfillment_shipment_tenant_resolutions", "shipment_id"],
  ] as const;
  const rows: string[] = [];
  for (const [table, order] of tables)
    rows.push(
      ...(
        await db.query(`SELECT p.shipment_id || ' ' || to_jsonb(p)::text AS page FROM ${table} p ORDER BY ${order}`)
      ).rows.map((row) => `${table} ${String(row.page)}`),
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
  const dir = await mkdtemp(join(tmpdir(), "shipment-page-runner-"));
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
        if (!(await done)) throw new Error("shipment page runner exited without receipt");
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
  "replays stored shipment facts natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing shipment page fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      type AppendOptions = { tenant?: string };
      const contextFor = ({ tenant = "tnt_shipment_page_fixture" }: AppendOptions) =>
        ({
          tenantId: tenant,
          audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
        }) as EventStoreContext;
      async function appendTo(
        streamId: string,
        type: string,
        payload: Record<string, unknown>,
        options: AppendOptions = {},
      ) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: contextFor(options),
          events: [{ eventType: type, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const at = "2026-12-01T00:00:00.000Z";
      const day = (n: number) => `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`;
      const shipmentStream = (id: string) => "fulfillment.shipment-" + id;
      const fact = (id: string, type: string, data: Record<string, unknown>, options: AppendOptions = {}) =>
        appendTo(shipmentStream(id), "fulfillment.shipment." + type, { shipmentId: id, ...data }, options);
      const line = (id: string, data: Record<string, unknown> = {}) => ({
        lineId: id,
        orderLineId: "orl_" + id,
        catalogItemId: "cat_1",
        productId: "cat_1::d1:o1",
        itemTitle: "Pok\u00e9mon " + id,
        itemSubtitle: null,
        productSummary: "Near Mint",
        quantity: 2,
        packingConfirmedAt: null,
        ...data,
      });
      const address = (name: string) => ({ recipientName: name, addressLine1: "1 Example St", postalCode: "00001" });
      const created = (id: string, data: Record<string, unknown> = {}, options: AppendOptions = {}) =>
        fact(
          id,
          "created",
          {
            orderId: "ord_" + id,
            buyerAccountId: "acc_buyer",
            sellerAccountId: "acc_fixture",
            shippingOption: "standard",
            shippingDestinationSnapshot: address("Example Buyer"),
            shippingOriginSnapshot: address("Example Seller"),
            shippingPlanSnapshot: { packages: [{ weightOunces: 1.5 }], version: 1 },
            lines: [line("l1"), line("l2", { quantity: 3 })],
            createdAt: at,
            ...data,
          },
          options,
        );
      const attached = (id: string, label: string | null, data: Record<string, unknown> = {}) =>
        fact(id, "label-attached", {
          shippingMethod: "usps-ground",
          carrierName: "USPS",
          labelReference: "lbl_" + label,
          labelDocumentUrl: "https://labels.example/" + label,
          trackingIdentifier: "9400",
          postageProviderName: "shippo",
          postageProviderMode: "test",
          postageProviderShipmentId: "psh_1",
          postageProviderLabelId: label,
          postageRateId: "rate_1",
          postageServiceLevel: "ground",
          postageAmountCents: 451,
          postageCurrency: "USD",
          attachedAt: day(4),
          ...data,
        });
      const voided = (id: string, refundStatus: string, data: Record<string, unknown> = {}) =>
        fact(id, "label-voided", { refundStatus, refundReference: "ref_1", voidedAt: day(5), ...data });
      const refunded = (id: string, refundStatus: string, data: Record<string, unknown> = {}) =>
        fact(id, "label-refund-status-recorded", {
          refundStatus,
          refundReference: "ref_2",
          resolvedAt: day(6),
          ...data,
        });
      const conflict = (id: string, origin: string, data: Record<string, unknown> = {}) =>
        fact(id, "cancellation-conflict-recorded", {
          orderId: "ord_" + id,
          origin,
          reason: "buyer-request",
          shipmentStatus: "dispatched",
          ...data,
        });
      const raised = (id: string, raisedAt: string, data: Record<string, unknown> = {}) =>
        fact(id, "exception-raised", { exceptionType: "lost", notes: "no scans", raisedAt, ...data });
      const ts = (db = inc, c = otherControl, owner = "shipment-page-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "shipment-page-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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
      const page = async (id: string, table = "fulfillment_shipment_pages") =>
        (await pages(native))
          .filter((p) => p.startsWith(`${table} ${id} `))
          .map((p) => JSON.parse(p.slice(table.length + id.length + 2)) as Record<string, unknown>);
      const lines = async (id: string) =>
        (await page(id, "fulfillment_shipment_line_pages")).map((l) => [
          l.line_id,
          l.line_index,
          l.quantity,
          l.packing_confirmed_quantity,
          l.packing_confirmed_at !== null,
        ]);

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A shipment through packing, a label with changed addresses, a void
        // and its refund, a second label, dispatch, an exception and delivery.
        const ulid = "shp_01JFXYZ8ABCDEFGHJKMNPQRSTV";
        await created(ulid);
        await fact(ulid, "packing-started", { startedAt: day(2) });
        await fact(ulid, "packing-line-confirmed", { lineId: "l1", confirmedAt: day(2) });
        await fact(ulid, "packing-line-quantity-set", {
          lineId: "l2",
          confirmedQuantity: 1,
          confirmedAt: null,
          setAt: day(2),
        });
        await fact(ulid, "packing-line-unconfirmed", { lineId: "l1", unconfirmedAt: day(3) });
        await fact(ulid, "packing-line-quantity-set", {
          lineId: "l2",
          confirmedQuantity: 3,
          confirmedAt: day(3),
          setAt: day(3),
        });
        await fact(ulid, "package-prepared", { packageCount: 1, preparedAt: day(3) });
        await attached(ulid, "pl_1", {
          addressOverrideAudit: {
            timestamp: day(4),
            changedSide: "recipient",
            reason: "buyer moved",
            actor: "usr_1",
            originalSenderSnapshot: address("Example Seller"),
            submittedSenderAddress: address("Example Seller"),
            originalRecipientSnapshot: address("Example Buyer"),
            submittedRecipientAddress: { ...address("Example Buyer"), addressLine2: null },
          },
        });
        await voided(ulid, "submitted");
        // A refund for another label is passed over; its own closes the void.
        await refunded(ulid, "rejected", { postageProviderLabelId: "pl_other" });
        await refunded(ulid, "refunded", { postageProviderLabelId: "pl_1" });
        await refunded(ulid, "rejected");
        await attached(ulid, "pl_2", { attachedAt: day(7), postageAmountCents: "0" });
        await fact(ulid, "dispatched", { dispatchedAt: day(8) });
        await raised(ulid, day(9));
        await fact(ulid, "delivered", { deliveredAt: day(10) });
        // A refused label, then one whose void the provider rejects.
        await created("shp_b", { shippingPlanSnapshot: null });
        await fact("shp_b", "label-purchase-failed", {
          postageProviderName: "shippo",
          postageProviderMode: "test",
          errorCode: null,
          errorMessage: "insufficient funds",
          failedAt: day(3),
        });
        await attached("shp_b", "pl_3");
        await voided("shp_b", "queued", { refundReference: null });
        await refunded("shp_b", "rejected");
        // Cancelled too late: each origin keeps its first conflict. An
        // exception raised twice at one time keeps its last text.
        await created("shp_c", { shippingDestinationSnapshot: null });
        await fact("shp_c", "cancelled", { cancelledAt: day(3) });
        await conflict("shp_c", "order-cancelled");
        await conflict("shp_c", "order-cancelled", { reason: "again" });
        await conflict("shp_c", "payment-fraud-warning", { reason: null });
        await raised("shp_c", day(4));
        await raised("shp_c", day(4), { notes: null, exceptionType: "damaged" });
        await raised("shp_c", day(5));
        // The same shipment again replaces its lines and keeps its status.
        await created("shp_d", { lines: [line("l1", { packingConfirmedAt: day(1) }), line("l9")] });
        await fact("shp_d", "package-prepared", { packageCount: 2, preparedAt: day(3) });
        await created("shp_d", {
          createdAt: day(4),
          lines: [
            line("l2", { packingConfirmedAt: day(4) }),
            line("l3", { packingConfirmedAt: day(4), packingConfirmedQuantity: 1 }),
          ],
        });
        // Another tenant's creation quarantines the postage authority only.
        await created("shp_e", { lines: [] });
        await created("shp_e", { createdAt: day(5), lines: [] }, { tenant: "tnt_other" });
        await fact("shp_e", "returned", { returnedAt: day(6) });
        // An update for an unknown shipment changes nothing, as does a line it
        // does not hold.
        await fact("shp_none", "dispatched", { dispatchedAt: day(2) });
        await fact("shp_e", "packing-line-confirmed", { lineId: "l7", confirmedAt: day(7) });
        // A fact outside the prefix and another type are passed over.
        await appendTo("fulfillments.shipment-shp_z", "fulfillment.shipment.created", {
          shipmentId: "shp_z",
          lines: [],
        });
        await fact("shp_e", "admission-recorded", {});
        note("a", await probe());
        await ts();
        await parity();
        expect(await page(ulid)).toMatchObject([
          {
            tenant_id: "tnt_shipment_page_fixture",
            display_reference: "SHP-MNPQRSTV",
            status: "delivered",
            package_status: "packed",
            package_count: 1,
            label_status: "purchased",
            label_reference: "lbl_pl_2",
            label_refund_status: null,
            postage_amount_cents: 0,
            label_voided_at: null,
            current_exception_type: null,
            exception_raised_at: null,
          },
        ]);
        expect(await lines(ulid)).toEqual([
          ["l1", 0, 2, 0, false],
          ["l2", 1, 3, 3, true],
        ]);
        expect(await page(ulid, "fulfillment_label_address_override_audit_pages")).toMatchObject([
          { changed_side: "recipient", submitted_recipient_address: { addressLine2: null } },
        ]);
        expect(await page(ulid, "fulfillment_shipment_exception_pages")).toHaveLength(1);
        expect(await page("shp_b")).toMatchObject([
          {
            display_reference: "shp_b",
            shipping_plan_snapshot: {},
            status: "label-attached",
            label_status: "void-rejected",
            label_refund_status: "rejected",
            label_refund_reference: "ref_2",
            label_error_message: null,
          },
        ]);
        expect(await page("shp_c")).toMatchObject([
          { status: "exception", shipping_destination_snapshot: null, current_exception_type: "lost" },
        ]);
        expect(await page("shp_c", "fulfillment_shipment_conflict_pages")).toMatchObject([
          { origin: "order-cancelled", reason: "buyer-request" },
          { origin: "payment-fraud-warning", reason: null },
        ]);
        expect(await page("shp_c", "fulfillment_shipment_exception_pages")).toMatchObject([
          { exception_type: "damaged", notes: null },
          { exception_type: "lost" },
        ]);
        expect(await page("shp_d")).toMatchObject([{ status: "awaiting-label", package_count: 2 }]);
        expect(await lines("shp_d")).toEqual([
          ["l2", 0, 2, 2, true],
          ["l3", 1, 2, 1, true],
        ]);
        expect(await page("shp_e")).toMatchObject([{ tenant_id: "tnt_other", status: "returned" }]);
        expect(await page("shp_e", "fulfillment_shipment_tenant_resolutions")).toMatchObject([
          {
            tenant_id: "tnt_shipment_page_fixture",
            status: "quarantined",
            reason_code: "projection-identity-mismatch",
          },
        ]);
        for (const id of ["shp_none", "shp_z"]) expect(await page(id)).toEqual([]);
        console.info("a: packing, labels, refunds, conflicts, exceptions, repeated creations and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await fact("shp_d", "dispatched", { dispatchedAt: day(6) });
        await created("shp_f");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "shipment-page-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "shipment-page-incumbent" });
        await fact("shp_f", "packing-started", { startedAt: day(3) });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "shipment-page-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows and settle revision 1, as the incumbent's own sync does on its
        // target. A stray row on each side shows that nothing is truncated, and
        // the replay brings back a page a crash emptied.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO fulfillment_shipment_tenant_resolutions VALUES ('stray','t','a','resolved','kept','2026-12-01T00:00:00Z')",
          );
          await db.query("DELETE FROM fulfillment_shipment_pages WHERE shipment_id=$1", [ulid]);
        }
        expect(await lines(ulid)).toEqual([]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "shipment-page-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await page("stray", "fulfillment_shipment_tenant_resolutions")).toMatchObject([{ reason_code: "kept" }]);
        expect(await page(ulid)).toMatchObject([{ status: "delivered", label_reference: "lbl_pl_2" }]);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: a replay over kept rows settles revision 1 with the incumbent's rows");

        // An operator's rebuild replays even a current group over its rows.
        const kept = await pages(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pages(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL rejects a missing member, a time or count that is not one,
        // a repeated line, a page this projection never wrote, a label another
        // shipment holds and an undefined snapshot. A second shipment whose
        // reference collides fails in the incumbent's aborted retry, and the
        // handler throws over lines it cannot read. Each quarantines its stream
        // on both sides with nothing written, and later facts on it are
        // deferred while another stream moves.
        await created("shp_q1", { orderId: undefined });
        await created("shp_q2", { createdAt: "soon" });
        await fact("shp_q2", "dispatched", { dispatchedAt: day(2) });
        await created("shp_q3", { lines: [line("l1"), line("l1")] });
        await created("shp_q4", { lines: undefined });
        await created("shp_q5", { lines: [line("l1"), null] });
        await created("shp_q6", { shippingOriginSnapshot: undefined });
        await created("shp_01JFXYZ8ZZZZZZZZZZMNPQRSTV");
        await conflict("shp_q7", "order-cancelled");
        await raised("shp_q8", day(2));
        await created("shp_q9");
        await attached("shp_q9", "pl_2");
        await created("shp_qa");
        await attached("shp_qa", "pl_5", { postageAmountCents: 4.5 });
        await created("shp_qb");
        await attached("shp_qb", "pl_6", { addressOverrideAudit: { timestamp: day(4) } });
        await created("shp_g");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        for (const id of ["shp_q3", "shp_q5", "shp_01JFXYZ8ZZZZZZZZZZMNPQRSTV"]) expect(await page(id)).toEqual([]);
        expect(await page("shp_qb")).toMatchObject([{ label_status: "not-purchased" }]);
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        for (const [label, id] of [
          ["d-retry", "shp_q1"],
          ["d-retry-throw", "shp_q4"],
          ["d-retry-collision", "shp_01JFXYZ8ZZZZZZZZZZMNPQRSTV"],
        ] as const) {
          note(label, await probe({ retry: shipmentStream(id) }));
          const retried = await leased(otherControl, "shipment-page-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(shipmentStream(id), ctx),
          );
          note(label + "-incumbent", String(retried.state));
        }
        note("d-retry-none", await probe({ retry: shipmentStream("none_blocked") }));
        await parity();
        console.info("d: PostgreSQL rejections and handler throws quarantine the same streams; retries match");

        // Binds this port does not build stall the native group without
        // writing: an array and an object where the incumbent binds text, and
        // an array in a line. The incumbent applies each on handback.
        const stalls: [string, string, () => Promise<number>][] = [
          ["c", "shp_s1", () => created("shp_s1", { buyerAccountId: ["acc", "b,c"] })],
          ["o", "shp_s2", () => created("shp_s2", { shippingOption: { code: "r" } })],
          ["r", "shp_s3", () => created("shp_s3", { lines: [line("l1", { itemSubtitle: ["x", 1] })] })],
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
          // The stall quarantines no stream and leaves the page unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await page(id)).toEqual([]);
          note(label + "-incumbent", String((await ts(native, control, "shipment-page-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
        }
        expect(await page("shp_s1")).toMatchObject([{ buyer_account_id: '{"acc","b,c"}' }]);
        expect(await page("shp_s2")).toMatchObject([{ shipping_option: '{"code":"r"}' }]);
        expect(await page("shp_s3", "fulfillment_shipment_line_pages")).toMatchObject([{ item_subtitle: '{"x","1"}' }]);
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
        await leased(otherControl, "shipment-page-incumbent", (ctx) =>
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

const RECEIPTS = ["empty=applied 0 0",
        "a=applied 39 37",
        "b-incumbent=2",
        "b-native=applied 42 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        "f-generation={\"state\":\"active\",\"rebuilding\":false,\"projection_revision\":1}",
        "f-current=current",
        "f-after=applied 42 0",
        "g-steps=reset,completed",
        "g-after=applied 42 0",
        "d=applied 59 17",
        "d-blocked=[[\"fulfillment.shipment-shp_01JFXYZ8ZZZZZZZZZZMNPQRSTV\",0],[\"fulfillment.shipment-shp_q1\",0],[\"fulfillment.shipment-shp_q2\",1],[\"fulfillment.shipment-shp_q3\",0],[\"fulfillment.shipment-shp_q4\",0],[\"fulfillment.shipment-shp_q5\",0],[\"fulfillment.shipment-shp_q6\",0],[\"fulfillment.shipment-shp_q7\",0],[\"fulfillment.shipment-shp_q8\",0],[\"fulfillment.shipment-shp_q9\",0],[\"fulfillment.shipment-shp_qa\",0],[\"fulfillment.shipment-shp_qb\",0]]",
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-throw=still blocked",
        "d-retry-throw-incumbent=still-blocked",
        "d-retry-collision=still blocked",
        "d-retry-collision-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 60 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 61 0",
        "r-native=page refused",
        "r-incumbent=1",
        "r-resume=applied 62 0",
        "e-steps=reset,recovery database error",
        "e-native-c=transient",
        "e-native-checkpoint=-1",
        "e-incumbent=Projection group 'fulfillment.fulfillment-shipment-projection' cannot complete rebuild with blocked streams.",
        "e-generation=[{\"state\":\"rebuilding\",\"rebuilding\":true,\"projection_revision\":1},{\"state\":\"rebuilding\",\"rebuilding\":true,\"projection_revision\":1}]"];
