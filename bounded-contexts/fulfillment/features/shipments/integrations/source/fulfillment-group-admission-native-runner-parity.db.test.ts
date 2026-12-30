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

const name = "fulfillment_group_admission_runner_parity";
const projection = "fulfillment-order-group-admission-subscription";
const key = projection + ":ordering:v1";
const leaseName = "projection-group:fulfillment." + projection;
const eventTypes = [
  "ordering.order-group.admission-requested",
  "ordering.order-group.formed",
  "ordering.order-group.admission-aborted",
  "ordering.order-group.member-removed",
  "ordering.order-group.dissolved",
];
const channel = "platform_event_store_commits";
const roles = [
  "fulfillment_admission_source_reader",
  "fulfillment_admission_target_writer",
  "fulfillment_admission_lease_writer",
] as const;
const schemas = [
  "fulfillment_admission_events",
  "fulfillment_admission_native",
  "fulfillment_admission_control",
  "fulfillment_admission_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.FULFILLMENT_GROUP_ADMISSION_RUNNER_URL,
    marker = process.env.FULFILLMENT_GROUP_ADMISSION_RUNNER_MARKER,
    binary = process.env.FULFILLMENT_GROUP_ADMISSION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.FULFILLMENT_GROUP_ADMISSION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_group_admission_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_group_admission_runner_parity$/u.test(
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
    throw new Error("invalid group admission runner fixture");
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
          [name, "fulfillment-group-admission-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO fulfillment_admission_source_reader",
  );
  // The appends insert events and move stream heads, and change no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO fulfillment_admission_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO fulfillment_admission_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO fulfillment_admission_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO fulfillment_admission_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO fulfillment_admission_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO fulfillment_admission_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO fulfillment_admission_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the projection from Fulfillment's manifest and its shipment
// commands; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = fulfillmentModule.createServices(createProjectionAwarePool(target), {});
  const matches = fulfillmentModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "fulfillment.order-group-admission-subscription",
    handlerKind: "projection",
    sourceContextName: "ordering",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers).sort()).toEqual([...eventTypes].sort());
  const runner = createSubscriptionRunner("fulfillment", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (fulfillmentModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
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
          eventSubscriptions: fulfillmentModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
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

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the group admission lease");
  return result.result;
}
async function token(db: PgQueryable) {
  const { rows } = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName],
  );
  return BigInt(rows[0]!.fencing_token);
}
async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='ordering' AND subscription_version=1`,
    [key, projection],
  );
  return rows[0];
}
const all = async <Row>(db: PgQueryable, sql: string, values?: readonly unknown[]) =>
  (await db.query<Row>(sql, values)).rows;
type Stored = { stream_id: string; event_type: string; payload: string; metadata: string };
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time. A
// rolled back append spends positions, so only their order is compared. A
// decided payload names the appender's clock; every other time here is in July.
const events = (db: PgQueryable) =>
  all<Stored>(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        regexp_replace(payload::text,'"((?:reserved|rejected|committed|released|cancelled)At)": "(?!2026-07-)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z"','"\\1": "clock"','g') AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '15 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
  );
// The row count of every table: a command that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all<{ name: string }>(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables.map(({ name }) => `SELECT '${name}' AS name,count(*)::int AS count FROM "${name}"`).join(" UNION ALL "),
  );
}
const ledger = (db: PgQueryable) =>
  all(
    db,
    "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
  );
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent its error's message.
const quarantine = async (db: PgQueryable) => ({
  blocked: await all<{ stream_id: string; deferred_event_count: number }>(
    db,
    "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
    [key],
  ),
  poison: await all<{ state: string }>(
    db,
    "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
    [key],
  ),
});
const generation = async (db: PgQueryable) =>
  (
    await all(
      db,
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  )[0];

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "fulfillment-group-admission-runner-"));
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
        if (!(await done)) throw new Error("group admission runner exited without receipt");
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

/** One round of asking an anchor shipment into a group. */
type Group = {
  shipment: string;
  order: string;
  member: string;
  id: string;
  request: string;
  quote: string;
  generation: number;
};
/** The fourth shipment's digits tell a time no ULID holds, as a derived one's may, and seeds named the fifth's orders. */
const grouping = (n: number, round = 1): Group => ({
  shipment: n === 4 ? "shp_ZZARYZ6S410000000000000004" : n === 5 ? "shp_seed_5" : ulid("shp", n),
  order: n === 5 ? "ord_seed_5" : ulid("ord", n),
  member: n === 5 ? `ord_seed_member_${round}` : ulid("ord", round * 100_000 + n),
  id: ulid("ogr", round * 100_000 + n),
  request: `request-${n}-${round}`,
  quote: `quote-${n}-${round}`,
  generation: round,
});
const identity = (group: Group): Facts => ({
  contractVersion: "order-group-admission/v1",
  sourceGeneration: group.generation,
  requestId: group.request,
  draftKey: "draft",
  anchorShipmentId: group.shipment,
  anchorOrderId: group.order,
  proposedMemberOrderId: group.member,
  groupId: group.id,
  quoteFingerprint: group.quote,
});
const removal = (group: Group, removed: string): Facts => ({
  contractVersion: "order-group-admission/v1",
  requestId: group.request,
  groupId: group.id,
  anchorOrderId: group.order,
  anchorShipmentId: group.shipment,
  memberOrderIds: [group.order, group.member],
  removedOrderId: removed,
  reason: "buyer-cancelled",
});
type Named = [string, Facts];
type Said = "requested" | "formed" | "aborted" | "removed" | "dissolved";
/** An order group fact without its version. What leaves the group is a member or the anchor. */
function fact(said: Said, group: Group, removed = group.member): Named {
  const memberOrderIds = [group.order, group.member];
  const [type, payload] = {
    requested: ["admission-requested", { ...identity(group), requestedAt: at(2) }],
    formed: ["formed", { ...identity(group), memberOrderIds, formedAt: at(3), stagedMemberOrderVersion: 1 }],
    aborted: ["admission-aborted", { ...identity(group), reason: "cancelled", abortedAt: at(3) }],
    removed: ["member-removed", { ...removal(group, removed), removedAt: at(4) }],
    dissolved: ["dissolved", { ...removal(group, removed), dissolvedAt: at(5) }],
  }[said] as Named;
  return ["ordering.order-group." + type, payload];
}

type Receipt = "reserved" | "rejected" | "committed" | "aborted" | "group-dissolved";
/** A shipment's receipt without its version. A commit names the order's version. */
function receipt(kind: Receipt, group: Group, orderVersion = 2): Named {
  const type = kind === "aborted" || kind === "group-dissolved" ? "released" : kind;
  const own = {
    reserved: { reservedAt: at(2) },
    rejected: { reason: "packing-started", rejectedAt: at(2) },
    committed: { anchorOrderVersion: orderVersion, committedAt: at(2) },
    released: { reason: kind, releasedAt: at(2) },
  }[type];
  return ["fulfillment.shipment-group.admission-" + type, { ...identity(group), ...own }];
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
  "empty=applied 0 0",
  "a=applied 23 21",
  "b=applied 56 10",
  "h-incumbent=3",
  "h-native=applied 62 3",
  "w=applied 66 1",
  "r-steps=reset,completed",
  "r-incumbent=completed",
  'r-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "r-current=current",
  "r-rebuild=reset,completed",
  "r-rebuild-incumbent=completed",
  "r-after=applied 66 0",
  "m-raced=applied 67 1",
  "m-again=applied 67 0",
  "k-refused=page refused",
  "k-again=applied 71 1",
  "t-list=source refused",
  "t-mended=applied 72 1",
  "q=applied 111 38",
  "q-blocked=[[70,1],[71,0],[72,0],[73,0],[74,0],[75,0],[76,0],[77,0],[78,0],[79,0],[80,0],[81,0],[82,0],[83,0],[84,0],[85,0],[86,0],[87,0],[88,0]]",
  "q-retry-lineage=still blocked, still-blocked",
  "q-retry-shipment=resolved, resolved",
  "q-retry-none=already resolved",
  "u=applied 786 0",
  'u-appended=[[["cancelled",6],["committed",48],["rejected",57],["released",28],["reserved",55]],99]',
  "u-late=applied 1417 0",
  'u-late-appended=[[["cancelled",5],["committed",15],["rejected",9],["released",14],["reserved",20]],77]',
  "v=applied 2144 0",
  'v-appended=[[["cancelled",2],["committed",16],["rejected",37],["released",4],["reserved",26]],147]',
  "v-late=applied 2842 0",
  'v-late-appended=[[["committed",2],["released",1],["reserved",3]],108]',
  "e-steps=reset,recovery stalled",
  "e-incumbent=Projection group 'fulfillment.fulfillment-order-group-admission-subscription' cannot complete rebuild with blocked streams.",
  'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
];

const config = configuration();
it.skipIf(!config)(
  "admits, commits and releases order groups natively with the incumbent's appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing group admission fixture");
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
          tenantId: "tnt_fulfillment_admission_fixture",
          audit: { performedByUserId: "usr_buyer", forAccountId: "acc_b" },
          ...extra,
        }) as EventStoreContext;
      const json = (payload: unknown) => JSON.parse(JSON.stringify(payload)) as JsonObject;
      const orderStream = (order: string) => "ordering.order-" + order;
      const shipmentStream = (shipment: string) => "fulfillment.shipment-" + shipment;
      // Every order group fact names its own version of the anchor order.
      const versions = new Map<string, number>();
      const tell = async (order: string, [eventType, payload]: Named, extra?: object) => {
        const version = (versions.get(order) ?? 0) + 1;
        const named = eventType.startsWith("ordering.order-group.") ? { anchorOrderVersion: version } : {};
        await facts.appendToStream({
          streamId: orderStream(order),
          expectedVersion: version - 1,
          context: context(extra),
          events: [{ eventType, payload: json({ ...named, ...payload }) }],
        });
        versions.set(order, version);
      };
      const say = async (group: Group, said: Said[], removed?: string, changes: Facts = {}, extra?: object) => {
        for (const each of said) {
          const [type, payload] = fact(each, group, removed);
          await tell(group.order, [type, { ...payload, ...changes }], extra);
        }
      };
      // Events on a shipment's stream of both targets. Every receipt names its
      // own version.
      const stored = async (shipment: string, history: Named[], extra?: object) => {
        const [head] = await all<{ version: unknown }>(
          native,
          "SELECT current_version AS version FROM event_store_streams WHERE stream_id=$1",
          [shipmentStream(shipment)],
        );
        const from = Number(head?.version ?? 0) + 1;
        for (const store of shipments)
          await store.appendToStream({
            streamId: shipmentStream(shipment),
            expectedVersion: "any",
            context: context(extra),
            events: history.map(([eventType, payload], i) => {
              const named = eventType.startsWith("fulfillment.shipment-group.") ? { shipmentVersion: from + i } : {};
              return { eventType, payload: json({ ...named, ...payload }) };
            }),
          });
      };
      const packing: Named = ["fulfillment.shipment.packing-started", { startedAt: at(2) }];
      const conflict = (order: string): Named => [
        "fulfillment.shipment.cancellation-conflict-recorded",
        { orderId: order, reason: null, origin: "order-cancelled" },
      ];
      const created = (group: Group, order = group.order): Named => [
        "fulfillment.shipment.created",
        shipmentPayload(group.shipment, order),
      ];
      const placed = (order: string): Named => ["ordering.order.created", { orderId: order }];
      const shipped = async (n: number, history: Named[] = []) => {
        const group = grouping(n);
        await stored(group.shipment, [created(group), ...history]);
        return group;
      };

      const owner = "fulfillment-group-admission-incumbent";
      const ts = async (db = inc, c = otherControl) =>
        (await leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true })))
          .processed;
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "fulfillment-group-admission-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        const expected = await events(inc);
        // The first event apart, which a diff of hundreds would not show.
        const apart = appended.findIndex((event, i) => JSON.stringify(event) !== JSON.stringify(expected[i]));
        expect(appended[apart]).toEqual(expected[apart]);
        expect(appended).toEqual(expected);
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        expect((await checkpoint(native))?.pos).toEqual((await checkpoint(inc))?.pos);
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // What a shipment went through after its creation, each event by its last name.
      const last = (type: string) => type.slice(type.lastIndexOf(".") + 1).replace("admission-", "");
      const became = async ({ shipment }: Group) =>
        (await events(native))
          .filter((event) => event.stream_id === shipmentStream(shipment))
          .slice(1)
          .map((event) => last(event.event_type));
      const receipts: string[] = [];
      const note = (label: string, seen: string) => {
        receipts.push(label + "=" + seen);
        return seen;
      };
      // The events still quarantined: a retry keeps the ones it settled.
      const quarantined = async () => (await quarantine(native)).poison.filter((row) => row.state !== "resolved");
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      const trace = {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        parentSpanId: "b7ad6b7169203331",
        traceState: "vendor=1",
      };
      // As if a pass had completed every fact so far and lost what it appended.
      const skip = async () => {
        const [head] = await all<{ position: string }>(
          source,
          "SELECT max(global_position)::text AS position FROM event_store_events",
        );
        for (const db of targets)
          for (const [table, column] of [
            ["event_subscription_checkpoints", "checkpoint_key"],
            ["event_projection_recovery_markers", "projection_key"],
          ])
            await db.query(`UPDATE ${table} SET last_global_position=$2 WHERE ${column}=$1`, [key, head!.position]);
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        // Recovery steps until one settles or refuses.
        const recoverUntilSettled = async (first: "recover" | "rebuild") => {
          const steps = [await probe({ step: first })];
          for (let i = 0; i < 80 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
            steps.push(await probe({ step: "recover" }));
          return steps.join(",");
        };
        const syncIncumbent = async (rebuild = false) => {
          let settled = "completed";
          await leased(otherControl, owner, async (ctx) => {
            const { group } = incumbent(inc, source);
            await (rebuild ? rebuildProjectionGroup(group, ctx) : syncProjectionGroup(group, ctx));
          }).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };

        note("empty", await probe());
        // Each outcome of a request, among facts this projection leaves out.
        const whole: Said[] = ["requested", "formed", "removed", "dissolved"];
        const a1 = await shipped(1);
        await tell(a1.order, placed(a1.order));
        await say(a1, ["requested"], undefined, {}, { trace });
        const a2 = await shipped(2);
        await say(a2, ["requested"]);
        await tell(a2.order, placed(a2.order));
        await say(a2, ["formed"], undefined, {}, { trace });
        const a3 = await shipped(3);
        await say(a3, ["requested", "aborted"]);
        const a4 = await shipped(4);
        await say(a4, ["requested", "formed"]);
        await say(a4, ["removed", "dissolved"], undefined, { reason: "payment-dispute-lost" });
        const a5 = await shipped(5);
        await say(a5, whole, a5.order);
        const a6 = await shipped(6, [packing]);
        await say(a6, ["requested", "aborted"]);
        // Asked again once the first request ended, and while it is still held.
        const a7 = await shipped(7);
        await say(a7, ["requested", "aborted"]);
        await say(grouping(7, 2), ["requested", "formed"]);
        const a8 = await shipped(8);
        await say(a8, ["requested"]);
        await say(grouping(8, 2), ["requested"]);
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await became(a1)).toEqual(["reserved"]);
        expect(await became(a2)).toEqual(["reserved", "committed"]);
        expect(await became(a3)).toEqual(["reserved", "released"]);
        expect(await became(a4)).toEqual(["reserved", "committed", "released"]);
        expect(await became(a5)).toEqual(["reserved", "committed", "released", "cancelled"]);
        expect(await became(a6)).toEqual(["packing-started", "rejected"]);
        expect(await became(a7)).toEqual(["reserved", "released", "reserved", "committed"]);
        expect(await became(a8)).toEqual(["reserved", "rejected"]);
        // Every receipt names the fact that caused it, and a cancellation none.
        const caused = await all<{ event_type: string; metadata: Facts }>(
          native,
          "SELECT event_type,metadata FROM event_store_events WHERE event_type LIKE 'fulfillment.shipment-group.%' OR event_type='fulfillment.shipment.cancelled'",
        );
        for (const { event_type, metadata } of caused)
          expect(metadata).toEqual(
            event_type === "fulfillment.shipment.cancelled" ? {} : { causationId: expect.stringMatching(/^evt_/u) },
          );
        expect(await quarantined()).toEqual([]);
        console.info("a: requests, commits, aborts and dissolutions");

        // Receipts a lost pass never wrote, or wrote in part: the next fact of
        // the lineage writes what is missing, and the shipment decides each.
        const later = async (
          n: number,
          before: Said[],
          anchors = false,
          history: Receipt[] = [],
          rest: Named[] = [],
        ) => {
          const group = grouping(n);
          await shipped(n, [...history.map((kind) => receipt(kind, group)), ...rest]);
          await say(group, before, anchors ? group.order : undefined);
          return group;
        };
        const left = whole.slice(0, 3);
        const ended: Receipt[] = ["reserved", "committed", "group-dissolved"];
        const b1 = await later(11, ["requested"]);
        const b2 = await later(12, ["requested"]);
        const b3 = await later(13, ["requested", "formed"]);
        const b4 = await later(14, left);
        const b5 = await later(15, left, true);
        const b6 = await later(16, left, false, ["reserved"]);
        const b7 = await later(17, left, true, ended);
        const b8 = await later(18, ["requested"], false, [], [packing]);
        // One in progress whose order was cancelled, and one cancelled already.
        const b9 = await later(19, left, true, ended, [packing, conflict(ulid("ord", 19))]);
        const cancelled: Named = ["fulfillment.shipment.cancelled", { cancelledAt: at(6) }];
        const b10 = await later(20, left, true, ended, [cancelled]);
        await skip();
        await say(b1, ["formed"]);
        await say(b2, ["aborted"]);
        await say(b3, ["removed"]);
        for (const group of [b4, b6]) await say(group, ["dissolved"]);
        for (const group of [b5, b7, b9, b10]) await say(group, ["dissolved"], group.order);
        await say(b8, ["aborted"]);
        note("b", await probe());
        await ts();
        await parity();
        expect(await became(b1)).toEqual(["reserved", "committed"]);
        expect(await became(b2)).toEqual(["reserved", "released"]);
        // A removal checks the lineage and writes nothing.
        expect(await became(b3)).toEqual([]);
        for (const group of [b4, b6]) expect(await became(group)).toEqual(["reserved", "committed", "released"]);
        for (const group of [b5, b7])
          expect(await became(group)).toEqual(["reserved", "committed", "released", "cancelled"]);
        expect(await became(b8)).toEqual(["packing-started", "rejected"]);
        expect((await became(b9)).slice(3)).toEqual(["packing-started", "cancellation-conflict-recorded", "cancelled"]);
        expect(await became(b10)).toHaveLength(4);
        expect(await quarantined()).toEqual([]);
        console.info("b: a later fact writes the receipts before it");

        // Hand the checkpoint to the incumbent on the native target and back.
        // Each goes on from the receipts the other wrote.
        const [h1, h2] = [await shipped(21), await shipped(22)];
        await say(h1, ["requested"]);
        await say(h2, ["requested", "formed"]);
        const before = await token(control);
        note("h-incumbent", String(await ts(native, control)));
        await ts();
        expect(await token(control)).toBeGreaterThan(before);
        expect(await checkpoint(native)).toMatchObject({ owner });
        await parity();
        await say(h1, ["formed"]);
        await say(h2, ["removed", "dissolved"], h2.order);
        const handedBack = await token(control);
        note("h-native", await probe());
        expect(await token(control)).toBeGreaterThan(handedBack);
        expect(await checkpoint(native)).toMatchObject({ owner: "fulfillment-group-admission-native" });
        await ts();
        await parity();
        expect(await became(h1)).toEqual(["reserved", "committed"]);
        expect(await became(h2)).toEqual(["reserved", "committed", "released", "cancelled"]);
        console.info("h: handback to the incumbent and back on one fenced target with increasing tokens");

        // Fulfillment's commits are not among the ones the wake registry has the
        // incumbent announce, and the worker tells the host the same. A host
        // told to announces each append, under the fact's own trace.
        const w1 = await later(31, left, true);
        await skip();
        await say(w1, ["dissolved"], w1.order, {}, { trace });
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(await drainWakes()).toEqual([]);
        const wake = (type: string) => ({
          correlationId: trace.traceId,
          emitted: "string",
          payload: { sourceContextName: "fulfillment", eventTypes: ["fulfillment." + type] },
        });
        expect(nativeWakes).toMatchObject([
          wake("shipment-group.admission-reserved"),
          wake("shipment-group.admission-committed"),
          wake("shipment-group.admission-released"),
          wake("shipment.cancelled"),
        ]);
        await parity();
        console.info("w: commit wakes");

        // Lost recovery markers replay every fact. A receipt that is there is
        // not written again; only the ones a removal left out are.
        const dropMarkers = async () => {
          for (const db of targets)
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        };
        const generations = async () => {
          const seen = await generation(native);
          expect(seen).toEqual(await generation(inc));
          return JSON.stringify(seen);
        };
        const kept = await events(native);
        await dropMarkers();
        note("r-steps", await recoverUntilSettled("recover"));
        note("r-incumbent", await syncIncumbent());
        await parity();
        const replayed = await events(native);
        expect(replayed.slice(0, kept.length)).toEqual(kept);
        expect(replayed.slice(kept.length).map((event) => event.stream_id)).toEqual([
          shipmentStream(b3.shipment),
          shipmentStream(b3.shipment),
        ]);
        expect(await became(b3)).toEqual(["reserved", "committed"]);
        note("r-generation", await generations());
        note("r-current", await probe({ step: "recover" }));
        note("r-rebuild", await recoverUntilSettled("rebuild"));
        note("r-rebuild-incumbent", await syncIncumbent(true));
        await parity();
        expect(await events(native)).toEqual(replayed);
        note("r-after", await probe());
        console.info("r: a replay and an operator's rebuild");

        // The seller starts packing between the command's read and its append.
        // The page rolls back and quarantines nothing, and the same pass decides
        // again over the moved stream: a rejection in place of a reservation.
        const m1 = await shipped(41);
        await say(m1, ["requested"]);
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_fulfillment_admission_fixture','fulfillment','fulfillment.shipment','fulfillment.shipment.packing-started','{}',h.updated_at,h.updated_at,'usr_other','acc_other' FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [shipmentStream(m1.shipment)],
          );
        const rival = await native.connect();
        let raced: Promise<string>;
        try {
          await rival.query("BEGIN");
          await move(rival);
          raced = probe();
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
        note("m-again", await probe());
        expect(await quarantined()).toEqual([]);
        await move(inc);
        await ts();
        await parity();
        expect(await became(m1)).toEqual(["packing-started", "rejected"]);
        console.info("m: a shipment that moved under its request is decided again");

        // The ledger write after the appends fails: every receipt, the stream
        // head and the checkpoint roll back with it.
        const k1 = await later(51, left);
        await skip();
        await say(k1, ["dissolved"]);
        const state = async () => ({
          events: await events(native),
          heads: await heads(native),
          at: (await checkpoint(native))?.pos,
        });
        const unapplied = await state();
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("k-refused", await probe());
        expect(await state()).toEqual(unapplied);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        note("k-again", await probe());
        await ts();
        await parity();
        expect(await became(k1)).toEqual(["reserved", "committed", "released"]);
        console.info("k: appends commit only with their ledger row");

        // A fact that is no object stops both sides and quarantines nothing.
        const t1 = await shipped(61);
        await say(t1, ["requested"]);
        const rewrite = (payload: string) =>
          source.query(`UPDATE event_store_events SET payload=${payload} WHERE stream_id=$1`, [orderStream(t1.order)]);
        await rewrite("jsonb_build_array(payload)");
        const unread = await state();
        note("t-list", await probe());
        await expect(ts()).rejects.toThrow();
        expect(await state()).toEqual(unread);
        expect(await quarantined()).toEqual([]);
        await rewrite("payload->0");
        note("t-mended", await probe());
        await ts();
        await parity();
        console.info("t: a fact that is no object stops both");

        // What the handlers refuse, each on its own stream. First the shipment:
        // none, another order's, another tenant's in whole or in part, one with
        // an unknown fact, a receipt of another version, or two creations.
        const [q0, q1, q2, q3, q4, q5, q6] = [70, 71, 72, 73, 74, 75, 76].map((n) => grouping(n)) as [
          Group,
          Group,
          Group,
          Group,
          Group,
          Group,
          Group,
        ];
        await say(q0, ["requested", "formed"]);
        await stored(q1.shipment, [created(q1, "ord_other")]);
        await stored(q2.shipment, [created(q2)], { tenantId: "tnt_other" });
        await stored(q3.shipment, [created(q3)]);
        for (const db of targets)
          await db.query("UPDATE event_store_events SET tenant_id='tnt_other' WHERE stream_id=$1", [
            shipmentStream(q3.shipment),
          ]);
        await stored(q3.shipment, [packing]);
        await stored(q4.shipment, [created(q4), ["fulfillment.shipment.archived", {}]]);
        const [reserved, asked] = receipt("reserved", grouping(75, 2));
        await stored(q5.shipment, [created(q5), [reserved, { ...asked, shipmentVersion: 9 }]]);
        await stored(q6.shipment, [created(q6), created(q6)]);
        for (const group of [q1, q2, q3, q4, q5, q6]) await say(group, ["requested"]);
        // Then the lineage: no request; two; another quote; an abort after the
        // group formed; a dissolution without a removal, or for another reason;
        // a fact of another version, or of another anchor's shipment; a time on
        // no calendar.
        const q7 = await later(77, ["formed"]);
        await later(78, ["requested", "requested", "formed"]);
        await say(await later(79, ["requested"]), ["formed"], undefined, { quoteFingerprint: "foreign" });
        await later(80, ["requested", "formed", "aborted"]);
        await later(81, ["requested", "formed", "dissolved"]);
        await say(await later(82, left), ["dissolved"], undefined, { reason: "fraud" });
        await say(await later(83, []), ["requested"], undefined, { anchorOrderVersion: 2 });
        await say(await later(84, ["requested"]), ["aborted"], undefined, { anchorShipmentId: q7.shipment });
        await say(await later(85, []), ["requested"], undefined, { requestedAt: "2026-02-30T00:00:00Z" });
        // An earlier event of the order's stream, of a type this projection leaves
        // out, has another tenant. A request does not read it, and a group does.
        const q16 = await shipped(86);
        await tell(q16.order, placed(q16.order));
        await say(q16, ["requested", "formed"]);
        await source.query(
          "UPDATE event_store_events SET tenant_id='tnt_other' WHERE stream_id=$1 AND stream_version=1",
          [orderStream(q16.order)],
        );
        // Last the shipment's state: packing began before the group formed, or
        // before the anchor's order left it. An abort of a refused request is
        // done.
        await later(87, ["requested", "formed"], false, [], [packing]);
        await later(88, whole, true, ended, [packing]);
        await later(89, ["requested", "aborted"], false, [], [packing]);
        note("q", await probe());
        await ts();
        await parity();
        note(
          "q-blocked",
          JSON.stringify(
            (await quarantine(native)).blocked.map((row) => [
              Number(row.stream_id.slice(-3)),
              Number(row.deferred_event_count),
            ]),
          ),
        );
        const retry = async (label: string, group: Group) => {
          const streamId = orderStream(group.order);
          const natives = await probe({ retry: streamId });
          const incumbents = await leased(otherControl, owner, (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(streamId, ctx),
          );
          note("q-retry-" + label, natives + ", " + String(incumbents.state));
          await parity();
        };
        await retry("lineage", q7);
        // The shipment's stream is there now.
        await stored(q0.shipment, [created(q0)]);
        await retry("shipment", q0);
        note("q-retry-none", await probe({ retry: orderStream("none_blocked") }));
        expect(await became(q0)).toEqual(["reserved", "committed"]);
        expect(await became(q16)).toEqual(["reserved"]);
        console.info("q: throws quarantine the same streams; a retry decides");

        // Generated lineages over shipments at every step their streams can hold.
        // Half are applied fact by fact. The rest are met at their last fact, once
        // the ones before it were passed by. What this port appends or
        // quarantines, the incumbent does too.
        const random = seeded(20261223);
        const { next, pick } = random;
        const chance = (p: number) => next() < p;
        const index = (items: unknown[]) => Math.floor(next() * items.length);
        const lineage = (group: Group): Named[] => {
          const removed = pick([group.member, group.member, group.order]);
          const said = pick<Said[]>([
            ["requested"],
            ["requested", "aborted"],
            ["requested", "formed"],
            left,
            whole,
            whole,
            whole,
            ["requested", "formed", "dissolved"],
            ["requested", "formed", "aborted"],
          ]).map((each) => fact(each, group, removed));
          if (chance(0.06)) said.push(pick(said));
          if (chance(0.06)) said.splice(index(said), 1);
          if (chance(0.08) && said.length > 0) {
            const hit = said[index(said)]!;
            hit[1] = {
              ...hit[1],
              ...pick<Facts>([
                { requestId: "foreign" },
                { groupId: ulid("ogr", 9) },
                { anchorShipmentId: ulid("shp", 9) },
                { reason: "compensating" },
                { memberOrderIds: [group.member, group.order] },
              ]),
            };
          }
          return said;
        };
        const past = (n: number, group: Group): Named[] => {
          const steps = Array.from({ length: pick([0, 0, 0, 0, 1, 2, 4]) }, () =>
            step(random, group.shipment, group.order),
          );
          // What this group's facts wrote before, or a group it was in before.
          const of = chance(0.6) ? group : grouping(n, 9);
          const asks = pick<Receipt[]>([
            [],
            [],
            [],
            ["rejected"],
            ["reserved"],
            ["reserved", "aborted"],
            ended.slice(0, 2),
            ended,
          ]);
          let from = chance(0.7) ? 0 : index([...steps, 0]);
          for (const kind of asks) {
            steps.splice(from, 0, receipt(kind, of, pick([2, 2, 3])));
            from += 1 + index(steps.slice(from));
          }
          return steps;
        };
        const generated = async (n: number, broken: boolean) => {
          const group = grouping(n);
          const history = past(n, group);
          const asked = history.filter(([type]) => type.startsWith("fulfillment.shipment-group."));
          if (broken && asked.length > 0 && chance(0.4)) {
            const hit = pick(asked);
            hit[1] = malformed(random, hit[1]).payload;
          }
          await shipped(n, history);
          const said = lineage(group);
          if (chance(0.3)) said.push(...lineage(grouping(n, 2)));
          for (let i = said.length; i > 0; i--) if (chance(0.2)) said.splice(i, 0, placed(group.order));
          if (broken && said.length > 0) {
            const i = index(said);
            const [type, payload] = said[i]!;
            said[i] = [type, malformed(random, { anchorOrderVersion: i + 1, ...payload }).payload];
          }
          return { group, said };
        };
        const drained = async () => {
          let seen = "";
          for (let i = 0; i < 40 && !/^applied \d+ 0$/u.test(seen); i++) {
            seen = await probe();
            if (seen.startsWith("applied")) continue;
            const stalled = await all(
              source,
              "SELECT event_type,payload FROM event_store_events WHERE event_type LIKE 'ordering.order-group.%' AND global_position>$1 ORDER BY global_position LIMIT 1",
              [(await checkpoint(native))?.pos],
            );
            throw new Error(seen + " at " + JSON.stringify(stalled));
          }
          while ((await ts()) > 0);
          await parity();
          return seen;
        };
        for (const [label, first, broken, late] of [
          ["u", 1000, false, false],
          ["u-late", 2000, false, true],
          ["v", 3000, true, false],
          ["v-late", 4000, true, true],
        ] as const) {
          const made: Awaited<ReturnType<typeof generated>>[] = [];
          for (let i = 0; i < 150; i++) made.push(await generated(first + i, broken));
          const from = (await events(native)).length;
          for (const { group, said } of made)
            for (const each of late ? said.slice(0, -1) : said) await tell(group.order, each);
          if (late) {
            await skip();
            for (const { group, said } of made) for (const each of said.slice(-1)) await tell(group.order, each);
          }
          note(label, await drained());
          const found: Record<string, number> = {};
          for (const event of (await events(native)).slice(from))
            found[last(event.event_type)] = (found[last(event.event_type)] ?? 0) + 1;
          const { blocked } = await quarantine(native);
          note(
            label + "-appended",
            JSON.stringify([
              Object.entries(found).sort(),
              blocked.filter(({ stream_id }) => Math.floor(Number(stream_id.slice(-6)) / 1000) * 1000 === first).length,
            ]),
          );
        }
        console.info("u, v: generated lineages");

        // Lost markers with blocked streams: both replay every history again and
        // complete no rebuild.
        await dropMarkers();
        note("e-steps", (await recoverUntilSettled("recover")).replaceAll(/(?:replayed,)+/gu, "replayed,"));
        note("e-incumbent", await syncIncumbent());
        note("e-generation", await generations());
        await parity();
        console.info("e: a replay with blocked streams settles the same on both");
      }).finally(() => console.info("receipts", JSON.stringify(receipts)));
      // An applied receipt is the checkpoint and the count of facts processed.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);
