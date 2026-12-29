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
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as fulfillmentModule } from "../../../../index";

const name = "fulfillment_source_runners_parity";
type GroupName = "orders" | "fraud";
/** In the order each side runs them. */
const groupNames = ["orders", "fraud"] as const;
const projection = (name: string, sourceContextName: string, eventTypes: string[]) => ({
  projectionName: "fulfillment-" + name,
  subscriptionName: "fulfillment." + name,
  sourceContextName,
  eventTypes,
  key: `fulfillment-${name}:${sourceContextName}:v1`,
  leaseName: "projection-group:fulfillment.fulfillment-" + name,
});
const projections = {
  orders: projection("order-source-projection", "ordering", [
    "ordering.order.created",
    "ordering.order.pending-payment-recorded",
    "ordering.order.cancelled",
    "ordering.order.ready-for-fulfillment-recorded",
  ]),
  fraud: projection("payment-fraud-source-projection", "payments", [
    "payments.payment-fraud-warning-received",
    "payments.payment-fraud-review-opened",
    "payments.payment-fraud-review-closed",
  ]),
};
const channel = "platform_event_store_commits";
const roles = [
  "fulfillment_sources_source_reader",
  "fulfillment_sources_target_writer",
  "fulfillment_sources_lease_writer",
] as const;
const schemas = [
  "fulfillment_sources_events",
  "fulfillment_sources_native",
  "fulfillment_sources_control",
  "fulfillment_sources_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.FULFILLMENT_SOURCE_RUNNERS_URL,
    marker = process.env.FULFILLMENT_SOURCE_RUNNERS_MARKER,
    binary = process.env.FULFILLMENT_SOURCE_RUNNERS_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.FULFILLMENT_SOURCE_RUNNERS_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_source_runners_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_source_runners_parity$/u.test(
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
    throw new Error("invalid fulfillment source runner fixture");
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
          [name, "fulfillment-source-runners-parity:" + marker, roles, major],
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
  // Fulfillment's full schema, its event store among it: the commands read and
  // append to shipment streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(fulfillmentModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO fulfillment_sources_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO fulfillment_sources_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO fulfillment_sources_target_writer;
        GRANT SELECT,INSERT,UPDATE ON fulfillment_order_sources,fulfillment_payment_fraud_review_holds TO fulfillment_sources_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON fulfillment_order_source_lines TO fulfillment_sources_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO fulfillment_sources_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO fulfillment_sources_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO fulfillment_sources_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO fulfillment_sources_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO fulfillment_sources_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds both projections from Fulfillment's manifest and its shipment
// commands; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role. One schema serves both sources.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, name: GroupName) {
  const { projectionName, subscriptionName, sourceContextName, eventTypes, key } = projections[name];
  const services = fulfillmentModule.createServices(createProjectionAwarePool(target), {});
  const matches = fulfillmentModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName,
    handlerKind: "projection",
    sourceContextName,
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(expect.arrayContaining(eventTypes));
  const runner = createSubscriptionRunner("fulfillment", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (fulfillmentModule.projectionGroups ?? []).filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "fulfillment",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...fulfillmentModule,
          eventSubscriptions: fulfillmentModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only" });
  expect(group?.handlerKind).not.toBe("reaction");
  return { runner, group: group! };
}

async function leased<T>(
  control: PgQueryable,
  group: GroupName,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: projections[group].leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the fulfillment source lease");
  return result.result;
}
async function token(db: PgQueryable, group: GroupName) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [projections[group].leaseName],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable, group: GroupName) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name=$3 AND subscription_version=1`,
    [projections[group].key, projections[group].projectionName, projections[group].sourceContextName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time. A
// rolled back append spends positions, so only their order is compared. A
// shipment's line ids are minted too.
async function events(db: PgQueryable) {
  return (
    await db.query<{
      stream_id: string;
      event_type: string;
      payload: string;
      trace_id: string | null;
    }>(
      `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        regexp_replace(payload::text,'"lineId": "spl_[0-9A-HJKMNP-TV-Z]{26}"','"lineId": "minted"','g') AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
    )
  ).rows;
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
    )
  ).rows;
}
// Every column of the tables the two projections own, as text.
async function owned(db: PgQueryable) {
  return (
    await db.query(
      `SELECT 'order' AS name,t::text AS row FROM fulfillment_order_sources t
        UNION ALL SELECT 'line',t::text FROM fulfillment_order_source_lines t
        UNION ALL SELECT 'hold',t::text FROM fulfillment_payment_fraud_review_holds t ORDER BY 1,2`,
    )
  ).rows;
}
// The row count of every table: a command that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  const { rows: counted } = await db.query(
    rows.map(({ name }) => `SELECT '${name}' AS name,count(*)::int AS count FROM "${name}"`).join(" UNION ALL "),
  );
  return counted;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent PostgreSQL's message.
async function quarantineDetail(db: PgQueryable, group: GroupName) {
  const { key } = projections[group];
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

async function generation(db: PgQueryable, group: GroupName) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projections[group].projectionName],
    )
  ).rows[0];
}

type ProbeInput = { group: GroupName; step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "fulfillment-source-runners-"));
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
      const probe = async (input: ProbeInput) => {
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
        if (!(await done)) throw new Error("fulfillment source runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe({ group: "orders" })).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe);
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type Facts = Record<string, unknown>;
const at = (n: number, time = "00:00:00.000Z") => "2026-07-" + String(n).padStart(2, "0") + "T" + time;
/** The canonical id an order group's receipts ask for. */
const ulid = (prefix: string, n: number) => prefix + "_01ARYZ6S41" + String(n).padStart(16, "0");

/** Every choice below comes from here, so a run is the same each time. */
function seeded(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  return { next, pick };
}

const plainAddress = {
  name: "Ada",
  line1: "1 Main",
  city: "Provo",
  state: "UT",
  postalCode: "84601",
  country: "US",
};

function address({ pick }: ReturnType<typeof seeded>): Facts {
  return {
    ...plainAddress,
    name: pick(["Ada", " Ada ", "\u00c9lodie"]),
    company: pick([null, undefined, " ", "Cards Ltd"]),
    line2: pick([null, "Unit 2", ""]),
    country: pick(["US", "us", " ca "]),
    phone: pick([null, "+1 555 0100", 5]),
    email: pick([undefined, " buyer@example.test "]),
    verification: pick([
      undefined,
      null,
      { status: "maybe" },
      { status: "verified", source: "easypost", checkedAt: at(1) },
      { status: "unverified", source: " ", buyerDecision: "provider-unavailable" },
      {
        status: "corrected",
        buyerDecision: "accepted-suggested",
        suggestedAddress: { ...plainAddress, line2: " Unit 3 ", verification: { status: "verified" } },
        messages: ["Unit missing", " ", 4],
      },
    ]),
  };
}

function line({ pick }: ReturnType<typeof seeded>, index: number): Facts {
  return {
    lineId: "oln_" + index,
    catalogItemId: "cat_" + pick([1, 2]),
    productId: "prd_" + pick([1, 2]),
    itemTitle: pick(["Card", " Card "]),
    itemSubtitle: pick([null, "Holo", " "]),
    productSummary: pick([null, "NM"]),
    quantity: pick([1, 2, 3]),
    ...(index === 0 ? { cardVariant: "Reverse Foil" } : {}),
  };
}

function orderPayload(random: ReturnType<typeof seeded>, id: string): Facts {
  const { pick } = random;
  return {
    orderId: id,
    buyerAccountId: "acc_b",
    sellerAccountId: "acc_s",
    shippingOption: pick(["standard", " tracked "]),
    shippingDestinationSnapshot: address(random),
    shippingOriginSnapshot: address(random),
    shippingPlanSnapshot: pick([
      undefined,
      null,
      {},
      { packages: [] },
      { packages: [{ weightOunces: 3.5, lines: ["oln_0"] }], policyVersion: "2026-07" },
    ]),
    lines: Array.from({ length: pick([1, 1, 2, 3]) }, (_, index) => line(random, index)),
  };
}

const shipmentPayload = (shipment: string, order: unknown): Facts => ({
  shipmentId: shipment,
  orderId: order,
  buyerAccountId: "acc_b",
  sellerAccountId: "acc_s",
  shippingOption: "standard",
  shippingDestinationSnapshot: plainAddress,
  shippingOriginSnapshot: plainAddress,
  shippingPlanSnapshot: null,
  lines: [
    {
      lineId: "spl_1",
      orderLineId: "oln_1",
      catalogItemId: "cat_1",
      productId: "prd_1",
      itemTitle: "Card",
      itemSubtitle: null,
      productSummary: "NM",
      quantity: 2,
      packingConfirmedQuantity: 0,
      packingConfirmedAt: null,
    },
  ],
  createdAt: at(1),
});

type Receipt = "reserved" | "rejected" | "committed" | "aborted" | "group-dissolved";
/** An order group's receipt on the shipment it asked for. */
function receipt(kind: Receipt, shipment: string, order: string): [string, Facts] {
  const asked = {
    contractVersion: "order-group-admission/v1",
    sourceGeneration: 0,
    requestId: "request",
    draftKey: "draft",
    anchorShipmentId: shipment,
    anchorOrderId: order,
    proposedMemberOrderId: ulid("ord", 9999),
    groupId: ulid("ogr", 1),
    quoteFingerprint: "fingerprint",
    shipmentVersion: 1,
  };
  const type = kind === "aborted" || kind === "group-dissolved" ? "released" : kind;
  const own = {
    reserved: { reservedAt: at(2) },
    rejected: { reason: "already-grouped", rejectedAt: at(2) },
    committed: { anchorOrderVersion: 1, committedAt: at(2) },
    released: { reason: kind, releasedAt: at(2) },
  }[type];
  return ["fulfillment.shipment-group.admission-" + type, { ...asked, ...own }];
}

/** What a shipment's stream can hold beside its creation and an order group's receipts. */
function step({ pick }: ReturnType<typeof seeded>, shipment: string, order: string): [string, Facts] {
  const label = pick(["lbl_1", "lbl_2"]);
  const refundStatus = pick([undefined, null, "submitted", "refunded", "rejected"]);
  const [type, data] = pick<[string, Facts]>([
    ["packing-started", { startedAt: at(2) }],
    ["packing-line-confirmed", { lineId: "spl_1", confirmedAt: at(2) }],
    ["packing-line-unconfirmed", { lineId: "spl_1" }],
    ["packing-line-quantity-set", { lineId: "spl_1", confirmedQuantity: 1, confirmedAt: null }],
    ["package-prepared", { packageCount: 1, preparedAt: at(2) }],
    ["label-attached", { postageProviderLabelId: label, attachedAt: at(3) }],
    ["label-purchase-failed", { errorCode: "rate", errorMessage: "No rate" }],
    ["label-voided", { postageProviderLabelId: label, refundStatus, voidedAt: at(3) }],
    ["label-refund-status-recorded", { postageProviderLabelId: pick([label, undefined]), refundStatus }],
    ["dispatched", { dispatchedAt: at(4) }],
    ["delivered", { deliveredAt: at(5) }],
    ["returned", { returnedAt: at(6), reason: null }],
    ["exception-raised", { exceptionType: "lost", notes: null, raisedAt: at(5) }],
    ["cancelled", { cancelledAt: at(3) }],
    [
      "cancellation-conflict-recorded",
      { orderId: order, reason: null, origin: pick(["order-cancelled", "payment-fraud-warning"]) },
    ],
  ]);
  return ["fulfillment.shipment." + type, { shipmentId: shipment, ...data }];
}

/** One member of a payload, at any depth, removed or replaced by another kind of value, and what became of it. */
function malformed(random: ReturnType<typeof seeded>, payload: Facts): { payload: Facts; key: string; junk: unknown } {
  const copy = structuredClone(payload);
  const places: [Record<string, unknown>, string][] = [];
  const walk = (value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    for (const key of Object.keys(value)) {
      places.push([value as Record<string, unknown>, key]);
      walk((value as Record<string, unknown>)[key]);
    }
  };
  walk(copy);
  const [parent, key] = random.pick(places);
  const junk = random.pick([
    undefined,
    null,
    0,
    5,
    2.5,
    "",
    " ",
    "x",
    "\u00e9",
    at(7),
    "infinity",
    true,
    false,
    [],
    ["a"],
    {},
    { a: 1 },
  ]);
  if (junk === undefined && !Array.isArray(parent)) delete parent[key];
  else parent[key] = junk ?? null;
  return { payload: copy, key, junk };
}

const RECEIPTS: string[] = [
  "empty=applied 0 0; applied 0 0",
  "a=applied 15 14; applied 15 0",
  "b=applied 32 7; applied 32 9",
  "g-reserved=page refused; applied 33 0",
  "g-released=applied 33 1; applied 33 0",
  "g-committed=applied 35 1; applied 35 1",
  "g-several=page refused; applied 36 0",
  "g-several-released=applied 36 1; applied 36 0",
  "h-incumbent=3,2",
  "h-native=applied 46 3; applied 46 2",
  "w=applied 50 3; applied 50 1",
  "r-steps=reset,completed; reset,completed",
  "r-incumbent=completed; completed",
  'r-generation=[{"state":"active","rebuilding":false,"projection_revision":1},{"state":"active","rebuilding":false,"projection_revision":1}]',
  "r-current=current; current",
  "r-rebuild=reset,completed; reset,completed",
  "r-rebuild-incumbent=completed; completed",
  "r-after=applied 50 0; applied 50 0",
  "s=applied 65 15; applied 65 0",
  "s-cancelled=applied 66 1; applied 66 0",
  "s-steps=reset,completed; reset,completed",
  "s-incumbent=completed; completed",
  "s-after=applied 70 0; applied 70 0",
  "m-raced=applied 71 1",
  "m-again=applied 71 0; applied 71 0",
  "k-refused=page refused; page refused",
  "k-again=applied 76 3; applied 76 2",
  "t-placed=applied 77 1; applied 77 0",
  "t-bind=page refused; page refused",
  "t-bound=applied 79 1; applied 79 1",
  "t-time=page refused; page refused",
  "t-timed=applied 81 1; applied 81 1",
  "t-list=source refused; source refused",
  "t-mended=applied 83 1; applied 83 1",
  "q=applied 106 17; applied 106 6",
  'q-blocked-orders=[["ordering.order-ord_01ARYZ6S410000000000000046",0],["ordering.order-ord_01ARYZ6S410000000000000047",0],["ordering.order-ord_01ARYZ6S410000000000000071",0],["ordering.order-ord_01ARYZ6S410000000000000072",0],["ordering.order-ord_01ARYZ6S410000000000000073",0],["ordering.order-ord_01ARYZ6S410000000000000074",0],["ordering.order-ord_q1",1],["ordering.order-ord_q10",0],["ordering.order-ord_q2",0],["ordering.order-ord_q3",0],["ordering.order-ord_q4",0],["ordering.order-ord_q5",0]]',
  'q-blocked-fraud=[["payments.payment-pay_q1",1],["payments.payment-pay_q2",0],["payments.payment-pay_q3",0],["payments.payment-pay_q4",0],["payments.payment-pay_q5",0]]',
  "q-retry-4=still blocked, still-blocked",
  "q-retry-payment-4=still blocked, still-blocked",
  "q-retry-payment-5=still blocked, still-blocked",
  "q-retry-6=resolved, resolved",
  "q-retry-1=resolved, resolved",
  "q-retry-payment-1=resolved, resolved",
  "q-retry-none=already resolved; already resolved",
  "u=applied 840 0; applied 840 0",
  'u-appended={"created":71,"cancelled":91,"cancellation-conflict-recorded":42}',
  "u-blocked=[21,4]",
  "u-later=applied 940 0; applied 940 0",
  'u-later-appended={"cancelled":21,"cancellation-conflict-recorded":10}',
  'v-stopped={"orders":25,"fraud":3}',
  'v-reasons=[["nested",28]]',
  "v=applied 1660 0; applied 1660 0",
  "v-blocked=[70,15]",
  "e-steps=reset,recovery stalled; reset,recovery stalled",
  "e-incumbent=Projection group 'fulfillment.fulfillment-order-source-projection' cannot complete rebuild with blocked streams.; Projection group 'fulfillment.fulfillment-payment-fraud-source-projection' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
  'e-appended={"cancelled":2,"created":1}',
];

const config = configuration();
it.skipIf(!config)(
  "creates and cancels shipments from order and payment fraud facts natively with the incumbent's rows, appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing fulfillment source fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const targets = [native, inc];

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: unknown[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        // An untraced append's correlation is its first event's id.
        const minted = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/u.test(String(rest.correlationId));
        wakes.push({ ...rest, correlationId: minted ? "event" : rest.correlationId, emitted: typeof emittedAt });
      });
      await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", [channel, JSON.stringify({ drain: id })]);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            seen,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("wake drain timed out")), 30_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return wakes.splice(0);
      };

      const facts = createPostgresEventStore({ pool: source });
      const shipments = targets.map((pool) => createPostgresEventStore({ pool }));
      const context = (extra: object = {}) =>
        ({
          tenantId: "tnt_fulfillment_sources_fixture",
          audit: { performedByUserId: "usr_buyer", forAccountId: "acc_b" },
          ...extra,
        }) as EventStoreContext;
      // A member given as undefined is one the fact does not have.
      const json = (payload: unknown) => JSON.parse(JSON.stringify(payload)) as JsonObject;
      const append = async (streamId: string, eventType: string, payload: Facts, extra?: object) => {
        await facts.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context(extra),
          events: [{ eventType, payload: json(payload) }],
        });
      };
      const orderStream = (order: string) => "ordering.order-" + order;
      const paymentStream = (id: string) => "payments.payment-pay_" + id;
      const shipmentStream = (shipment: string) => "fulfillment.shipment-" + shipment;
      const told = (order: string, type: string, data: Facts = {}, extra?: object) =>
        append(orderStream(order), "ordering.order." + type, { orderId: order, ...data }, extra);
      const fixed = seeded(7);
      const placed = (order: string, changes: Facts = {}) =>
        told(order, "created", { ...orderPayload(fixed, order), ...changes });
      const ready = (order: string, data: Facts = {}, extra?: object) =>
        told(order, "ready-for-fulfillment-recorded", { readyForFulfillmentAt: at(3), ...data }, extra);
      const cancelled = (order: string, data: Facts = {}, extra?: object) =>
        told(order, "cancelled", { cancelledAt: at(4), reason: "Buyer asked", ...data }, extra);
      const warned = (id: string, orderIds: unknown, data: Facts = {}, extra?: object) =>
        append(
          paymentStream(id),
          "payments.payment-fraud-warning-received",
          { paymentId: "pay_" + id, orderIds, receivedAt: at(5), ...data },
          extra,
        );
      const reviewed = (id: string, type: "opened" | "closed", review: string, data: Facts = {}) =>
        append(paymentStream(id), "payments.payment-fraud-review-" + type, {
          paymentId: "pay_" + id,
          providerReviewId: review,
          ...(type === "opened"
            ? { orderIds: [ulid("ord", 1)], buyerAccountId: "acc_b", openedAt: at(5) }
            : { outcome: "approved", closedAt: at(6) }),
          ...data,
        });
      // Events on a shipment's stream of both targets.
      const stored = async (shipment: string, history: [string, Facts][], extra?: object) => {
        for (const store of shipments)
          await store.appendToStream({
            streamId: shipmentStream(shipment),
            expectedVersion: "any",
            context: context(extra),
            events: history.map(([eventType, payload]) => ({ eventType, payload: json(payload) })),
          });
      };
      const packing: [string, Facts] = ["fulfillment.shipment.packing-started", { startedAt: at(2) }];
      // A shipment made before this run, of its own order or of another's. It has no
      // page, which neither side asks for. Both ids are canonical.
      const shipped = async (n: number, history: [string, Facts][] = [], extra?: object, order = ulid("ord", n)) => {
        const shipment = ulid("shp", n);
        await stored(shipment, [["fulfillment.shipment.created", shipmentPayload(shipment, order)], ...history], extra);
        return { shipment, order };
      };

      const owner = "fulfillment-sources-incumbent";
      const incumbentPass = async (group: GroupName, db = inc, c = otherControl) =>
        (
          await leased(c, group, owner, (ctx) =>
            incumbent(db, source, group).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      // Each side runs the orders and then the payments, so both append in one order.
      const ts = async (db = inc, c = otherControl) => {
        const processed: number[] = [];
        for (const group of groupNames) processed.push(await incumbentPass(group, db, c));
        return processed;
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        for (const group of groupNames)
          await leased(c, group, "fulfillment-sources-setup", (ctx) =>
            rebuildProjectionGroup(incumbent(db, source, group).group, ctx),
          );
      async function parity() {
        const appended = await events(native);
        const expected = await events(inc);
        // The first event apart, which a diff of hundreds would not show.
        const apart = appended.findIndex((event, i) => JSON.stringify(event) !== JSON.stringify(expected[i]));
        expect(appended[apart]).toEqual(expected[apart]);
        expect(appended).toEqual(expected);
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await owned(native)).toEqual(await owned(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        for (const group of groupNames) {
          expect(await quarantineDetail(native, group)).toEqual(await quarantineDetail(inc, group));
          expect((await checkpoint(native, group))?.pos).toEqual((await checkpoint(inc, group))?.pos);
        }
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // What an order's shipments went through, each event by its last name.
      const became = async (order: string) =>
        (await events(native))
          .filter((event) => (JSON.parse(event.payload) as Facts).orderId === order)
          .map((event) => event.event_type.slice(event.event_type.lastIndexOf(".") + 1));
      const receipts: string[] = [];
      const note = (label: string, seen: string) => {
        receipts.push(label + "=" + seen);
        return seen;
      };
      // The events still quarantined: a retry keeps the ones it settled.
      const quarantined = async () =>
        (await Promise.all(groupNames.map((group) => quarantineDetail(native, group)))).flatMap(({ poison }) =>
          poison.filter((row) => row.state !== "resolved"),
        );
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      const trace = {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        parentSpanId: "b7ad6b7169203331",
        traceState: "vendor=1",
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        // One native pass of each projection, in the incumbent's order.
        const pass = async (input: Omit<ProbeInput, "group"> = {}) => {
          const seen: string[] = [];
          for (const group of groupNames) seen.push(await probe({ group, ...input }));
          return seen.join("; ");
        };
        // Recovery steps of each projection until one settles or refuses.
        const recoverUntilSettled = async (first: "recover" | "rebuild") => {
          const seen: string[] = [];
          for (const group of groupNames) {
            const steps = [await probe({ group, step: first })];
            for (let i = 0; i < 80 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
              steps.push(await probe({ group, step: "recover" }));
            seen.push(steps.join(","));
          }
          return seen.join("; ");
        };
        const syncIncumbent = async (rebuild = false) => {
          const seen: string[] = [];
          for (const group of groupNames) {
            let settled = "completed";
            await leased(otherControl, group, owner, async (ctx) => {
              const { group: held } = incumbent(inc, source, group);
              await (rebuild ? rebuildProjectionGroup(held, ctx) : syncProjectionGroup(held, ctx));
            }).catch((error: unknown) => {
              settled = error instanceof Error ? error.message : "rejected";
            });
            seen.push(settled);
          }
          return seen.join("; ");
        };

        note("empty", await pass());
        // Orders through every step: one ready twice, one ready that was never
        // created, one created again with other lines, one cancelled in the page
        // of facts that made its shipment, and a step this projection leaves out.
        await placed("ord_a1");
        await told("ord_a1", "pending-payment-recorded", { pendingPaymentAt: at(2) });
        await ready("ord_a1", {}, { trace });
        await placed("ord_a2");
        await ready("ord_a2");
        await ready("ord_a2", { readyForFulfillmentAt: ` ${at(3, "10:00:00+02:00")} ` });
        await ready("ord_a3");
        await placed("ord_a4", { lines: [line(fixed, 0), line(fixed, 1), line(fixed, 2)] });
        await placed("ord_a4", {
          lines: [line(fixed, 1)],
          shippingPlanSnapshot: { packages: [{ weightOunces: 2.5 }] },
        });
        await ready("ord_a4");
        await placed("ord_a4", { shippingOption: "tracked" });
        await placed("ord_a5");
        await ready("ord_a5");
        await cancelled("ord_a5");
        await told("ord_a5", "refunded", { refundedAt: at(6) });
        await drainWakes();
        note("a", await pass());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await became("ord_a1")).toEqual(["created"]);
        expect(await became("ord_a2")).toEqual(["created"]);
        expect(await became("ord_a3")).toEqual([]);
        expect(await became("ord_a4")).toEqual(["created"]);
        expect(await became("ord_a5")).toEqual(["created", "cancelled"]);
        // Every line of every shipment has an id of its own.
        const { rows: lineIds } = await native.query<{ total: number; distinct: number }>(
          `SELECT count(*)::int AS total,count(DISTINCT line->>'lineId')::int AS distinct
            FROM event_store_events,jsonb_array_elements(payload->'lines') AS line`,
        );
        expect(lineIds[0]!.distinct).toBe(lineIds[0]!.total);
        expect(await quarantined()).toEqual([]);
        console.info("a: orders and the shipments they become");

        // An untouched shipment is cancelled, and one in progress keeps a conflict
        // for each cause. Each shipment of an order that has several gets its own.
        await cancelled("ord_a1", { reason: undefined });
        await cancelled("ord_a1");
        await cancelled("ord_a2");
        await ready("ord_a4");
        const b1 = await shipped(1, [packing]);
        const b2 = await shipped(2, [packing, ["fulfillment.shipment.package-prepared", { packageCount: 1 }]]);
        const b3 = await shipped(3);
        const b4 = await shipped(4, [["fulfillment.shipment.cancelled", { cancelledAt: at(2) }]]);
        const several = async (n: number) => {
          const first = await shipped(n);
          await shipped(n + 1, [packing], undefined, first.order);
          await shipped(n + 2, [["fulfillment.shipment.cancelled", { cancelledAt: at(2) }]], undefined, first.order);
          return first;
        };
        const [b5, b8] = [await several(5), await several(8)];
        // A page of an order without a shipment, which nobody reads.
        for (const db of targets)
          await db.query(
            `INSERT INTO fulfillment_shipment_pages (shipment_id,order_id,buyer_account_id,seller_account_id,shipping_option,display_reference,status,package_status,created_at,updated_at)
              VALUES ($1,'ord_none','acc_b','acc_s','standard',$1,'awaiting-package','awaiting-package',$2,$2)`,
            [b4.shipment, at(1)],
          );
        await cancelled(b1.order);
        await cancelled(b1.order, { reason: "Again" });
        await cancelled(b5.order);
        await warned("b", [b1.order, b2.order, b3.order, b4.order, "ord_none", b8.order], {}, { trace });
        await warned("b", [b1.order, b3.order]);
        await warned("b", null);
        await warned("b", "ab");
        await reviewed("b", "opened", "prv_1", { orderIds: [b1.order, "ord_\u00e9"] });
        await reviewed("b", "closed", "prv_1");
        await reviewed("b", "opened", "prv_2", { orderIds: undefined });
        await reviewed("b", "closed", "prv_3");
        // A later version wrote prv_1's hold, so an earlier one leaves it.
        await reviewed("c", "opened", "prv_1", { openedAt: at(9) });
        await append(paymentStream("b"), "payments.payment-captured", { paymentId: "pay_b" });
        note("b", await pass());
        await ts();
        await parity();
        const conflict = "cancellation-conflict-recorded";
        expect(await became("ord_a1")).toEqual(["created", "cancelled"]);
        expect(await became("ord_a2")).toEqual(["created", "cancelled"]);
        expect(await became("ord_a4")).toEqual(["created"]);
        expect(await became(b1.order)).toEqual(["created", conflict, conflict]);
        expect(await became(b2.order)).toEqual(["created", conflict]);
        expect(await became(b3.order)).toEqual(["created", "cancelled"]);
        expect(await became(b4.order)).toEqual(["created"]);
        for (const { order } of [b5, b8])
          expect(await became(order)).toEqual(["created", "created", "created", "cancelled", conflict]);
        expect(await quarantined()).toEqual([]);
        console.info("b: cancellations, conflicts and fraud reviews");

        // An order group's reservation makes the order's cancellation wait on
        // both sides and quarantines nothing. A fraud warning does not wait.
        const reserved = async (n: number) => shipped(n, [receipt("reserved", ulid("shp", n), ulid("ord", n))]);
        const g1 = await reserved(11);
        await cancelled(g1.order);
        note("g-reserved", await pass());
        await expect(incumbentPass("orders")).rejects.toThrow();
        expect(await quarantined()).toEqual([]);
        await stored(g1.shipment, [receipt("aborted", g1.shipment, g1.order)]);
        note("g-released", await pass());
        await ts();
        await parity();
        const g2 = await reserved(12);
        await stored(g2.shipment, [receipt("committed", g2.shipment, g2.order)]);
        await cancelled(g2.order);
        const g3 = await reserved(13);
        await warned("g", [g3.order]);
        note("g-committed", await pass());
        await ts();
        await parity();
        expect(await became(g1.order)).toEqual(["created", "cancelled"]);
        expect(await became(g2.order)).toEqual(["created", conflict]);
        expect(await became(g3.order)).toEqual(["created", conflict]);
        // One reserved shipment of several makes the cancellation wait for all of them.
        const g4 = await shipped(14);
        const g5 = await shipped(15, [receipt("reserved", ulid("shp", 15), g4.order)], undefined, g4.order);
        await cancelled(g4.order);
        const waiting = await events(native);
        note("g-several", await pass());
        await expect(incumbentPass("orders")).rejects.toThrow();
        for (const db of targets) expect(await events(db)).toEqual(waiting);
        await stored(g5.shipment, [receipt("aborted", g5.shipment, g4.order)]);
        note("g-several-released", await pass());
        await ts();
        await parity();
        expect(await became(g4.order)).toEqual(["created", "created", "cancelled", "cancelled"]);
        expect(await quarantined()).toEqual([]);
        console.info("g: shipments an order group holds");

        // Hand both checkpoints to the incumbent on the native target and back.
        // Each cancels, or keeps a conflict on, what the other made.
        await placed("ord_h1");
        await ready("ord_h1");
        const [h1, h2, h3] = [await shipped(21), await shipped(22), await shipped(23, [packing])];
        await cancelled(h1.order);
        await warned("h", [h2.order]);
        await reviewed("h", "opened", "prv_h");
        const before = await Promise.all(groupNames.map((group) => token(control, group)));
        note("h-incumbent", String(await ts(native, control)));
        await ts();
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(before[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner });
        }
        await parity();
        await cancelled("ord_h1");
        await placed("ord_h2");
        await ready("ord_h2");
        await warned("h", [h2.order, h3.order]);
        await reviewed("h", "closed", "prv_h");
        const handedBack = await Promise.all(groupNames.map((group) => token(control, group)));
        note("h-native", await pass());
        for (const [i, group] of groupNames.entries()) {
          expect(BigInt((await token(control, group))!)).toBeGreaterThan(BigInt(handedBack[i]!));
          expect(await checkpoint(native, group)).toMatchObject({ owner: "fulfillment-sources-native" });
        }
        await ts();
        await parity();
        expect(await became("ord_h1")).toEqual(["created", "cancelled"]);
        expect(await became("ord_h2")).toEqual(["created"]);
        expect(await became(h1.order)).toEqual(["created", "cancelled"]);
        expect(await became(h2.order)).toEqual(["created", "cancelled"]);
        expect(await became(h3.order)).toEqual(["created", conflict]);
        expect(await quarantined()).toEqual([]);
        console.info("h: handback to the incumbent and back on one fenced target with increasing tokens");

        // Fulfillment's commits are not among the ones the wake registry has the
        // incumbent announce, and the worker tells the host the same. A host
        // told to announces each append, under the fact's own trace.
        const [w1, w2] = [await shipped(31), await shipped(32, [packing])];
        await placed("ord_w1");
        await ready("ord_w1");
        await cancelled(w1.order, {}, { trace });
        await warned("w", [w1.order, w2.order]);
        await drainWakes();
        note("w", await pass({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(await drainWakes()).toEqual([]);
        const wake = (correlationId: string, type: string) => ({
          correlationId,
          emitted: "string",
          payload: { sourceContextName: "fulfillment", eventTypes: ["fulfillment.shipment." + type] },
        });
        expect(nativeWakes).toMatchObject([
          wake("event", "created"),
          wake(trace.traceId, "cancelled"),
          wake("event", conflict),
        ]);
        await parity();
        console.info("w: commit wakes");

        // Lost recovery markers replay every fact. The rows an operator lost are
        // back, and the same cancellations and warnings append nothing again.
        const dropMarkers = async () => {
          for (const db of targets)
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=ANY($1::text[])", [
              groupNames.map((group) => projections[group].key),
            ]);
        };
        const generations = async () => {
          for (const group of groupNames) expect(await generation(native, group)).toEqual(await generation(inc, group));
          return JSON.stringify(await Promise.all(groupNames.map((group) => generation(native, group))));
        };
        const kept = { events: await events(native), rows: await owned(native) };
        await dropMarkers();
        for (const db of targets) {
          await db.query("DELETE FROM fulfillment_order_sources WHERE order_id='ord_a4'");
          await db.query("DELETE FROM fulfillment_payment_fraud_review_holds WHERE provider_review_id='prv_1'");
        }
        note("r-steps", await recoverUntilSettled("recover"));
        note("r-incumbent", await syncIncumbent());
        await parity();
        expect(await events(native)).toEqual(kept.events);
        expect(await owned(native)).toEqual(kept.rows);
        note("r-generation", await generations());
        note("r-current", await pass({ step: "recover" }));
        note("r-rebuild", await recoverUntilSettled("rebuild"));
        note("r-rebuild-incumbent", await syncIncumbent(true));
        await parity();
        expect(await events(native)).toEqual(kept.events);
        expect(await owned(native)).toEqual(kept.rows);
        note("r-after", await pass());
        console.info("r: a replay and an operator's rebuild");

        // An order has one shipment: one ready twice in one page of facts, one whose
        // shipment has another id, and one whose shipment was cancelled. A creation
        // that names no shipment is none.
        const again = async (order: string) => {
          await placed(order);
          await ready(order);
          await ready(order, { readyForFulfillmentAt: at(5) });
        };
        await again("ord_s1");
        await again("ord_s2");
        const older = async (n: number, shipmentId: string | null) => {
          const order = ulid("ord", n);
          await stored(ulid("shp", n), [
            ["fulfillment.shipment.created", { ...shipmentPayload("", order), shipmentId }],
          ]);
          await again(order);
          return order;
        };
        const s3 = await older(45, ulid("shp", 45));
        const unnamed = [await older(46, null), await older(47, "")];
        note("s", await pass());
        await ts();
        await parity();
        for (const order of ["ord_s1", "ord_s2", s3]) expect(await became(order)).toEqual(["created"]);
        // The unnamed creation stays the first, so the second ready fact creates one too.
        for (const order of unnamed) expect(await became(order)).toEqual(["created", "created", "created"]);
        await cancelled("ord_s2");
        note("s-cancelled", await pass());
        await ts();
        await parity();
        expect(await became("ord_s2")).toEqual(["created", "cancelled"]);
        // What PostgreSQL does to a database it recovers after a crash: a deployed
        // one keeps the projections it can replay, and their markers, unlogged.
        for (const db of targets)
          await db.query(
            `TRUNCATE fulfillment_shipment_pages,fulfillment_shipment_line_pages,fulfillment_shipment_exception_pages,
              fulfillment_shipment_conflict_pages,fulfillment_label_address_override_audit_pages,fulfillment_order_sources,fulfillment_order_source_lines,
              fulfillment_payment_fraud_review_holds,event_projection_recovery_markers`,
          );
        const survived = await events(native);
        await ready("ord_s2", { readyForFulfillmentAt: at(6) });
        await ready(s3, { readyForFulfillmentAt: at(6) });
        await cancelled(s3);
        await warned("s", ["ord_s1"]);
        note("s-steps", await recoverUntilSettled("recover"));
        note("s-incumbent", await syncIncumbent());
        await parity();
        // Nothing is made or cancelled twice, and the two new facts find their shipments.
        expect((await events(native)).slice(0, survived.length)).toEqual(survived);
        expect((await events(native)).length).toBe(survived.length + 2);
        for (const order of ["ord_s1", s3]) expect(await became(order)).toEqual(["created", "cancelled"]);
        note("s-after", await pass());
        expect(await quarantined()).toEqual([]);
        console.info("s: one shipment for an order, also after its pages are gone");

        // The seller starts packing between the command's read and its append.
        // The page rolls back and quarantines nothing, and the same pass decides
        // again over the moved stream: a conflict in place of a cancellation.
        const m1 = await shipped(41);
        await cancelled(m1.order);
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_fulfillment_sources_fixture','fulfillment','fulfillment.shipment','fulfillment.shipment.packing-started','{}',h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [shipmentStream(m1.shipment)],
          );
        const rival = await native.connect();
        let raced: Promise<string>;
        try {
          await rival.query("BEGIN");
          await move(rival);
          raced = probe({ group: "orders" });
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
              [roles[1]],
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the shipment's stream");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await rival.query("COMMIT");
        } catch (error) {
          await rival.query("ROLLBACK");
          throw error;
        } finally {
          rival.release();
        }
        note("m-raced", await raced);
        note("m-again", await pass());
        expect(await quarantined()).toEqual([]);
        await move(inc);
        await ts();
        await parity();
        expect(await became(m1.order)).toEqual(["created", conflict]);
        console.info("m: a shipment that moved under its cancellation is decided again");

        // The ledger write after the appends fails: each group's rows, shipment
        // facts, stream heads and checkpoint roll back with it.
        const [k1, k2, k3] = [await shipped(51), await shipped(52), await shipped(53, [packing])];
        await placed("ord_k1");
        await ready("ord_k1");
        await cancelled(k1.order);
        await warned("k", [k2.order, k3.order]);
        await reviewed("k", "opened", "prv_k");
        const state = async () => ({
          events: await events(native),
          heads: await heads(native),
          rows: await owned(native),
          at: await Promise.all(groupNames.map(async (group) => (await checkpoint(native, group))?.pos)),
        });
        const unapplied = await state();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("k-refused", await pass());
        expect(await state()).toEqual(unapplied);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        note("k-again", await pass());
        await ts();
        await parity();
        expect(await became("ord_k1")).toEqual(["created"]);
        console.info("k: appends commit only with their ledger row");

        // A value this port does not evaluate stops the native groups at its fact
        // and quarantines nothing. Once the fact holds one it does, both go on.
        const correct = (streamId: string, data: Facts, version?: number) =>
          source.query(
            `UPDATE event_store_events SET payload=payload||$2::jsonb WHERE stream_id=$1
              AND stream_version=COALESCE($3::int,(SELECT max(stream_version) FROM event_store_events WHERE stream_id=$1))`,
            [streamId, JSON.stringify(data), version ?? null],
          );
        const stalls = async (label: string) => {
          const unread = await state();
          note(label, await pass());
          expect(await state()).toEqual(unread);
          expect(await quarantined()).toEqual([]);
        };
        const t1 = await shipped(61);
        await placed("ord_t1");
        note("t-placed", await pass());
        await append(orderStream("ord_t1"), "ordering.order.pending-payment-recorded", {
          orderId: ["ord_t1"],
          pendingPaymentAt: at(2),
        });
        await reviewed("t", "opened", "prv_t", { paymentId: {} });
        await stalls("t-bind");
        await correct(orderStream("ord_t1"), { orderId: "ord_t1" });
        await correct(paymentStream("t"), { paymentId: "pay_t" });
        note("t-bound", await pass());
        await ready("ord_t1", { readyForFulfillmentAt: "4 July 2026" });
        await warned("t", [t1.order], { receivedAt: "4 July 2026" });
        await stalls("t-time");
        await correct(orderStream("ord_t1"), { readyForFulfillmentAt: at(4) });
        await correct(paymentStream("t"), { receivedAt: at(4) });
        note("t-timed", await pass());
        await ts();
        await parity();
        expect(await became("ord_t1")).toEqual(["created"]);
        expect(await became(t1.order)).toEqual(["created", "cancelled"]);
        // A fact that is no object stops both sides.
        await told("ord_t1", "pending-payment-recorded", { pendingPaymentAt: at(5) });
        await reviewed("t", "closed", "prv_t");
        const last = [orderStream("ord_t1"), paymentStream("t")];
        const latest =
          "stream_id=$1 AND stream_version=(SELECT max(stream_version) FROM event_store_events WHERE stream_id=$1)";
        const whole = await Promise.all(
          last.map(async (streamId) => {
            const { rows } = await source.query<{ payload: unknown }>(
              "SELECT payload FROM event_store_events WHERE " + latest,
              [streamId],
            );
            return rows[0]!.payload;
          }),
        );
        const rewrite = async (payloads: unknown[]) => {
          for (const [i, streamId] of last.entries())
            await source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE " + latest, [
              streamId,
              JSON.stringify(payloads[i]),
            ]);
        };
        await rewrite([[], "text"]);
        await stalls("t-list");
        for (const group of groupNames) await expect(incumbentPass(group)).rejects.toThrow();
        await rewrite(whole);
        note("t-mended", await pass());
        await ts();
        await parity();
        console.info("t: an unread value stops the group, and a fact that is no object stops both");

        // What the tables and commands refuse, each on its own stream. Orders: no
        // buyer, which defers its next fact; no time; an address without a
        // street; no line; no list of lines; a creation that names a shipment
        // without a stream, one of another order, or none; a shipment of another
        // tenant, or with an unknown fact; and a time without end, which its row
        // accepts and the shipment does not.
        await placed("ord_q1", { buyerAccountId: null });
        await ready("ord_q1");
        await placed("ord_q2");
        await ready("ord_q2", { readyForFulfillmentAt: "soon" });
        await placed("ord_q3", { shippingDestinationSnapshot: { ...plainAddress, line1: " " } });
        await ready("ord_q3");
        await placed("ord_q4", { lines: [] });
        await ready("ord_q4");
        await placed("ord_q5", { lines: null });
        const naming = async (n: number, named: number) => {
          const [shipment, order] = [ulid("shp", named), ulid("ord", n)];
          await stored(ulid("shp", n), [["fulfillment.shipment.created", shipmentPayload(shipment, order)]]);
          return { shipment, order };
        };
        const q6 = await naming(71, 75);
        const q7 = await naming(72, 76);
        await shipped(76, [], undefined, "ord_other");
        for (const order of unnamed) await cancelled(order);
        const elsewhere = { tenantId: "tnt_other" };
        const q8 = await shipped(73, [], elsewhere);
        const q9 = await shipped(74, [["fulfillment.shipment.archived", {}]]);
        for (const { order } of [q6, q7, q8, q9]) await cancelled(order);
        await placed("ord_q10");
        await ready("ord_q10", { readyForFulfillmentAt: "infinity" });
        // Payments: a review of no buyer, which defers its end; orders that are
        // no list; a warning at no time; one whose second order throws, which
        // takes back the first one's cancellation; and an order named by a number.
        await reviewed("q1", "opened", "prv_q1", { buyerAccountId: undefined });
        await reviewed("q1", "closed", "prv_q1");
        await warned("q2", 5);
        const [p3, p4] = [await shipped(81), await shipped(82)];
        await warned("q3", [p3.order], { receivedAt: null });
        await warned("q4", [p4.order, q8.order]);
        await shipped(83, [], undefined, "7");
        await warned("q5", [7]);
        const decided = (await events(native)).length;
        note("q", await pass());
        await ts();
        await parity();
        expect((await events(native)).length).toBe(decided);
        for (const group of groupNames)
          note(
            "q-blocked-" + group,
            JSON.stringify(
              (await quarantineDetail(native, group)).blocked.map((b) => [b.stream_id, b.deferred_event_count]),
            ),
          );
        const retry = async (label: string, group: GroupName, streamId: string) => {
          const natives = await probe({ group, retry: streamId });
          const incumbents = await leased(otherControl, group, owner, (ctx) =>
            incumbent(inc, source, group).runner.retryBlockedStream(streamId, ctx),
          );
          note("q-retry-" + label, natives + ", " + String(incumbents.state));
          await parity();
        };
        await retry("4", "orders", orderStream("ord_q4"));
        await retry("payment-4", "fraud", paymentStream("q4"));
        await retry("payment-5", "fraud", paymentStream("q5"));
        // The shipment's stream is there, whose creation lists it a second time, and
        // the two facts name a buyer.
        await stored(q6.shipment, [["fulfillment.shipment.created", shipmentPayload(q6.shipment, q6.order)]]);
        await correct(orderStream("ord_q1"), { buyerAccountId: "acc_b" }, 1);
        await correct(paymentStream("q1"), { buyerAccountId: "acc_b" }, 1);
        await retry("6", "orders", orderStream(q6.order));
        await retry("1", "orders", orderStream("ord_q1"));
        await retry("payment-1", "fraud", paymentStream("q1"));
        note("q-retry-none", await pass({ retry: orderStream("none_blocked") }));
        expect(await became(q6.order)).toEqual(["created", "created", "cancelled"]);
        expect(await became("ord_q1")).toEqual(["created"]);
        console.info("q: throws quarantine the same streams; a retry decides");

        // Generated histories: orders that become shipments, shipments at every
        // step their streams can hold, and the payments that name them. What this
        // port applies or quarantines, the incumbent does too.
        const random = seeded(20261223);
        const { next, pick } = random;
        const chance = (p: number) => next() < p;
        const past = (shipment: string, order: string) => {
          const steps = Array.from({ length: pick([0, 0, 1, 2, 4]) }, () => step(random, shipment, order));
          // A reservation always ends here: one that does not makes both wait.
          const asks = pick<Receipt[]>([
            [],
            [],
            ["rejected"],
            ["committed"],
            ["reserved", "aborted"],
            ["reserved", "committed"],
            ["reserved", "committed", "group-dissolved"],
          ]);
          let from = chance(0.7) ? 0 : Math.floor(next() * (steps.length + 1));
          for (const kind of asks) {
            steps.splice(from, 0, receipt(kind, shipment, order));
            from += 1 + Math.floor(next() * (steps.length - from));
          }
          return steps;
        };
        const times = (n: number) => pick([at(n), at(n), ` ${at(n)} `, at(n, "10:00:00+02:00"), at(n, "08:00:00Z")]);
        const generated = async (n: number, broken: boolean) => {
          const [order, shipment, id] = [ulid("ord", n), ulid("shp", n), "g" + n];
          const facts: [string, string, Facts][] = [];
          const of = (type: string, data: Facts) =>
            facts.push([orderStream(order), "ordering.order." + type, { orderId: order, ...data }]);
          const paid = (type: string, data: Facts) =>
            facts.push([paymentStream(id), "payments.payment-fraud-" + type, { paymentId: "pay_" + id, ...data }]);
          const own = chance(0.5);
          if (!own) await shipped(n, past(shipment, order));
          if (!own && chance(0.25)) {
            const second = ulid("shp", n + 5000);
            await shipped(n + 5000, past(second, order), undefined, order);
          }
          if (chance(own ? 0.95 : 0.3)) of("created", orderPayload(random, order));
          if (chance(0.1)) of("created", orderPayload(random, order));
          if (chance(own ? 0.7 : 0.2)) of("pending-payment-recorded", { pendingPaymentAt: times(2) });
          if (chance(own ? 0.85 : 0.2)) of("ready-for-fulfillment-recorded", { readyForFulfillmentAt: times(3) });
          if (chance(0.1)) of("created", orderPayload(random, order));
          if (chance(own ? 0.2 : 0.7))
            of("cancelled", { cancelledAt: times(4), reason: pick([undefined, null, "Buyer asked"]) });
          if (chance(0.15)) of("ready-for-fulfillment-recorded", { readyForFulfillmentAt: times(5) });
          if (chance(0.15)) of("cancelled", { cancelledAt: times(6) });
          if (chance(0.4))
            paid("warning-received", {
              orderIds: pick([[order], [ulid("ord", n - 1), order], [order, order], [], undefined]),
              receivedAt: times(5),
            });
          if (chance(0.4) || facts.length === 0)
            paid("review-opened", {
              orderIds: pick([[order], [], null]),
              buyerAccountId: "acc_b",
              providerReviewId: "prv_" + id,
              openedAt: times(5),
            });
          if (chance(0.3))
            paid("review-closed", {
              providerReviewId: "prv_" + pick([id, "g" + (n - 1)]),
              outcome: pick([null, "approved", "refunded_as_fraud"]),
              closedAt: times(6),
            });
          const damaged = broken ? Math.floor(next() * facts.length) : -1;
          let damage = { key: "", junk: undefined as unknown };
          for (const [i, [streamId, type, payload]] of facts.entries()) {
            const bad = i === damaged ? malformed(random, payload) : undefined;
            if (bad) damage = bad;
            await append(streamId, type, bad?.payload ?? payload);
          }
          return { order, id, damage };
        };
        // Every fact there is, one projection after the other on each side.
        const drained = async () => {
          const seen: string[] = [];
          for (const group of groupNames) {
            let at = "";
            for (let i = 0; i < 40 && !/^applied \d+ 0$/u.test(at); i++) {
              at = await probe({ group });
              if (at.startsWith("applied")) continue;
              const { rows } = await source.query(
                "SELECT event_type,payload FROM event_store_events WHERE stream_context_name=$1 AND global_position>$2 ORDER BY global_position LIMIT 1",
                [projections[group].sourceContextName, (await checkpoint(native, group))?.pos],
              );
              throw new Error(at + " at " + JSON.stringify(rows));
            }
            seen.push(at);
            while ((await incumbentPass(group)) > 0);
          }
          await parity();
          return seen.join("; ");
        };
        const appendedSince = async (from: number) => {
          const found: Record<string, number> = {};
          for (const { event_type } of (await events(native)).slice(from)) {
            const type = event_type.slice("fulfillment.shipment.".length);
            found[type] = (found[type] ?? 0) + 1;
          }
          return JSON.stringify(found);
        };
        const blocked = async (first: number) =>
          JSON.stringify(
            await Promise.all(
              groupNames.map(
                async (group) =>
                  (await quarantineDetail(native, group)).blocked.filter(
                    (b) => Number(/(\d+)$/u.exec(String(b.stream_id))?.[1]) >= first,
                  ).length,
              ),
            ),
          );
        const orders: string[] = [];
        for (let i = 0; i < 200; i++) orders.push((await generated(1000 + i, false)).order);
        let from = (await events(native)).length;
        note("u", await drained());
        note("u-appended", await appendedSince(from));
        note("u-blocked", await blocked(1000));
        // More of them are cancelled later.
        from = (await events(native)).length;
        for (const [i, order] of orders.slice(0, 100).entries())
          if (chance(0.3)) await warned("u" + i, [order]);
          else await cancelled(order, { cancelledAt: times(7) });
        note("u-later", await drained());
        note("u-later-appended", await appendedSince(from));

        // The same with one member of one fact damaged. A fact this port stops at
        // is counted and taken away, with what follows it on its stream and the
        // ledger's note of the attempt. Each must be a stall its README names: an
        // array or object for a scalar, or a time toISOString would not write.
        const stopped = { orders: 0, fraud: 0 };
        const reasons: Record<string, number> = {};
        for (let i = 0; i < 200; i++) {
          const { order, id, damage } = await generated(2000 + i, true);
          for (const group of groupNames) {
            const seen = await probe({ group });
            if (seen.startsWith("applied")) continue;
            expect(seen).toBe("page refused");
            stopped[group]++;
            const nested = typeof damage.junk === "object" && damage.junk !== null;
            if (!nested) expect(damage.key).toMatch(/At$/u);
            const reason = nested ? "nested" : damage.key + " " + JSON.stringify(damage.junk);
            reasons[reason] = (reasons[reason] ?? 0) + 1;
            await source.query("DELETE FROM event_store_events WHERE stream_id=$1 AND global_position>$2", [
              group === "orders" ? orderStream(order) : paymentStream(id),
              (await checkpoint(native, group))?.pos,
            ]);
            await native.query(
              "DELETE FROM event_subscription_applications WHERE projection_key=$1 AND status='transient'",
              [projections[group].key],
            );
          }
          await ts();
        }
        note("v-stopped", JSON.stringify(stopped));
        note("v-reasons", JSON.stringify(Object.entries(reasons).sort()));
        note("v", await drained());
        note("v-blocked", await blocked(2000));
        console.info("u, v: generated histories");

        // Lost markers with blocked streams: both replay every history again and
        // complete no rebuild.
        await dropMarkers();
        from = (await events(native)).length;
        const steps = await recoverUntilSettled("recover");
        note("e-steps", steps.replaceAll(/(?:replayed,)+/gu, "replayed,"));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", await generations());
        await parity();
        note("e-appended", await appendedSince(from));
        console.info("e: a replay with blocked streams settles the same on both");
      });
      console.info("receipts " + JSON.stringify(receipts));
      // An applied receipt is the checkpoint and the count of facts processed,
      // orders and then payments.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);
