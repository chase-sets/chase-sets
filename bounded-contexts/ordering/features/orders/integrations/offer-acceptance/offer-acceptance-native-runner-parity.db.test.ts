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
import { isTransientProjectionError, type ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { isoUtcFromDate } from "@chase-sets/primitives/iso-utc-timestamp";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { defaultPostagePolicy } from "@chase-sets/product-measures";
import { module as orderingModule } from "../../../../index";
import { claimSellerOrderCapacity } from "../../api/order-capacity";

const name = "ordering_offer_acceptance_runner_parity";
const projectionName = "ordering-marketplace-offer-acceptance";
const key = projectionName + ":marketplace:v4";
const leaseName = "projection-group:ordering." + projectionName;
// Ordering's reaction to a Sell List sale that ended with part of a batch
// accepted, the runner's other group.
const endedName = "ordering-unfinished-offer-batch";
const endedKey = endedName + ":checkout:v1";
const endedLease = "projection-group:ordering." + endedName;
const eventTypes = ["marketplace.offer.accepted"];
const channel = "platform_event_store_commits";
const roles = [
  "ordering_offer_acceptance_source_reader",
  "ordering_offer_acceptance_target_writer",
  "ordering_offer_acceptance_lease_writer",
] as const;
const schemas = [
  "ordering_offer_acceptance_events",
  "ordering_offer_acceptance_native",
  "ordering_offer_acceptance_control",
  "ordering_offer_acceptance_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.ORDERING_OFFER_ACCEPTANCE_RUNNER_URL,
    marker = process.env.ORDERING_OFFER_ACCEPTANCE_RUNNER_MARKER,
    binary = process.env.ORDERING_OFFER_ACCEPTANCE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ORDERING_OFFER_ACCEPTANCE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/ordering_offer_acceptance_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/ordering_offer_acceptance_runner_parity$/u.test(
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
    throw new Error("invalid ordering offer acceptance runner fixture");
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
          [name, "ordering-offer-acceptance-runner-parity:" + marker, roles, major],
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
  // Ordering's full schema, its event store among it: the command reads and
  // appends to order streams there.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(orderingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO ordering_offer_acceptance_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO ordering_offer_acceptance_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO ordering_offer_acceptance_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ordering_offer_acceptance_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO ordering_offer_acceptance_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO ordering_offer_acceptance_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO ordering_offer_acceptance_target_writer;
        GRANT SELECT,INSERT,UPDATE ON ordering_offer_acceptance_inputs,ordering_seller_order_capacity_inputs,ordering_listing_quantity_claims TO ordering_offer_acceptance_target_writer;
        GRANT SELECT,UPDATE ON ordering_offer_order_admissions TO ordering_offer_acceptance_target_writer;
        GRANT SELECT,INSERT ON ordering_seller_open_order_claims,ordering_ended_offer_batches TO ordering_offer_acceptance_target_writer;
        GRANT SELECT ON ordering_market_listing_inputs,ordering_inventory_item_inputs,ordering_inventory_hold_inputs,ordering_inventory_pending_hold_claims,ordering_order_pages,ordering_order_line_pages,ordering_listing_purchase_limit_claims,ordering_postage_policy_pages,ordering_catalog_card_variants,platform_policy_documents TO ordering_offer_acceptance_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ordering_offer_acceptance_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the reaction from Ordering's manifest and its order command
// handler; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function built(target: PgTransactionalPool, source: PgTransactionalPool, name: string) {
  const services = orderingModule.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const matches = orderingModule.buildSubscriptions!(services).filter((s) => s.projectionName === name);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  const runner = createSubscriptionRunner("ordering", target, source, subscription);
  const groups = orderingModule.buildProjectionGroups().filter((g) => g.projectionName === name);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "ordering",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...orderingModule,
          eventSubscriptions: [],
          eventReactions: orderingModule.eventReactions?.filter((r) => r.reactionName === name),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", handlerKind: "reaction" });
  return { subscription, runner, group: group! };
}

function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const { subscription, runner, group } = built(target, source, projectionName);
  expect(subscription).toMatchObject({
    subscriptionName: "ordering.marketplace-offer-acceptance",
    handlerKind: "reaction",
    sourceContextName: "marketplace",
    subscriptionVersion: 4,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  return { runner, group };
}

/** Ordering's projection of its own orders to the order pages. */
function orderPages(target: PgTransactionalPool) {
  const services = orderingModule.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const projectionName = "ordering-order-projection";
  const sets = orderingModule.projectionHandlerSets!(services).filter((s) => s.projectionName === projectionName);
  expect(sets).toHaveLength(1);
  const { handlers, errorPolicy, batchSize, checkpointBatchSize } = sets[0]!;
  return createSubscriptionRunner("ordering", target, target, {
    subscriptionName: "ordering." + projectionName,
    handlerKind: "projection",
    sourceContextName: "ordering",
    projectionName,
    subscriptionVersion: 1,
    handlers,
    inlineApply: false,
    eventTypes: Object.keys(handlers),
    streamPrefixes: ["ordering."],
    errorPolicy,
    batchSize,
    checkpointBatchSize,
    order: 2,
  });
}

function ended(target: PgTransactionalPool, source: PgTransactionalPool) {
  const { subscription, runner, group } = built(target, source, endedName);
  expect(subscription).toMatchObject({
    handlerKind: "reaction",
    sourceContextName: "checkout",
    subscriptionVersion: 1,
    eventTypes: ["checkout.sell-list.checkout-confirmed"],
  });
  return { runner, group };
}

async function leased<T>(
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
  lease = leaseName,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: lease, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the " + lease + " lease");
  return result.result;
}
async function token(db: PgQueryable, lease = leaseName) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [lease],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='marketplace' AND subscription_version=4`,
    [key, projectionName],
  );
  return rows[0];
}
type Stored = { stream_id: string; event_type: string; payload: string; trace_id: string | null; position: string };
// What the passes left in the target, comparable with another target's: ids the
// appender mints become their place in order of appearance, positions their
// rank, and a time read from the clock since `since` a word.
async function outcome(db: PgQueryable, since: string) {
  const { rows } = await db.query<Stored>(
    `SELECT global_position::text AS position,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  );
  const ids = new Map<string, string>();
  const plain = (text: string) =>
    text
      .replace(/\b(ord|oli|rsv)_[0-9A-HJKMNP-TV-Z]{26}\b/gu, (id, kind: string) => {
        if (!ids.has(id)) ids.set(id, `${kind}#${ids.size + 1}`);
        return ids.get(id)!;
      })
      .replace(/"(\d{4}-\d\d-\d\dT[\d:.]+Z)"/gu, (whole, at: string) => (at >= since ? '"now"' : whole));
  const ranks = new Map(rows.map((row, i) => [row.position, i + 1]));
  const events = rows.map(({ position, ...row }) => ({
    ...row,
    stream_id: plain(row.stream_id),
    payload: plain(row.payload),
    rank: ranks.get(position),
  }));
  const { rows: heads } = await db.query<{ stream_id: string }>(
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version
        ORDER BY (SELECT min(f.global_position) FROM event_store_events f WHERE f.stream_id=s.stream_id),s.stream_id`,
  );
  const { rows: ledger } = await db.query<{ output_global_positions: string[] | null }>(
    `SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions
        FROM event_subscription_applications WHERE projection_key=ANY($1) ORDER BY global_position`,
    [[key, endedKey]],
  );
  const { rows: inputs } = await db.query(
    "SELECT to_jsonb(i)::text AS input FROM ordering_offer_acceptance_inputs i ORDER BY offer_id",
  );
  const { rows: endings } = await db.query(
    "SELECT to_jsonb(e)::text AS ending FROM ordering_ended_offer_batches e ORDER BY acceptance_batch_id",
  );
  const { rows: claims } = await db.query<{ claim: string }>(
    "SELECT (to_jsonb(c)-'claimed_at')::text AS claim FROM ordering_seller_open_order_claims c",
  );
  const { rows: capacity } = await db.query(
    "SELECT seller_account_id,max_open_orders FROM ordering_seller_order_capacity_inputs ORDER BY 1",
  );
  // How many minutes after the order's place was claimed its units expire: the
  // two are claimed together. An offer's own claim has no such place.
  const { rows: units } = await db.query<{ claim: string }>(
    `SELECT ((to_jsonb(u)-'expires_at')||jsonb_build_object('open',u.expires_at>now(),
        'minutes',round(extract(epoch FROM u.expires_at-c.claimed_at)/60)))::text AS claim
        FROM ordering_listing_quantity_claims u LEFT JOIN ordering_seller_open_order_claims c ON c.order_id=u.claim_id`,
  );
  const { rows: admissions } = await db.query(
    "SELECT to_jsonb(a)::text AS place FROM ordering_offer_order_admissions a ORDER BY attempt_id,source_id,order_key",
  );
  return {
    events,
    admissions,
    heads: heads.map((head) => ({ ...head, stream_id: plain(head.stream_id) })),
    ledger: ledger.map((row) => ({
      ...row,
      output_global_positions: row.output_global_positions?.map((at) => ranks.get(String(at)) ?? "unknown"),
    })),
    inputs,
    endings,
    claims: claims.map((row) => plain(row.claim)).sort(),
    units: units.map((row) => plain(row.claim)).sort(),
    capacity,
  };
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
// Every deterministic column. error_message is the same where a committed
// listing is refused. For any other refusal it differs by design: the native
// runner records a fixed text, the incumbent the error's own.
async function quarantineDetail(db: PgQueryable, projectionKey = key) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [projectionKey],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count,CASE WHEN error_message LIKE 'Committed Listing lst%' THEN error_message END AS refusal FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [projectionKey],
      )
    ).rows,
  };
}

async function generation(db: PgQueryable, name = projectionName) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [name],
    )
  ).rows[0];
}

type ProbeInput = { group?: "ended"; step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "ordering-offer-acceptance-runner-"));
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
        if (!(await done)) throw new Error("ordering offer acceptance runner exited without receipt");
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

type Data = Record<string, unknown>;
const buyerAddress = {
  name: "Jane Smith",
  company: null,
  line1: "100 Market Street",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
  phone: null,
  email: "jane@example.test",
};
const sellerAddress = {
  ...buyerAddress,
  name: "Seller Shipping",
  line1: "1 Warehouse Way",
  city: "Austin",
  state: "TX",
  email: null,
};
const measure = (id: string, data: Data = {}) => ({
  catalogItemId: "cat_" + id,
  productId: `cat_${id}::`,
  selectedOptions: [],
  measureVersion: "raw-card-v1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.012,
  unitWeightOunces: 0.064,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
  ...data,
});
// What the seller showed when an offer was accepted. Its moment tells one buyer's
// offers on one listing apart.
const evidence = (minute = 0) => ({
  schemaVersion: 1,
  policyHash: "sha256:policy",
  createdAt: `2026-12-02T10:${String(minute).padStart(2, "0")}:00.000Z`,
  evidence: [],
});
// A complete fact over the listing `stock` puts in place under the same id.
const offer = (id: string, data: Data = {}): Data & { offerId: string } => ({
  offerId: "off_" + id,
  buyerAccountId: "acc_buyer",
  sellerAccountId: "acc_seller",
  listingId: "lst_" + id,
  inventoryItemId: "itm_" + id,
  listingVersion: 1,
  catalogItemId: "cat_" + id,
  productId: `cat_${id}::`,
  itemTitle: "Offered card",
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  priceAmount: "20.00",
  priceCurrencyCode: "USD",
  marketplaceSalesFeePercentageBps: 300,
  marketplaceSalesFeeFixedAmount: "1.00",
  marketplaceSalesFeeCapAmount: null,
  marketplaceSalesFeeUnitAmount: "1.60",
  sellerNetUnitAmount: "18.40",
  shippingAllowancePercentageBps: 400,
  termsScheduleId: "terms_1",
  termsAgreementId: null,
  termsResolvedAt: "2026-10-05T00:00:00.000Z",
  feeQuoteFingerprint: "sha256:fee",
  listingEvidencePolicyId: null,
  listingEvidencePolicyVersion: null,
  listingEvidencePolicyHash: "sha256:policy",
  listingEvidenceSnapshot: evidence(),
  shippingDestinationSnapshot: buyerAddress,
  quantityRequested: 1,
  acceptanceBatchId: null,
  acceptanceBatchSize: null,
  acceptedAt: "2026-12-02T10:00:00.000Z",
  ...data,
});
// The members that name the listing, for another offer on it.
const offerOf = (id: string) => {
  const { listingId, inventoryItemId, catalogItemId, productId } = offer(id);
  return { listingId, inventoryItemId, catalogItemId, productId };
};
// The fee in cents that the seller accepted, as the plan recomputes it.
const amount = (cents: number) => (cents / 100).toFixed(2);
const terms = (price: number, bps: number, fixed: number, cap: number | null) => {
  const fee = Math.min(Math.ceil((price * bps) / 10_000) + fixed, cap ?? Infinity);
  return {
    priceAmount: amount(price),
    marketplaceSalesFeePercentageBps: bps,
    marketplaceSalesFeeFixedAmount: amount(fixed),
    marketplaceSalesFeeCapAmount: cap === null ? null : amount(cap),
    marketplaceSalesFeeUnitAmount: amount(fee),
    sellerNetUnitAmount: amount(Math.max(price - fee, 0)),
  };
};
/** A seeded generator, so a failure repeats. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const config = configuration();
it.skipIf(!config)(
  "orders accepted offers natively with the incumbent's rows, orders, capacity claims and signals, waits, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing ordering offer acceptance fixture");
    const started = new Date().toISOString();
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;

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

      const accepted = (data: Data & { offerId: string }, extra: object = {}, minutesAgo = 0) =>
        createPostgresEventStore({
          pool: source,
          now: () => isoUtcFromDate(new Date(Date.now() - minutesAgo * 60_000)),
        }).appendToStream({
          streamId: "marketplace.offer-" + data.offerId,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_offer_acceptance_fixture",
            audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
            ...extra,
          } as EventStoreContext,
          events: [{ eventType: eventTypes[0]!, payload: data as JsonObject }],
        });
      // One change on both targets, as the projections that own the rows make it.
      const both = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      await both(`INSERT INTO ordering_catalog_card_variants (catalog_item_id, blueprint_id, card_variant)
        VALUES ('cat_a1', 'bpr_seed_pokemon_card_single', 'Reverse Foil'),
               ('cat_a2', 'bpr_seed_pokemon_sealed_product', 'Box'),
               ('cat_a3', 'bpr_seed_pokemon_card_single', NULL)
        ON CONFLICT (catalog_item_id) DO UPDATE
          SET blueprint_id = EXCLUDED.blueprint_id, card_variant = EXCLUDED.card_variant`);
      const insert = async (table: string, row: Data) => {
        const columns = Object.keys(row).join(",");
        await both(
          `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`,
          [JSON.stringify(row)],
        );
      };
      const at = "2026-12-01T00:00:00.000Z";
      const listed = (id: string, data: Data = {}) =>
        insert("ordering_market_listing_inputs", {
          listing_id: "lst_" + id,
          seller_account_id: "acc_seller",
          inventory_item_id: "itm_" + id,
          catalog_catalog_item_id: "cat_" + id,
          product_id: `cat_${id}::`,
          item_title: "Card",
          selected_options: [],
          product_measure_snapshot: measure(id),
          ship_from_address: sellerAddress,
          price_amount: "20.00",
          price_currency_code: "USD",
          listing_stream_version: 1,
          shipping_allowance_percentage_bps: 700,
          terms_resolved_at: at,
          quantity_cap: 50,
          status: "active",
          updated_at: at,
          ...data,
        });
      const stocked = (id: string, data: Data = {}) =>
        insert("ordering_inventory_item_inputs", {
          item_id: "itm_" + id,
          seller_account_id: "acc_seller",
          catalog_catalog_item_id: "cat_" + id,
          product_id: `cat_${id}::`,
          total_quantity: 50,
          updated_at: at,
          last_stream_version: 2,
          ...data,
        });
      const stock = async (id: string, listing: Data = {}, item: Data = {}) => {
        await listed(id, listing);
        await stocked(id, item);
      };
      // An order the pages already show, with one line of the listing.
      const paged = async (order: string, id: string, quantity: number, data: Data = {}, line: Data = {}) => {
        const zero = "0.00";
        await insert("ordering_order_pages", {
          order_id: order,
          source_type: "buy-now",
          buyer_account_id: "acc_buyer",
          seller_account_id: "acc_seller",
          shipping_option: "standard",
          item_subtotal_amount: zero,
          shipping_base_amount: zero,
          shipping_discount_amount: zero,
          shipping_charge_amount: zero,
          total_amount: zero,
          marketplace_sales_fee_amount: zero,
          seller_net_amount: zero,
          terms_resolved_at: at,
          status: "pending-payment",
          created_at: started,
          ...data,
        });
        await insert("ordering_order_line_pages", {
          order_id: order,
          line_id: "oli_" + order,
          line_index: 0,
          listing_id: "lst_" + id,
          inventory_item_id: "itm_" + id,
          catalog_catalog_item_id: "cat_" + id,
          product_id: `cat_${id}::`,
          item_title: "Card",
          unit_price_amount: zero,
          quantity,
          line_total_amount: zero,
          marketplace_sales_fee_unit_amount: zero,
          marketplace_sales_fee_total_amount: zero,
          seller_net_unit_amount: zero,
          seller_net_total_amount: zero,
          ...line,
        });
      };

      const ts = (db = inc, c = otherControl, owner = "ordering-offer-acceptance-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        for (const [build, lease] of [
          [incumbent, leaseName],
          [ended, endedLease],
        ] as const)
          await leased(
            c,
            "ordering-offer-acceptance-setup",
            (ctx) => rebuildProjectionGroup(build(db, source).group, ctx),
            lease,
          );
      async function parity() {
        const left = await outcome(native, started);
        expect(left).toEqual(await outcome(inc, started));
        for (const event of left.events) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        for (const group of [key, endedKey])
          expect(await quarantineDetail(native, group)).toEqual(await quarantineDetail(inc, group));
        expect(await counts(native)).toEqual(await counts(inc));
        return left;
      }
      type Order = {
        sourceReferenceId: string;
        buyerAccountId: string;
        sellerAccountId: string;
        totalAmount: string;
        shippingBaseAmount: string;
        lines: { listingId: string; quantity: number; marketplaceSalesFeeUnitAmount: string }[];
        commercialTermsSnapshot: Data;
        taxSnapshot: Data;
      };
      // The orders created since the last call.
      let reported = 0;
      const created = async () => {
        const { events } = await outcome(native, started);
        const orders = events.filter((event) => event.event_type === "ordering.order.created");
        const fresh = orders.slice(reported).map((event) => JSON.parse(event.payload) as Order);
        reported = orders.length;
        return fresh;
      };
      const ordered = async () =>
        (await created()).map((order) => [order.sourceReferenceId, order.totalAmount, order.lines.length]);
      const blocked = async () =>
        (await quarantineDetail(native)).blocked.map((b) => [
          String(b.stream_id).slice("marketplace.offer-".length),
          b.deferred_event_count,
        ]);
      // Why the named offers' committed listings were refused, without their ids.
      const reasons = async (prefix: string) => {
        const { poison } = await quarantineDetail(native);
        return poison.flatMap((row) => {
          const id = String(row.stream_id).slice("marketplace.offer-off_".length);
          return row.refusal !== null && id.startsWith(prefix)
            ? [id + ": " + String(row.refusal).replace(/^Committed Listing lst_/u, "")]
            : [];
        });
      };
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (
        probe: (input?: ProbeInput) => Promise<string>,
        first?: string,
        group: ProbeInput = {},
      ) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ ...group, step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        // Both sides drain the source and must leave the same target.
        const drained = async (label: string) => {
          note(label, await probe());
          await ts();
          return parity();
        };
        // Neither side passes a fact whose inputs may still come.
        const waits = async (label: string) => {
          expect(await probe(), label).toBe("page refused");
          const transient = await ts().then(
            () => false,
            (error: unknown) => isTransientProjectionError(error),
          );
          expect(transient, label).toBe(true);
          await parity();
          expect(await created(), label).toEqual([]);
        };
        const retried = async (label: string, id: string) => {
          const stream = "marketplace.offer-off_" + id;
          note(label, await probe({ retry: stream }));
          const { state } = await leased(otherControl, "ordering-offer-acceptance-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(stream, ctx),
          );
          note(label + "-incumbent", String(state));
          await parity();
        };
        const replayed = async (label: string, end = false) => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [
              end ? endedKey : key,
            ]);
          note(label + "-steps", await recoverUntilSettled(probe, undefined, end ? { group: "ended" } : {}));
          let settled = "completed";
          await leased(
            otherControl,
            "ordering-offer-acceptance-incumbent",
            (ctx) => syncProjectionGroup((end ? ended : incumbent)(inc, source).group, ctx),
            end ? endedLease : leaseName,
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          note(label + "-incumbent", settled);
          const name = end ? endedName : projectionName;
          note(label + "-generation", JSON.stringify(await generation(native, name)));
          expect(await generation(native, name)).toEqual(await generation(inc, name));
          return parity();
        };
        note("empty", await probe());

        // Single offers: one with a trace; one in euros and one with no
        // currency, which are only recorded; one that leaves out every member
        // with a fallback, over a graded listing with options; a parcel under
        // a capped fee; one already ordered; and one to a corrected address.
        // The first is then accepted again at a later version of its stream.
        await stock("a1");
        await accepted(offer("a1"), {
          trace: {
            traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
            spanId: "00f067aa0ba902b7",
            parentSpanId: "b7ad6b7169203331",
            traceState: "vendor=1",
          },
        });
        await accepted(offer("a2", { priceCurrencyCode: "EUR" }));
        await accepted(offer("a3", { priceCurrencyCode: undefined }));
        await stock("a4", {
          item_title: "  Umbreon \u2028 é ",
          item_subtitle: " ",
          product_summary: " Holo ",
          selected_options: [
            { dimensionId: " language ", optionId: "en" },
            { dimensionId: "Condition", optionId: "nm" },
            { dimensionId: "printing-2", optionId: " " },
            { dimensionId: "printing_1", optionId: "foil", extra: 1 },
          ],
          graded_card: { gradingCompany: " PSA ", grade: 10, certificationNumber: " 123 ", other: true },
        });
        await accepted(
          offer("a4", {
            marketplaceSalesFeePercentageBps: undefined,
            marketplaceSalesFeeFixedAmount: undefined,
            marketplaceSalesFeeCapAmount: undefined,
            shippingAllowancePercentageBps: undefined,
            termsScheduleId: undefined,
            termsAgreementId: undefined,
            itemSubtitle: undefined,
            productSummary: undefined,
            acceptanceBatchId: undefined,
            acceptanceBatchSize: undefined,
            selectedOptions: "none",
          }),
        );
        await stock("a5", {
          product_measure_snapshot: measure("a5", {
            unitLengthInches: 9.1,
            unitHeightInches: 2.25,
            unitWeightOunces: 11.3,
            physicalFlags: ["rigid"],
            stackBehavior: "stackable-height",
          }),
        });
        await accepted(offer("a5", { ...terms(15_000, 300, 100, 450), quantityRequested: 3 }));
        await stock("a6");
        const fromOffer = (id: string) =>
          [
            { source_type: "offer-acceptance", source_reference_id: "off_" + id },
            { listing_evidence_snapshot: evidence() },
          ] as const;
        await paged("ord_a6", "a6", 1, ...fromOffer("a6"));
        await accepted(offer("a6"));
        await stock("a7", { status: "ended", ship_from_address: { ...sellerAddress, country: " us ", phone: 5 } });
        await accepted(
          offer("a7", {
            shippingDestinationSnapshot: {
              ...buyerAddress,
              name: " Jane Smith ",
              verification: {
                status: "corrected",
                source: "easypost",
                checkedAt: "2026-12-01T00:00:00.000Z",
                buyerDecision: "accepted-suggested",
                suggestedAddress: { ...buyerAddress, line1: "100 Market St", verification: { status: "verified" } },
                messages: [" moved ", ""],
              },
            },
          }),
        );
        await accepted(offer("a1", { quantityRequested: 2 }));
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        const single = await parity();
        expect(await ordered()).toEqual([
          ["off_a1", "20.89", 1],
          ["off_a4", "20.29", 1],
          ["off_a5", "451.73", 1],
          ["off_a7", "20.89", 1],
          ["off_a1", "40.29", 1],
        ]);
        expect(single.inputs).toHaveLength(7);
        expect(single.events.filter((event) => event.trace_id !== null)).toHaveLength(2);
        note("a-outputs", JSON.stringify(single.ledger.map((row) => row.output_global_positions)));
        console.info("a: single offers");

        // A batch orders once its last row is here: two buyers, a second
        // address and a second origin make four orders of five offers. Another
        // seller's offer under the same id is a batch of its own, and so is one
        // without a size. The next offer of that batch is ordered alone.
        const batch = { acceptanceBatchId: "bat_1", acceptanceBatchSize: 5 };
        const elsewhere = { ...sellerAddress, line1: "2 Other Way" };
        await stock("c1");
        await stock("c2");
        await stock("c3", { ship_from_address: elsewhere, shipping_allowance_percentage_bps: 100 });
        await stock("c4", { seller_account_id: "acc_second" });
        await stock("c5");
        await stock("c6");
        await accepted(offer("c6", { ...batch, buyerAccountId: "acc_a_buyer", termsScheduleId: "terms_2" }));
        await accepted(offer("c1", { ...batch, termsAgreementId: "agr_1" }));
        await accepted(offer("c2", { ...batch, shippingAllowancePercentageBps: undefined }));
        await accepted(offer("c3", { ...batch, ...terms(12_345, 250, 30, null) }));
        await accepted(offer("c4", { ...batch, acceptanceBatchSize: 1, sellerAccountId: "acc_second" }));
        note("c-five", await probe());
        expect((await created()).map((order) => [order.sourceReferenceId, order.sellerAccountId])).toEqual([
          ["bat_1", "acc_second"],
        ]);
        await accepted(
          offer("c5", { ...batch, shippingDestinationSnapshot: { ...buyerAddress, line1: "9 Elm", city: "Troy" } }),
        );
        await drained("c-six");
        const grouped = await created();
        expect(
          grouped.map((order) => [order.buyerAccountId, order.sellerAccountId, ...order.lines.map((l) => l.listingId)]),
        ).toEqual([
          ["acc_a_buyer", "acc_seller", "lst_c6"],
          ["acc_buyer", "acc_seller", "lst_c1", "lst_c2"],
          ["acc_buyer", "acc_seller", "lst_c3"],
          ["acc_buyer", "acc_seller", "lst_c5"],
        ]);
        expect(new Set(grouped.map((order) => order.sourceReferenceId))).toEqual(new Set(["bat_1"]));
        await stock("c7");
        await stock("c8");
        await accepted(offer("c7", { acceptanceBatchId: "bat_2" }));
        await accepted(offer("c8", { acceptanceBatchId: "bat_2" }));
        await drained("c-unsized");
        expect(await ordered()).toEqual([
          ["bat_2", "20.89", 1],
          ["off_c8", "20.89", 1],
        ]);
        console.info("c: batches by buyer, address, seller and origin");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each orders the next offer.
        for (const id of ["g1", "g2"]) await stock(id);
        await accepted(offer("g1"));
        const before = await token(control);
        note("g-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "ordering-offer-acceptance-incumbent" });
        await accepted(offer("g2"));
        const handedBack = await token(control);
        note("g-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "ordering-offer-acceptance-native" });
        await ts();
        await parity();
        expect((await ordered()).map(([source]) => source)).toEqual(["off_g1", "off_g2"]);
        console.info("g: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Ordering as a wake context notifies as the incumbent
        // does, the capacity signal among it.
        await insert("ordering_seller_order_capacity_inputs", { seller_account_id: "acc_wake", max_open_orders: 1 });
        for (const id of ["w1", "w2"]) await stock(id, { seller_account_id: id === "w1" ? "acc_wake" : "acc_seller" });
        await accepted(offer("w1", { sellerAccountId: "acc_wake" }));
        await accepted(offer("w2"), { trace: { traceId: "0af7651916cd43dd8448eb211c80319c" } });
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const unplaced = (list: unknown[]) =>
          JSON.parse(
            JSON.stringify(list, (name, value: unknown) => (/position/iu.test(name) ? "at" : value)),
          ) as unknown[];
        const nativeWakes = unplaced(await drainWakes());
        await ts();
        expect(nativeWakes).toEqual(unplaced(await drainWakes()));
        note("w-types", JSON.stringify(nativeWakes.map((wake) => (wake as { payload: Data }).payload.eventTypes)));
        await parity();
        expect(await ordered()).toHaveLength(2);
        console.info("w: commit wakes");

        // A lost recovery marker replays every offer. Each finds its own row
        // at its own version, so neither side orders anything again.
        const kept = await outcome(native, started);
        expect((await replayed("h")).events).toEqual(kept.events);
        note("h-current", await probe({ step: "recover" }));
        note("h-after", await probe());
        // An operator's rebuild replays even a current group.
        note("h-rebuild", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect((await outcome(native, started)).events).toEqual(kept.events);
        note("h-rebuilt", await probe());
        console.info("h: replay and rebuild order nothing again");

        // Inputs still on their way: no listing and no item, then an item
        // behind the version accepted against, then a hold whose claim is
        // ahead of its stream. Each holds the pass until its input comes.
        await accepted(offer("d1", { inventoryItemVersion: 4 }));
        await waits("nothing yet");
        await listed("d1");
        await waits("no item");
        await stocked("d1", { last_stream_version: 3 });
        await waits("an older item");
        await both("UPDATE ordering_inventory_item_inputs SET last_stream_version=5 WHERE item_id='itm_d1'");
        await insert("ordering_inventory_pending_hold_claims", {
          hold_id: "hld_d1",
          item_id: "itm_d1",
          item_stream_version: 4,
        });
        await waits("a pending hold");
        await both("DELETE FROM ordering_inventory_pending_hold_claims");
        await drained("d-arrived");
        expect((await ordered()).map(([source]) => source)).toEqual(["off_d1"]);
        // A batch waits for a young miss, wherever it sorts.
        const young = { acceptanceBatchId: "bat_d2", acceptanceBatchSize: 2 };
        await stock("d2");
        await accepted(offer("d2", young));
        await accepted(offer("d3", young));
        await waits("a batch member");
        await stock("d3");
        await drained("d-batch");
        // One overdue fails at once, though the row before it could still wait.
        const overdue = { acceptanceBatchId: "bat_d4", acceptanceBatchSize: 2 };
        await stock("d9");
        await accepted(offer("d5", overdue), {}, 16);
        await accepted(offer("d4", overdue));
        await drained("d-overdue");
        expect(await blocked()).toEqual([["off_d4", 0]]);
        expect(await reasons("d")).toEqual(["d4: d5 is not available in Ordering."]);
        await stock("d4");
        await stock("d5");
        await retried("d-overdue-retry", "d4");
        expect((await ordered()).map(([source, , lines]) => [source, lines])).toEqual([
          ["bat_d2", 2],
          ["bat_d4", 2],
        ]);
        console.info("d: missing inputs wait a quarter of an hour, then quarantine");

        // Purchase limits count the buyer's earlier orders and live claims:
        // not a cancelled order, a released claim, a claim whose order is
        // already paged, this offer's own claim or another buyer's order. An
        // order before midnight counts for the account and not for the day.
        await stock("b1", { max_units_per_order: 2 });
        await accepted(offer("b1", { quantityRequested: 2 }));
        await accepted(offer("b1_over", { ...offerOf("b1"), quantityRequested: 3 }));
        await stock("b2", { max_units_per_day: 3 });
        await paged("ord_b2_today", "b2", 1);
        await paged("ord_b2_cancelled", "b2", 5, { status: "cancelled" });
        await paged("ord_b2_other", "b2", 5, { buyer_account_id: "acc_other" });
        await paged("ord_b2_old", "b2", 5, { created_at: "2026-11-01T00:00:00.000Z" });
        const claim = (id: string, listing: string, quantity: number, data: Data = {}) =>
          insert("ordering_listing_purchase_limit_claims", {
            claim_id: "clm_" + id,
            source_type: "cart-checkout",
            source_reference_id: "chk_" + id,
            buyer_account_id: "acc_buyer",
            listing_id: "lst_" + listing,
            quantity,
            ...data,
          });
        await claim("b2_live", "b2", 1);
        await claim("b2_released", "b2", 9, { status: "released" });
        await claim("b2_old", "b2", 9, { claimed_at: "2026-11-01T00:00:00.000Z" });
        await claim("b2_own", "b2", 9, { source_type: "offer-acceptance", source_reference_id: "off_b2" });
        await paged("ord_b2_claimed", "b2", 1, {
          source_type: "cart-checkout",
          source_reference_id: "chk_b2_paged",
          status: "delivered",
          created_at: "2026-11-01T00:00:00.000Z",
        });
        await claim("b2_paged", "b2", 9);
        await accepted(offer("b2"));
        await accepted(offer("b2_over", { ...offerOf("b2"), quantityRequested: 2 }));
        await stock("b3", { max_units_per_customer_account: 4 });
        await paged("ord_b3_old", "b3", 2, { created_at: "2026-11-01T00:00:00.000Z" });
        await claim("b3_old", "b3", 1, { claimed_at: "2026-11-01T00:00:00.000Z" });
        await accepted(offer("b3"));
        await accepted(offer("b3_over", { ...offerOf("b3"), quantityRequested: 2 }));
        // A seller at their Order Capacity: the second order signals it, and
        // the third is created over it without another signal.
        await insert("ordering_seller_order_capacity_inputs", { seller_account_id: "acc_busy", max_open_orders: 2 });
        for (const id of ["b4", "b5", "b6"]) {
          await stock(id, { seller_account_id: "acc_busy" });
          await accepted(offer(id, { sellerAccountId: "acc_busy" }));
        }
        // A seller recorded with no cap is claimed for without a signal.
        await insert("ordering_seller_order_capacity_inputs", { seller_account_id: "acc_free" });
        await stock("b7", { seller_account_id: "acc_free" });
        await accepted(offer("b7", { sellerAccountId: "acc_free" }));
        // Two orders of one batch against one free place: both are created, and
        // then another seller's batch of one under the same id.
        await insert("ordering_seller_order_capacity_inputs", { seller_account_id: "acc_tight", max_open_orders: 1 });
        const tight = { acceptanceBatchId: "bat_b8", acceptanceBatchSize: 2 };
        await stock("b8");
        await stock("b9", { seller_account_id: "acc_tight" });
        await stock("b10", { seller_account_id: "acc_tight", ship_from_address: elsewhere });
        await accepted(offer("b9", { ...tight, sellerAccountId: "acc_tight", buyerAccountId: "acc_z_buyer" }));
        await accepted(offer("b10", { ...tight, sellerAccountId: "acc_tight", buyerAccountId: "acc_z_buyer" }));
        await accepted(offer("b8", { ...tight, acceptanceBatchSize: 1 }));
        // The places Marketplace reserved before it accepted them.
        const unexpired = "2126-01-01T00:00:00.000Z";
        const place = (attempt: string, source: string, seller: string, expires = unexpired, key = "key") =>
          insert("ordering_offer_order_admissions", {
            attempt_id: attempt,
            source_id: source,
            order_key: key,
            seller_account_id: seller,
            status: "reserved",
            expires_at: expires,
          });
        await place("att_b4", "off_b4", "acc_busy");
        await place("att_b4_again", "off_b4", "acc_busy");
        await place("att_b5_expired", "off_b5", "acc_busy", at);
        await place("att_b7_no_cap", "off_b7", "acc_free");
        await place("att_b7_other_source", "off_b7_unaccepted", "acc_free");
        await place("att_b8", "bat_b8", "acc_tight", unexpired, "one");
        await place("att_b8", "bat_b8", "acc_tight", unexpired, "two");
        await place("att_b8_other_seller", "bat_b8", "acc_other");
        await place("att_other_source", "off_unaccepted", "acc_tight");
        await drained("b");
        for (const db of [native, inc]) {
          const { rows } = await db.query<{ attempt_id: string }>(
            "SELECT DISTINCT attempt_id FROM ordering_offer_order_admissions WHERE status='reserved' ORDER BY 1",
          );
          expect(rows.map((row) => row.attempt_id)).toEqual([
            "att_b7_other_source",
            "att_b8_other_seller",
            "att_other_source",
          ]);
        }
        note("b-blocked", JSON.stringify(await blocked()));
        expect((await ordered()).map(([source]) => source)).toEqual([
          "off_b1",
          "off_b2",
          "off_b3",
          "off_b4",
          "off_b5",
          "off_b6",
          "off_b7",
          "bat_b8",
          "bat_b8",
          "bat_b8",
        ]);
        expect(await reasons("b")).toEqual(
          ["b1", "b2", "b3"].map((id) => `${id}_over: ${id} no longer has enough reservable supply.`),
        );
        // The offers' orders count for a cart, which is refused beside them
        // until fewer than the limit are open.
        for (const db of [native, inc]) {
          const cart = async (seller: string) =>
            (await claimSellerOrderCapacity(db, [{ sellerAccountId: seller, orderIds: ["ord_cart_" + seller] }]))
              .rejectedSellerAccountIds;
          const signals = await db.query<{ stream_id: string }>(
            "SELECT stream_id FROM event_store_events WHERE event_type LIKE 'ordering.seller-capacity.%' ORDER BY 1",
          );
          expect(signals.rows.map((row) => row.stream_id.slice("ordering.seller-capacity-".length))).toEqual([
            "acc_busy",
            "acc_tight",
            "acc_wake",
          ]);
          for (const seller of ["acc_busy", "acc_tight", "acc_wake"]) expect(await cart(seller)).toEqual([seller]);
          const release = () =>
            db.query(
              `UPDATE ordering_seller_open_order_claims SET status='released',released_at=$1 WHERE order_id IN (
                SELECT order_id FROM ordering_seller_open_order_claims
                WHERE seller_account_id='acc_busy' AND status='claimed' ORDER BY claimed_at LIMIT 1)`,
              [at],
            );
          await release();
          expect(await cart("acc_busy")).toEqual(["acc_busy"]);
          await release();
          expect(await cart("acc_busy")).toEqual([]);
        }
        await parity();
        console.info("b: purchase limits, and orders over a seller's Order Capacity");

        // The ledger write after the appends fails: the row, the orders, the
        // claims and the checkpoint all roll back with it.
        await stock("j");
        await accepted(offer("j"));
        const unapplied = { left: await outcome(native, started), at: await checkpoint(native) };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await outcome(native, started)).toEqual(unapplied.left);
        expect((await checkpoint(native))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        await drained("j-again");
        expect((await ordered()).map(([source]) => source)).toEqual(["off_j"]);
        console.info("j: orders commit only with their ledger row");

        // What the reaction or its commands refuse, each on its own stream. A
        // later fact on the first one is deferred. e_ok keeps moving, and so does
        // an offer whose listing or stock has too little left: it is sold, and
        // Inventory decides when its order asks for the units.
        const refusals: [string, Data, Data?, Data?][] = [
          ["version_zero", { inventoryItemVersion: 0 }],
          ["version_text", { inventoryItemVersion: "3" }],
          ["version_null", { inventoryItemVersion: null }],
          ["options", { selectedOptions: null }],
          ["quantity", { quantityRequested: 0 }],
          ["price", { priceAmount: "0.00", sellerNetUnitAmount: "0.00" }],
          ["fee", { marketplaceSalesFeeUnitAmount: "1.61" }],
          ["fee_cap", { marketplaceSalesFeeCapAmount: "0.00" }],
          ["fee_over_price", { ...terms(100, 300, 500, null) }],
          ["fee_share", { marketplaceSalesFeePercentageBps: 10_001 }],
          ["allowance", { shippingAllowancePercentageBps: -1 }],
          ["terms", { termsResolvedAt: undefined }],
          ["evidence", { listingEvidenceSnapshot: undefined }],
          ["address", { shippingDestinationSnapshot: { ...buyerAddress, postalCode: " " } }],
          ["no_address", { shippingDestinationSnapshot: undefined }],
          ["own_listing", { buyerAccountId: "acc_seller" }],
          ["seller", { sellerAccountId: "acc_second" }],
          ["product", { productId: "cat_other::" }],
          ["too_many", { quantityRequested: 51 }],
          ["currency", {}, { price_currency_code: "EUR" }],
          ["unmeasured", {}, { product_measure_snapshot: null }],
          ["origin", {}, { ship_from_address: { ...sellerAddress, city: null } }],
          [
            "dimensions",
            {},
            {
              selected_options: [
                { dimensionId: "language", optionId: "en" },
                { dimensionId: " language", optionId: "ja" },
              ],
            },
          ],
          ["sold_out", {}, {}, { total_quantity: 0 }],
          ["held", {}],
          // The first reason that holds is the one named, and none is the
          // seller's Order Capacity, which acc_tight has passed.
          [
            "no_terms",
            { sellerAccountId: "acc_tight" },
            { seller_account_id: "acc_tight", terms_resolved_at: null, price_currency_code: "EUR", quantity_cap: 0 },
            { total_quantity: 0 },
          ],
          ["no_quantity", { sellerAccountId: "acc_tight" }, { seller_account_id: "acc_tight", quantity_cap: 0 }],
          ["unversioned", {}, { listing_stream_version: 0 }],
          ["other_item", {}, { inventory_item_id: "itm_nowhere", terms_resolved_at: null }],
          // An offer without stock does not refuse its batch.
          ["batch_a", { acceptanceBatchId: "bat_e", acceptanceBatchSize: 2 }, {}, { total_quantity: 0 }],
          ["batch_b", { acceptanceBatchId: "bat_e", acceptanceBatchSize: 2 }],
        ];
        for (const [id, data, listing, item] of refusals) {
          await stock("e_" + id, listing, item);
          await accepted(offer("e_" + id, data));
        }
        for (const [hold, status, quantity] of [
          ["hld_active", "active", 50],
          ["hld_released", "released", 9],
        ])
          await insert("ordering_inventory_hold_inputs", {
            hold_id: hold,
            item_id: status === "active" ? "itm_e_held" : "itm_e_ok",
            seller_account_id: "acc_seller",
            quantity,
            status,
            updated_at: at,
            last_stream_version: 1,
          });
        await accepted(offer("e_expired"), {}, 16);
        await accepted(offer("e_expired", { quantityRequested: 2 }));
        await stock("e_ok");
        await accepted(offer("e_ok", { quantityRequested: 50 }));
        await drained("e");
        const refused = (await blocked()).filter(([id]) => String(id).startsWith("off_e_"));
        note(
          "e-refused",
          JSON.stringify(refused.map(([id, deferred]) => `${String(id).slice(6)}:${String(deferred)}`)),
        );
        expect((await ordered()).map(([source, , lines]) => [source, lines])).toEqual([
          ["off_e_too_many", 1],
          ["off_e_sold_out", 1],
          ["off_e_held", 1],
          ["off_e_no_quantity", 1],
          ["bat_e", 1],
          ["bat_e", 1],
          ["off_e_ok", 1],
        ]);
        expect(await reasons("e_")).toEqual([
          "e_currency: e_currency is not priced in US dollars.",
          "e_no_terms: e_no_terms has no fee terms in Ordering.",
          "e_unversioned: e_unversioned is not available in Ordering.",
          "e_other_item: e_other_item is not available in Ordering.",
          "e_expired: e_expired is not available in Ordering.",
        ]);
        await retried("e-still", "e_currency");
        await both(
          "UPDATE ordering_market_listing_inputs SET price_currency_code='USD' WHERE listing_id='lst_e_currency'",
        );
        await retried("e-resolved", "e_currency");
        await retried("e-again", "e_currency");
        // The late listing arrives: a retry orders the expired acceptance and
        // the one deferred behind it.
        await stock("e_expired");
        await retried("e-expired", "e_expired");
        expect((await ordered()).map(([source]) => source)).toEqual([
          "off_e_currency",
          "off_e_expired",
          "off_e_expired",
        ]);
        console.info("e: refusals quarantine the same offers; a retry orders them");

        // Generated offers under a stored postage policy and stored shipping
        // rates, each the only one in force of three.
        const later = "2099-01-01T00:00:00.000Z";
        const long = "2026-01-01T00:00:00.000Z";
        const inForce = [
          ["past", long, at],
          ["current", at, null],
          ["future", later, null],
        ] as const;
        for (const [i, [id, from, until]] of inForce.entries()) {
          await insert("ordering_postage_policy_pages", {
            policy_id: "pop_" + id,
            label: id,
            status: "active",
            policy_version: "policy-" + id,
            payload: {
              ...defaultPostagePolicy,
              policyVersion: "policy-" + id,
              maxLetterUnits: 3 + i,
              maxLetterWeightOunces: 1.5 + i,
              maxLetterDeclaredValueAmount: 40 + i,
              signatureRequiredDeclaredValueAmount: 120 + i,
              signatureRequiredPhysicalFlags: ["metal"],
              insuranceRequiredDeclaredValueAmount: 300 + i,
            },
            effective_from: from,
            effective_until: until,
            created_by_user_id: "usr_operator",
            created_at: long,
            updated_at: long,
            activated_at: from,
          });
          await insert("platform_policy_documents", {
            document_id: "pol_" + id,
            policy_key: "ordering.shipping-rates",
            context_name: "ordering",
            schema_summary: "rates",
            status: "active",
            value: {
              letterAmount: amount(120 + i),
              standardParcelAmount: amount(455 + i),
              expeditedParcelAmount: amount(700 + i),
              priorityParcelAmount: amount(900 + i),
              parcelIncludedOunces: 6 + i,
              parcelAdditionalOunceAmount: amount(27 + i),
            },
            effective_from: from,
            effective_until: until,
            created_at: long,
            updated_at: long,
          });
        }
        const next = random(20261223);
        const pick = <T>(values: readonly T[]) => values[Math.floor(next() * values.length)]!;
        const chance = (share: number) => next() < share;
        const sellerOf = () => pick(["acc_seller", "acc_second", "acc_third"]);
        const generated = async (id: string, data: Data = {}, sellerId = sellerOf()) => {
          const flags = ["bendable", "rigid", "metal", "jumbo", "irregular"].filter(() => chance(0.2));
          const dimensions = ["language", "Condition", "printing-2", "printing_1"].filter(() => chance(0.5));
          await stock(
            id,
            {
              seller_account_id: sellerId,
              item_title: pick(["Card", " Card ", 'Pokémon "Card"', "カード"]),
              item_subtitle: pick([null, "Base", " "]),
              product_summary: pick([null, "Holo / NM"]),
              shipping_allowance_percentage_bps: pick([0, 500, 1_250, 10_000]),
              ship_from_address: pick([sellerAddress, elsewhere, { ...sellerAddress, line2: " " }]),
              selected_options: dimensions
                .map((dimensionId) => ({ dimensionId, optionId: pick(["a", " b", "c "]) }))
                .sort(() => next() - 0.5),
              graded_card: pick([
                null,
                {},
                { gradingCompany: "CGC", grade: "9.5" },
                { gradingCompany: "PSA", grade: 10, certificationNumber: null },
                { gradingCompany: " ", grade: "9" },
              ]),
              product_measure_snapshot: measure(id, {
                unitLengthInches: pick([3.5, 6.25, 13]),
                unitWidthInches: pick([2.5, 4.75]),
                unitHeightInches: pick([0.012, 0.07, 0.25, 1.5, 4]),
                unitWeightOunces: pick([0.064, 0.4, 1.1, 5.55, 24]),
                physicalFlags: flags,
                stackBehavior: pick(["stackable-thickness", "stackable-height", "non-stackable"]),
              }),
              max_units_per_order: chance(0.1) ? pick([1, 3]) : null,
            },
            { total_quantity: chance(0.05) ? 1 : 50 },
          );
          const price = (chance(0.05) ? 1 : 120) + Math.floor(next() ** 3 * 60_000);
          await accepted(
            offer(id, {
              ...terms(price, pick([0, 1, 250, 333, 999]), pick([0, 0, 30, 100]), pick([null, null, 50, 450])),
              buyerAccountId: pick(["acc_buyer", "acc_other"]),
              sellerAccountId: sellerId,
              quantityRequested: pick([1, 1, 1, 2, 3, 6]),
              shippingAllowancePercentageBps: pick([undefined, 0, 400, 500, 10_000]),
              termsScheduleId: pick([null, "terms_1", " terms_2 "]),
              termsAgreementId: pick([null, "agr_1", " "]),
              termsResolvedAt: pick(["2026-10-05T00:00:00.000Z", "2026-10-06T01:02:03.456Z"]),
              shippingDestinationSnapshot: pick([
                buyerAddress,
                { ...buyerAddress, state: chance(0.1) ? " " : " IL ", company: " Co " },
                { ...buyerAddress, country: "ca", company: " Co ", phone: "555" },
              ]),
              ...data,
            }),
          );
        };
        for (let i = 0; i < 60; i++) await generated("f" + i);
        for (let i = 0; i < 8; i++) {
          const size = 2 + Math.floor(next() * 4);
          const seller = sellerOf();
          for (let j = 0; j < size; j++)
            await generated(`f_batch${i}_${j}`, { acceptanceBatchId: "bat_f" + i, acceptanceBatchSize: size }, seller);
        }
        const already = (await blocked()).length;
        // A pass applies at most a hundred facts.
        for (let i = 0; ; i++) {
          const receipt = await probe();
          await ts();
          if (receipt.endsWith(" 0")) break;
          note("f-" + i, receipt);
        }
        await parity();
        const many = await created();
        note("f-orders", String(many.length));
        note("f-refused", String((await blocked()).length - already));
        note("f-batched", String(many.filter((order) => order.sourceReferenceId.startsWith("bat_f")).length));
        note(
          "f-postage",
          JSON.stringify([...new Set(many.map((order) => order.shippingBaseAmount))].sort().slice(0, 6)),
        );
        expect(JSON.stringify(many)).toContain("policy-current");
        console.info("f: generated offers under stored policies");

        // Checkout ends a Sell List sale with part of a batch accepted. Ordering's
        // reaction to that, the runner's other group, records how many offers the
        // sale accepted and orders the batch if that many are here. Whichever of
        // the end and the last acceptance comes last orders the batch; an offer
        // beyond the count is ordered alone.
        const endRun = (db = inc, c = otherControl) =>
          leased(
            c,
            "ordering-unfinished-offer-batch-incumbent",
            (ctx) => ended(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
            endedLease,
          ).then(
            () => "ran",
            (error: unknown) => (isTransientProjectionError(error) ? "waiting" : "failed"),
          );
        const end = () => probe({ group: "ended" });
        const endBoth = async (label: string) => {
          const incumbentRun = await endRun();
          const receipt = await end();
          expect(receipt.startsWith("applied ") ? "ran" : receipt, label).toBe(
            incumbentRun === "waiting" ? "page refused" : incumbentRun,
          );
          note(label, receipt);
          return parity();
        };
        const named = (batchId: unknown, offerIds: unknown): Data => ({
          lineId: "sll_1",
          references: { offerIds, unfinishedOfferBatchId: batchId },
        });
        const sale = (batchId: string, ids: string[], seller?: string) => {
          const offers = ids.map((id) => "off_" + id);
          return confirm(batchId, { lineOutcomes: [named(batchId, offers)] }, seller);
        };
        // A sale may be confirmed again, so its fact can arrive twice.
        const confirm = (stream: string, handoffSummary: unknown, seller = "acc_seller") =>
          createPostgresEventStore({ pool: source }).appendToStream({
            streamId: "checkout.sell-list-acc_seller_" + stream,
            expectedVersion: "any",
            context: {
              tenantId: "tnt_offer_acceptance_fixture",
              audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
            } as EventStoreContext,
            events: [
              {
                eventType: "checkout.sell-list.checkout-confirmed",
                payload: {
                  sellerAccountId: seller,
                  confirmationId: "conf_" + stream,
                  confirmedAt: started,
                  completedLineIds: [],
                  remainingLineQuantities: [{ lineId: "sll_1", quantity: 1 }],
                  handoffSummary: handoffSummary as JsonObject,
                },
              },
            ],
          });
        // The count the end recorded, the same on both targets.
        const counted = async (batchId: string, seller = "acc_seller") => {
          const read = async (db: PgQueryable) =>
            (
              await db.query<{ count: number }>(
                "SELECT offer_count AS count FROM ordering_ended_offer_batches WHERE acceptance_batch_id=$1",
                [seller + "/" + batchId],
              )
            ).rows.map((row) => row.count);
          const left = await read(native);
          expect(left).toEqual(await read(inc));
          return left;
        };
        const sources = async () => (await ordered()).map(([source, , lines]) => [source, lines]);
        // The native pass fails after it wrote its orders, before its fact is
        // recorded as applied: nothing it wrote stays.
        const failsCompletion = async (label: string, run: () => Promise<string> = probe) => {
          const before = await outcome(native, started);
          await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
          note(label, await run());
          expect(await outcome(native, started)).toEqual(before);
          await native.query(
            "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
          );
        };

        // Two of three accepted, the sale ends and orders them, the third arrives
        // later and is ordered alone, once its failed first pass rolled back.
        // The same end and a later version of the third order nothing again.
        const l1 = { acceptanceBatchId: "bat_l1", acceptanceBatchSize: 3 };
        for (const id of ["l1", "l2", "l3"]) await stock(id);
        await accepted(offer("l1", l1));
        await accepted(offer("l2", l1));
        await drained("l-two");
        expect(await created()).toEqual([]);
        await sale("bat_l1", ["l1", "l2"]);
        await endBoth("l-ended");
        expect(await sources()).toEqual([["bat_l1", 2]]);
        expect(await counted("bat_l1")).toEqual([2]);
        await accepted(offer("l3", l1));
        await failsCompletion("l-late-refused");
        await drained("l-late");
        expect(await sources()).toEqual([["off_l3", 1]]);
        await sale("bat_l1", ["l1", "l2"]);
        await endBoth("l-ended-again");
        // Once the order pages show its order.
        await paged("ord_l3", "l3", 1, ...fromOffer("l3"));
        await accepted(offer("l3", { ...l1, quantityRequested: 2 }));
        await drained("l-late-again");
        expect(await created()).toEqual([]);
        expect(await counted("bat_l1")).toEqual([2]);

        // The sale ends before Ordering has any offer of the batch: the end only
        // records its count. The last named acceptance orders the batch, and
        // one more is ordered alone.
        const l2 = { acceptanceBatchId: "bat_l2", acceptanceBatchSize: 3 };
        for (const id of ["l4", "l5", "l6"]) await stock(id);
        await sale("bat_l2", ["l4", "l5"]);
        await endBoth("l-early");
        expect(await created()).toEqual([]);
        expect(await counted("bat_l2")).toEqual([2]);
        await accepted(offer("l4", l2));
        await drained("l-early-one");
        expect(await created()).toEqual([]);
        await accepted(offer("l5", l2));
        await drained("l-early-last");
        expect(await sources()).toEqual([["bat_l2", 2]]);
        await accepted(offer("l6", l2));
        await drained("l-early-more");
        expect(await sources()).toEqual([["off_l6", 1]]);

        // The only offer the sale named is not in dollars, so the end counts
        // none and orders nothing. An offer of the batch in dollars is then
        // ordered alone.
        const l3 = { acceptanceBatchId: "bat_l3", acceptanceBatchSize: 2 };
        await accepted(offer("l7", { ...l3, priceCurrencyCode: "EUR" }));
        await drained("l-foreign");
        await sale("bat_l3", ["l7"]);
        await endBoth("l-none");
        expect(await created()).toEqual([]);
        expect(await counted("bat_l3")).toEqual([0]);
        await stock("l8");
        await accepted(offer("l8", l3));
        await drained("l-none-more");
        expect(await sources()).toEqual([["off_l8", 1]]);

        // One of two named accepted when the sale ends. The other completes the
        // batch: its first pass fails before it is recorded as applied and
        // keeps no order, the retry orders the batch once.
        const l4 = { acceptanceBatchId: "bat_l4", acceptanceBatchSize: 3 };
        for (const id of ["l9", "l10"]) await stock(id);
        await accepted(offer("l9", l4));
        await drained("l-half");
        await sale("bat_l4", ["l9", "l10"]);
        await endBoth("l-half-ended");
        expect(await created()).toEqual([]);
        await accepted(offer("l10", l4));
        await failsCompletion("l-completes-refused");
        await drained("l-completes");
        expect(await sources()).toEqual([["bat_l4", 2]]);

        // A batch whole before its sale's end: the end changes nothing.
        const l5 = { acceptanceBatchId: "bat_l5", acceptanceBatchSize: 2 };
        for (const id of ["l11", "l12"]) await stock(id);
        await accepted(offer("l11", l5));
        await accepted(offer("l12", l5));
        await drained("l-full");
        expect(await sources()).toEqual([["bat_l5", 2]]);
        await sale("bat_l5", ["l11"]);
        await endBoth("l-full-ended");
        expect(await created()).toEqual([]);
        expect(await counted("bat_l5")).toEqual([]);

        // An offer the sale did not name arrives before the one it did: the
        // first to arrive completes the batch, the last is ordered alone.
        const l6 = { acceptanceBatchId: "bat_l6", acceptanceBatchSize: 3 };
        for (const id of ["l13", "l14", "l15"]) await stock(id);
        await accepted(offer("l13", l6));
        await drained("l-named-one");
        await sale("bat_l6", ["l13", "l14"]);
        await endBoth("l-named-ended");
        await accepted(offer("l15", l6));
        await drained("l-unnamed-first");
        expect(await sources()).toEqual([["bat_l6", 2]]);
        await accepted(offer("l14", l6));
        await drained("l-named-last");
        expect(await sources()).toEqual([["off_l14", 1]]);

        // The end and the last acceptance wait on each other's batch lock. A
        // session holds the lock while both queue, in one order, then the other;
        // the incumbent's target sees the same two in the same order.
        const queued = async (count: number) => {
          for (let i = 0; i < 400; i++) {
            const { rows } = await pools.admin.query<{ n: number }>(
              "SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted",
            );
            if (rows[0]!.n >= count) return;
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          throw new Error("the batch lock was not awaited");
        };
        const race = async (batchId: string, first: () => Promise<string>, second: () => Promise<string>) => {
          const holder = await pools.admin.connect();
          try {
            await holder.query("BEGIN");
            await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
              "ordering.accepted-offer-batch:" + batchId,
            ]);
            const one = first();
            await queued(1);
            const two = second();
            await queued(2);
            await holder.query("COMMIT");
            return [await one, await two].join(",");
          } finally {
            holder.release();
          }
        };
        // The end holds the batch first and orders the two it has. The last
        // offer, recorded but not committed then, is ordered alone.
        const l7 = { acceptanceBatchId: "bat_l7", acceptanceBatchSize: 3 };
        for (const id of ["l16", "l17", "l18"]) await stock(id);
        await accepted(offer("l16", l7));
        await accepted(offer("l17", l7));
        await drained("l-end-first-two");
        await accepted(offer("l18", l7));
        await sale("bat_l7", ["l16", "l17"]);
        note("l-end-first-incumbent", await endRun());
        await ts();
        note("l-end-first", await race("bat_l7", end, probe));
        await parity();
        expect(await sources()).toEqual([
          ["bat_l7", 2],
          ["off_l18", 1],
        ]);
        // The last acceptance holds the batch first and finds it short; the end
        // then counts both and orders them.
        const l8 = { acceptanceBatchId: "bat_l8", acceptanceBatchSize: 3 };
        for (const id of ["l19", "l20"]) await stock(id);
        await accepted(offer("l19", l8));
        await drained("l-accept-first-one");
        await accepted(offer("l20", l8));
        await sale("bat_l8", ["l19", "l20"]);
        await ts();
        note("l-accept-first-incumbent", await endRun());
        note("l-accept-first", await race("bat_l8", probe, end));
        await parity();
        expect(await sources()).toEqual([["bat_l8", 2]]);
        expect(await counted("bat_l8")).toEqual([2]);
        console.info("l: a batch whose sale ended is ordered by whichever comes last");

        // One sale ends several batches: one that is here, one that is not, the
        // first again, and outcomes that name no batch or no offer.
        const l9 = { acceptanceBatchId: "bat_m1", acceptanceBatchSize: 3 };
        for (const id of ["m1", "m2", "m3"]) await stock(id);
        await accepted(offer("m1", l9), {
          trace: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" },
        });
        await accepted(offer("m2", { ...l9, buyerAccountId: "acc_a_buyer" }));
        await drained("m-two");
        await confirm("several", {
          lineOutcomes: [
            { lineId: "sll_0" },
            { lineId: "sll_1", references: null },
            named(undefined, ["off_m1"]),
            named("", ["off_m1"]),
            named("bat_m1", null),
            named("bat_m1", []),
            "text",
            7,
            named("bat_m1", ["off_m1", "off_m2", "off_m1"]),
            named("bat_m2", ["off_m3"]),
            named("bat_m1", ["off_m1"]),
          ],
        });
        await endBoth("m-several");
        expect(await sources()).toEqual([
          ["bat_m1", 1],
          ["bat_m1", 1],
        ]);
        expect(await counted("bat_m1")).toEqual([2]);
        expect(await counted("bat_m2")).toEqual([1]);
        await accepted(offer("m3", { acceptanceBatchId: "bat_m2", acceptanceBatchSize: 2 }));
        await drained("m-later");
        expect(await sources()).toEqual([["bat_m2", 1]]);

        // Sales that end no batch.
        for (const summary of [undefined, null, 7, "text", [], {}, { lineOutcomes: null }, { lineOutcomes: "text" }])
          await confirm("none", summary);
        await endBoth("m-none");
        expect(await created()).toEqual([]);

        // The end notifies as the incumbent does, a seller reaching their Order
        // Capacity among it, and is retried after it wrote its orders.
        await insert("ordering_seller_order_capacity_inputs", { seller_account_id: "acc_end", max_open_orders: 1 });
        await stock("m4", { seller_account_id: "acc_end" });
        await accepted(
          offer("m4", { acceptanceBatchId: "bat_m3", acceptanceBatchSize: 2, sellerAccountId: "acc_end" }),
        );
        await drained("m-one");
        await sale("bat_m3", ["m4"], "acc_end");
        await failsCompletion("m-refused", end);
        await drainWakes();
        note("m-wakes", await probe({ group: "ended", wakes: true }));
        const endWakes = unplaced(await drainWakes());
        await endRun();
        expect(endWakes).toEqual(unplaced(await drainWakes()));
        expect(endWakes).toHaveLength(2);
        await parity();
        expect(await sources()).toEqual([["bat_m3", 1]]);

        // Hand the end's leased checkpoint to the incumbent on the native target
        // and back; each orders the next batch.
        const partly = async (batchId: string, id: string, minutesAgo = 0) => {
          await accepted(offer(id, { acceptanceBatchId: batchId, acceptanceBatchSize: 2 }), {}, minutesAgo);
          await sale(batchId, [id]);
        };
        for (const id of ["m5", "m6"]) await stock(id);
        await partly("bat_m4", "m5");
        await drained("m-handed");
        const endBefore = await token(control, endedLease);
        note("m-incumbent", await endRun(native, control));
        expect(BigInt((await token(control, endedLease))!)).toBeGreaterThan(BigInt(endBefore!));
        await endRun();
        await partly("bat_m5", "m6");
        await drained("m-back");
        await endBoth("m-native");
        expect(await sources()).toEqual([
          ["bat_m4", 1],
          ["bat_m5", 1],
        ]);

        // A lost recovery marker replays every end. Each finds its batch ended,
        // so neither side orders anything again.
        const endKept = await outcome(native, started);
        expect((await replayed("n", true)).events).toEqual(endKept.events);
        note("n-current", await probe({ group: "ended", step: "recover" }));
        note(
          "n-rebuild",
          await recoverUntilSettled(probe, await probe({ group: "ended", step: "rebuild" }), { group: "ended" }),
        );
        expect((await outcome(native, started)).events).toEqual(endKept.events);
        console.info("n: replay and rebuild end and order nothing again");

        // The stock of a young offer may still come, so the end waits for it and
        // marks nothing until then.
        await partly("bat_m6", "m7");
        await drained("m-unstocked");
        await endBoth("m-waits");
        expect(await counted("bat_m6")).toEqual([]);
        await stock("m7");
        await endBoth("m-arrived");
        expect(await sources()).toEqual([["bat_m6", 1]]);

        // An overdue one blocks that seller's sales alone, until an operator
        // retries them.
        const endBlocked = async () =>
          (await quarantineDetail(native, endedKey)).blocked.map((b) => [
            String(b.stream_id).slice("checkout.sell-list-acc_seller_".length),
            b.deferred_event_count,
          ]);
        const endRetried = async (label: string, stream: string) => {
          const id = "checkout.sell-list-acc_seller_" + stream;
          note(label, await probe({ group: "ended", retry: id }));
          const { state } = await leased(
            otherControl,
            "ordering-offer-acceptance-incumbent",
            (ctx) => ended(inc, source).runner.retryBlockedStream(id, ctx),
            endedLease,
          );
          note(label + "-incumbent", String(state));
          await parity();
        };
        await partly("bat_m7", "m8", 16);
        await sale("bat_m7", ["m8"]);
        await stock("m9");
        await partly("bat_m8", "m9");
        await drained("m-overdue-offers");
        await endBoth("m-overdue");
        expect(await sources()).toEqual([["bat_m8", 1]]);
        expect(await endBlocked()).toEqual([["bat_m7", 1]]);
        expect(await counted("bat_m7")).toEqual([]);
        await endRetried("m-still", "bat_m7");
        await stock("m8");
        await endRetried("m-resolved", "bat_m7");
        expect(await sources()).toEqual([["bat_m7", 1]]);
        expect(await counted("bat_m7")).toEqual([1]);

        // An outcome that is null, or outcomes that are no list, throw on both,
        // and a batch named before it stays as it was. A seller past their Order
        // Capacity still gets the order.
        await stock("m10");
        await accepted(offer("m10", { acceptanceBatchId: "bat_m9", acceptanceBatchSize: 2 }));
        await stock("m11", { seller_account_id: "acc_end" });
        await accepted(
          offer("m11", { acceptanceBatchId: "bat_m10", acceptanceBatchSize: 2, sellerAccountId: "acc_end" }),
        );
        await drained("m-wrong-offers");
        await confirm("null", { lineOutcomes: [named("bat_m9", ["off_m10"]), null] });
        await confirm("number", { lineOutcomes: 7 });
        await confirm("object", { lineOutcomes: {} });
        await sale("bat_m10", ["m11"], "acc_end");
        await endBoth("m-wrong");
        // The one resolved above stays listed.
        expect(await endBlocked()).toEqual([
          ["bat_m7", 1],
          ["null", 0],
          ["number", 0],
          ["object", 0],
        ]);
        expect(await sources()).toEqual([["bat_m10", 1]]);
        expect(await counted("bat_m9")).toEqual([]);
        expect(await counted("bat_m10", "acc_end")).toEqual([1]);
        console.info("m: the end of a sale natively");

        // A batch counts its items' stock down offer by offer. One that finds too
        // little takes nothing and gets an order of its own, so the others keep
        // theirs. An order takes over the units claimed for its own offers, whatever
        // their source was then, and leaves those of the batch's other orders on the
        // same listing, and of an offer that was not accepted yet.
        const uneven = { acceptanceBatchId: "bat_u", acceptanceBatchSize: 6 };
        await stock("u1", {}, { total_quantity: 3 });
        await stock("u2", {}, { total_quantity: 0 });
        await stock("u3");
        await stock("u4");
        const taking = [
          ["u1a", "u1", { quantityRequested: 2 }],
          ["u1b", "u1", { quantityRequested: 2 }],
          ["u1c", "u1", {}],
          ["u2", "u2", {}],
          ["u3a", "u3", { quantityRequested: 4 }],
          ["u3b", "u3", { quantityRequested: 5, buyerAccountId: "acc_other" }],
        ] as const;
        const units = (attempt: string, source: string, listing: string, data: Data = {}) =>
          insert("ordering_listing_quantity_claims", {
            attempt_id: "att_" + attempt,
            claim_id: "off_" + attempt,
            listing_id: "lst_" + listing,
            source_id: source,
            seller_account_id: "acc_seller",
            units: 2,
            expires_at: "2126-01-01T00:00:00.000Z",
            ...data,
          });
        for (const [id, listing] of taking) await units(id, "bat_u", listing);
        await units("expired", "bat_u", "u1", { expires_at: at });
        await units("other_source", "bat_other", "u1");
        await units("other_seller", "bat_u", "u1", { seller_account_id: "acc_second" });
        await units("other_listing", "bat_u", "u4");
        await units("waiting", "bat_u", "u1");
        await units("u4", "bat_u4", "u4");
        for (const [id, listing, data] of taking)
          await accepted(offer(id, { ...uneven, ...offerOf(listing), listingEvidenceSnapshot: evidence(), ...data }));
        await accepted(offer("u4"));
        await drained("u");
        expect(
          (await created()).map((order) => [
            order.sourceReferenceId,
            order.buyerAccountId,
            ...order.lines.map((line) => `${line.listingId} ${String(line.quantity)}`),
          ]),
        ).toEqual([
          ["bat_u", "acc_buyer", "lst_u1 2", "lst_u1 1", "lst_u3 4"],
          ["bat_u", "acc_buyer", "lst_u1 2"],
          ["bat_u", "acc_buyer", "lst_u2 1"],
          ["bat_u", "acc_other", "lst_u3 5"],
          ["off_u4", "acc_buyer", "lst_u4 1"],
        ]);
        for (const db of [native, inc]) {
          const { rows } = await db.query<{ claim: string }>(
            `SELECT concat_ws(' ',listing_id,CASE WHEN claim_id LIKE 'ord%' THEN 'order' ELSE claim_id END,units) AS claim
               FROM ordering_listing_quantity_claims
               WHERE listing_id=ANY($1) AND expires_at>now()`,
            [["lst_u1", "lst_u2", "lst_u3", "lst_u4"]],
          );
          expect(rows.map((row) => row.claim).sort()).toEqual([
            "lst_u1 off_other_seller 2",
            "lst_u1 off_other_source 2",
            "lst_u1 off_waiting 2",
            "lst_u1 order 2",
            "lst_u1 order 3",
            "lst_u2 order 1",
            "lst_u3 order 4",
            "lst_u3 order 5",
            "lst_u4 off_other_listing 2",
            "lst_u4 order 1",
          ]);
        }
        console.info("u: stock counted down over a batch, and the units its orders take over");

        // One batch id used again. `pages` keeps Ordering's order pages up with
        // every fact; without it they show none of these orders. Each id below
        // is one offer, listed and stocked under it unless it says otherwise.
        const showOrders = async () => {
          for (const db of [native, inc])
            for (let done = 1; done > 0; ) done = (await orderPages(db).runOnce()).processed;
        };
        const passes = async (label: string, group: ProbeInput = {}) => {
          expect(await probe(group), label).toMatch(/^applied \d+ [1-9]\d*$/u);
          await (group.group === "ended" ? endRun() : ts());
          await parity();
        };
        const secondSeller = { sellerAccountId: "acc_second" };
        const reuse = async (prefix: string, pages: boolean) => {
          if (pages) await showOrders();
          const off = (id: string) => "off_" + prefix + id;
          const bat = (id: string) => "bat_" + prefix + id;
          type Use = readonly [id: string, batch: string, size: number, data?: Data];
          const accept = async (...uses: Use[]) => {
            for (const [id, batchId, size, data] of uses) {
              await accepted(
                offer(prefix + id, { acceptanceBatchId: bat(batchId), acceptanceBatchSize: size, ...data }),
              );
              if (!pages) continue;
              await passes(prefix + id);
              await showOrders();
            }
            if (!pages) await passes(prefix + uses[0]![0]);
          };
          const put = async (seller: string, ...ids: string[]) => {
            for (const id of ids) await stock(prefix + id, { seller_account_id: seller });
          };
          const ends = async (batchId: string, ids: string[], seller?: string) => {
            await sale(
              bat(batchId),
              ids.map((id) => prefix + id),
              seller,
            );
            await passes(prefix + batchId + " ended", { group: "ended" });
            if (pages) await showOrders();
          };

          // A batch of one used three times.
          await put("acc_seller", "a1", "a2", "a3");
          await accept(["a1", "a", 1], ["a2", "a", 1], ["a3", "a", 1]);
          expect(await sources()).toEqual([
            [bat("a"), 1],
            [off("a2"), 1],
            [off("a3"), 1],
          ]);
          // An offer added to a complete batch.
          await put("acc_seller", "b1", "b2", "b3");
          await accept(["b1", "b", 2], ["b2", "b", 2], ["b3", "b", 2]);
          expect(await sources()).toEqual([
            [bat("b"), 2],
            [off("b3"), 1],
          ]);
          // Two sizes.
          await put("acc_seller", "c1", "c2", "c3");
          await accept(["c1", "c", 2], ["c2", "c", 1], ["c3", "c", 2]);
          expect(await sources()).toEqual([
            [bat("c"), 1],
            [bat("c"), 2],
          ]);
          // Two sellers.
          await put("acc_seller", "d1", "d3");
          await put("acc_second", "d2", "d4");
          await accept(["d1", "d", 2], ["d2", "d", 2, secondSeller], ["d3", "d", 2], ["d4", "d", 2, secondSeller]);
          expect((await created()).map((order) => [order.sellerAccountId, order.lines.length])).toEqual([
            ["acc_seller", 2],
            ["acc_second", 2],
          ]);
          // A single offer, then a batch whose sale ends with two of three.
          await put("acc_seller", "e1", "e2", "e3", "e4");
          await accept(["e1", "e", 1], ["e2", "e", 3], ["e3", "e", 3]);
          await ends("e", ["e2", "e3"]);
          await accept(["e4", "e", 3]);
          expect(await sources()).toEqual([
            [bat("e"), 1],
            [bat("e"), 2],
            [off("e4"), 1],
          ]);
          // The same when the sale ends before its offers arrive.
          await put("acc_seller", "f1", "f2", "f3");
          await accept(["f1", "f", 1]);
          await ends("f", ["f2", "f3"]);
          await accept(["f2", "f", 3], ["f3", "f", 3]);
          expect(await sources()).toEqual([
            [bat("f"), 1],
            [bat("f"), 2],
          ]);
          // An end orders each size that holds as many offers as it counted, by its first offer id and
          // not by which offer was recorded first.
          await put("acc_seller", "g1", "g2", "g3", "g4", "g5");
          await accept(["g2", "g", 3], ["g1", "g", 4], ["g3", "g", 5], ["g4", "g", 3], ["g5", "g", 4]);
          await ends("g", ["g1", "g5"]);
          expect(
            (await created()).map((order) => [order.sourceReferenceId, ...order.lines.map((line) => line.listingId)]),
          ).toEqual([
            [bat("g"), `lst_${prefix}g1`, `lst_${prefix}g5`],
            [bat("g"), `lst_${prefix}g2`, `lst_${prefix}g4`],
          ]);
          // Another seller ends the id first and names an offer that is not
          // theirs. The first seller's batch waits for its own end.
          await put("acc_seller", "h1", "h3", "h4");
          await put("acc_second", "h2");
          await accept(["h1", "h", 3], ["h2", "h", 2, secondSeller]);
          await ends("h", ["h2", "h1"], "acc_second");
          expect(await counted(bat("h"), "acc_second")).toEqual([2]);
          await accept(["h3", "h", 3]);
          expect(await created()).toEqual([]);
          await ends("h", ["h1", "h3"]);
          await accept(["h4", "h", 3]);
          expect(await sources()).toEqual([
            [bat("h"), 2],
            [off("h4"), 1],
          ]);
          // An offer whose id another seller used for a batch.
          await put("acc_seller", "i1");
          await put("acc_second", "i2");
          await accept(
            ["i2", "i", 1, { ...secondSeller, acceptanceBatchId: off("i1") }],
            ["i1", "i", 1, { acceptanceBatchId: null, acceptanceBatchSize: null }],
          );
          expect(await sources()).toEqual([
            [off("i1"), 1],
            [off("i1"), 1],
          ]);
          return { accept, put, ends, off, bat };
        };
        await reuse("r", false);
        console.info("r: a batch id used again, the order pages behind");

        const { accept, put, ends, off, bat } = await reuse("s", true);
        type Use = Parameters<typeof accept>[number];
        // Facts that arrive again as if Ordering had never recorded them.
        const again = async (...uses: Use[]) => {
          await both("DELETE FROM ordering_offer_acceptance_inputs WHERE offer_id=ANY($1)", [
            uses.map(([id]) => off(id)),
          ]);
          await accept(...uses);
        };
        // One buyer's offers on one listing under one id: a single one, then a
        // pair, and the pair first. The moment of its evidence says whose order
        // a page shows.
        const on = (id: string, minute: number) => ({
          ...offerOf("s" + id),
          listingEvidenceSnapshot: evidence(minute),
        });
        await put("acc_seller", "j1", "k1");
        const lone: Use = ["j1", "j", 1];
        const pair: Use[] = [
          ["j2", "j", 2, on("j1", 1)],
          ["j3", "j", 2, on("j1", 2)],
        ];
        await accept(lone, pair[0]!);
        await again(lone);
        expect(await sources()).toEqual([[bat("j"), 1]]);
        await accept(pair[1]!);
        expect(await sources()).toEqual([[bat("j"), 2]]);
        await again(lone);
        await again(...pair);
        expect(await created()).toEqual([]);
        const firstPair: Use[] = [
          ["k1", "k", 2],
          ["k2", "k", 2, on("k1", 1)],
        ];
        const loneLater: Use = ["k3", "k", 1, on("k1", 2)];
        await accept(...firstPair);
        await both("DELETE FROM ordering_offer_acceptance_inputs WHERE offer_id=ANY($1)", [[off("k1"), off("k2")]]);
        await accept(loneLater);
        expect(await sources()).toEqual([
          [bat("k"), 2],
          [bat("k"), 1],
        ]);
        await again(...firstPair);
        await again(loneLater);
        expect(await created()).toEqual([]);
        // Without that moment an offer is never taken for ordered.
        await put("acc_seller", "l1");
        const timeless: Use = ["l1", "l", 1, { listingEvidenceSnapshot: { ...evidence(), createdAt: null } }];
        await accept(timeless);
        await again(timeless);
        expect(await sources()).toEqual([
          [bat("l"), 1],
          [bat("l"), 1],
        ]);
        // The row of an end is gone: neither the end, given again, nor the offer
        // that completes the size orders what the pages show.
        await put("acc_seller", "m1", "m2", "m3");
        await accept(["m1", "m", 3], ["m2", "m", 3]);
        await ends("m", ["m1", "m2"]);
        expect(await sources()).toEqual([[bat("m"), 2]]);
        const forget = () =>
          both("DELETE FROM ordering_ended_offer_batches WHERE acceptance_batch_id=$1", ["acc_seller/" + bat("m")]);
        await forget();
        await ends("m", ["m1", "m2"]);
        expect(await created()).toEqual([]);
        await forget();
        await accept(["m3", "m", 3]);
        expect(
          (await created()).map((order) => [order.sourceReferenceId, ...order.lines.map((line) => line.listingId)]),
        ).toEqual([[bat("m"), "lst_sm3"]]);
        console.info("s: a batch id used again, the order pages current");

        // A lost recovery marker with blocked streams: both replay, order
        // nothing again and complete no rebuild.
        const reused = (await outcome(native, started)).events;
        expect((await replayed("k")).events).toEqual(reused);
        expect((await replayed("o", true)).events).toEqual(reused);
        console.info("k, o: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 8 8",
        "a-outputs=[[1,2],[],[],[3,4],[5,6],[],[7,8],[9,10]]",
        "c-five=applied 13 5",
        "c-six=applied 14 1",
        "c-unsized=applied 16 2",
        "g-incumbent=1",
        "g-native=applied 18 1",
        "w=applied 20 2",
        'w-types=[["ordering.seller-capacity.reached"],["ordering.order.created","ordering.order.line-item-amounts-published"],["ordering.order.created","ordering.order.line-item-amounts-published"]]',
        "h-steps=reset,completed",
        "h-incumbent=completed",
        'h-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "h-current=current",
        "h-after=applied 20 0",
        "h-rebuild=reset,completed",
        "h-rebuilt=applied 20 0",
        "d-arrived=applied 21 1",
        "d-batch=applied 23 1",
        "d-overdue=applied 25 2",
        "d-overdue-retry=resolved",
        "d-overdue-retry-incumbent=resolved",
        "b=applied 38 13",
        'b-blocked=[["off_b1_over",0],["off_b2_over",0],["off_b3_over",0],["off_d4",0]]',
        "j-refused=page refused",
        "j-again=applied 39 1",
        "e=applied 73 34",
        'e-refused=["address:0","allowance:0","currency:0","dimensions:0","evidence:0","expired:1","fee:0","fee_cap:0","fee_over_price:0","fee_share:0","no_address:0","no_terms:0","options:0","origin:0","other_item:0","own_listing:0","price:0","product:0","quantity:0","seller:0","terms:0","unmeasured:0","unversioned:0","version_null:0","version_text:0","version_zero:0"]',
        "e-still=still blocked",
        "e-still-incumbent=still-blocked",
        "e-resolved=resolved",
        "e-resolved-incumbent=resolved",
        "e-again=already resolved",
        "e-again-incumbent=already-resolved",
        "e-expired=resolved",
        "e-expired-incumbent=resolved",
        "f-0=applied 157 84",
        "f-orders=68",
        "f-refused=9",
        "f-batched=14",
        'f-postage=["1.21","12.68","16.60","23.32","4.56","4.84"]',
        "l-two=applied 159 2",
        "l-ended=applied 160 1",
        "l-late-refused=page refused",
        "l-late=applied 161 1",
        "l-ended-again=applied 162 1",
        "l-late-again=applied 163 1",
        "l-early=applied 164 1",
        "l-early-one=applied 165 1",
        "l-early-last=applied 166 1",
        "l-early-more=applied 167 1",
        "l-foreign=applied 168 1",
        "l-none=applied 169 1",
        "l-none-more=applied 170 1",
        "l-half=applied 171 1",
        "l-half-ended=applied 172 1",
        "l-completes-refused=page refused",
        "l-completes=applied 173 1",
        "l-full=applied 175 2",
        "l-full-ended=applied 176 1",
        "l-named-one=applied 177 1",
        "l-named-ended=applied 178 1",
        "l-unnamed-first=applied 179 1",
        "l-named-last=applied 180 1",
        "l-end-first-two=applied 182 2",
        "l-end-first-incumbent=ran",
        "l-end-first=applied 184 1,applied 184 1",
        "l-accept-first-one=applied 185 1",
        "l-accept-first-incumbent=ran",
        "l-accept-first=applied 187 1,applied 187 1",
        "m-two=applied 189 2",
        "m-several=applied 190 1",
        "m-later=applied 191 1",
        "m-none=applied 199 8",
        "m-one=applied 200 1",
        "m-refused=page refused",
        "m-wakes=applied 201 1",
        "m-handed=applied 203 1",
        "m-incumbent=ran",
        "m-back=applied 205 1",
        "m-native=applied 205 1",
        "n-steps=reset,completed",
        "n-incumbent=completed",
        'n-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "n-current=current",
        "n-rebuild=reset,completed",
        "m-unstocked=applied 207 1",
        "m-waits=page refused",
        "m-arrived=applied 207 1",
        "m-overdue-offers=applied 212 2",
        "m-overdue=applied 212 3",
        "m-still=still blocked",
        "m-still-incumbent=still-blocked",
        "m-resolved=resolved",
        "m-resolved-incumbent=resolved",
        "m-wrong-offers=applied 214 2",
        "m-wrong=applied 218 4",
        "u=applied 225 7",
        "k-steps=reset,recovery stalled",
        "k-incumbent=Projection group 'ordering.ordering-marketplace-offer-acceptance' cannot complete rebuild with blocked streams.",
        'k-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        "o-steps=reset,recovery stalled",
        "o-incumbent=Projection group 'ordering.ordering-unfinished-offer-batch' cannot complete rebuild with blocked streams.",
        'o-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);
