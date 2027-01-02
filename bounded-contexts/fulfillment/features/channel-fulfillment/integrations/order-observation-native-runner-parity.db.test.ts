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
import type { ChannelOrderFulfillmentAcceptedPayload } from "@chase-sets/event-core/public-event-payloads";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { defaultPostagePolicy, type PostagePolicy, type ProductMeasureSnapshot } from "@chase-sets/product-measures";
import { module as fulfillment } from "../../../index";
import { channelFulfillmentRecordId } from "../domain/record";
import { accepted, acceptedInParts, largeObservation, unlinkedLine } from "../tests/fixtures";

const name = "fulfillment_order_observation_runner_parity";
const projectionName = "fulfillment-channel-observation-subscription";
const key = projectionName + ":channels:v1";
const leaseName = "projection-group:fulfillment." + projectionName;
const ACCEPTED = "channels.order-fulfillment-observation.accepted";
const ACCEPTED_PART = "channels.order-fulfillment-observation.accepted-part";
const STATUS_CHANGED = "channels.order-fulfillment-observation.status-changed";
const eventTypes = [ACCEPTED, ACCEPTED_PART, STATUS_CHANGED];
const channel = "platform_event_store_commits";
const roles = [
  "fulfillment_order_observation_source_reader",
  "fulfillment_order_observation_target_writer",
  "fulfillment_order_observation_lease_writer",
  "fulfillment_order_observation_ordering_reader",
  "fulfillment_order_observation_catalog_reader",
  "fulfillment_order_observation_inventory_reader",
] as const;
const schemas = [
  "fulfillment_order_observation_events",
  "fulfillment_order_observation_native",
  "fulfillment_order_observation_control",
  "fulfillment_order_observation_ordering",
  "fulfillment_order_observation_catalog",
  "fulfillment_order_observation_inventory",
  "fulfillment_order_observation_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.FULFILLMENT_ORDER_OBSERVATION_RUNNER_URL,
    marker = process.env.FULFILLMENT_ORDER_OBSERVATION_RUNNER_MARKER,
    binary = process.env.FULFILLMENT_ORDER_OBSERVATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.FULFILLMENT_ORDER_OBSERVATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/fulfillment_order_observation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/fulfillment_order_observation_runner_parity$/u.test(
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
    throw new Error("invalid fulfillment order observation runner fixture");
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

/**
 * A pool for each database a deployment has. Their schemas share one here, and Fulfillment reads the other contexts
 * inside its own transaction.
 */
const databases = ["source", "admin", "control", "ordering", "catalog", "inventory"] as const;
type Pools = Readonly<Record<(typeof databases)[number], PgTransactionalPool>>;

async function setup(raw: Pools, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw.admin, async (db) => {
    expect(
      (
        await db.query(
          `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
          [name, "fulfillment-order-observation-runner-parity:" + marker, roles, major],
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
  // The incumbent's target and control plane, the last two, are never used within the native side's.
  const owners = [...databases, "admin", "control"] as const;
  const pools = schemas.map((schema, i) => schemaPool(raw[owners[i]!], schema));
  const [source, native, control, ordering, catalog, inventory, inc, otherControl] = pools as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  // The columns the package plan reads of the other contexts' own tables.
  await ordering.query(`CREATE TABLE ordering_postage_policy_pages (policy_id text PRIMARY KEY,status text NOT NULL,
        payload jsonb NOT NULL,effective_from timestamptz NOT NULL,effective_until timestamptz,activated_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now());
        GRANT SELECT ON ordering_postage_policy_pages TO fulfillment_order_observation_ordering_reader`);
  await catalog.query(`CREATE TABLE catalog_item_product_measures (catalog_item_id text PRIMARY KEY,
        measures jsonb NOT NULL,products jsonb NOT NULL);
        GRANT SELECT ON catalog_item_product_measures TO fulfillment_order_observation_catalog_reader`);
  await inventory.query(`CREATE TABLE inventory_storage_locations (storage_location_id text PRIMARY KEY,
        account_id text NOT NULL,name text NOT NULL,ship_from_code text NOT NULL,ship_from_address jsonb);
        GRANT SELECT ON inventory_storage_locations TO fulfillment_order_observation_inventory_reader`);
  // Fulfillment's full schema, its event store among it: the handler reads and
  // appends to record streams there, and writes the record's row.
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(fulfillment));
    // Bootstrap adds the pick summary through a migration.
    await target.query(
      "ALTER TABLE fulfillment_channel_fulfillment_record_tenant_resolutions ADD COLUMN IF NOT EXISTS pick_summary jsonb",
    );
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO fulfillment_order_observation_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO fulfillment_order_observation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO fulfillment_order_observation_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO fulfillment_order_observation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO fulfillment_order_observation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO fulfillment_order_observation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO fulfillment_order_observation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON fulfillment_channel_fulfillment_record_tenant_resolutions TO fulfillment_order_observation_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO fulfillment_order_observation_lease_writer",
  );
  return { source, native, control, ordering, catalog, inventory, inc, otherControl, passwords };
}

/** The worker's ports, with the statements of the three contexts' own reads. */
function planPorts(
  ordering: PgQueryable,
  catalog: PgQueryable,
  inventory: PgQueryable,
): NonNullable<Parameters<NonNullable<typeof fulfillment.createServices>>[1]> {
  return {
    async postagePolicyResolver() {
      const { rows } = await ordering.query<{ payload: PostagePolicy | null }>(
        `SELECT payload FROM ordering_postage_policy_pages WHERE status = 'active' AND effective_from <= $1
          AND (effective_until IS NULL OR effective_until > $1)
          ORDER BY activated_at DESC NULLS LAST, updated_at DESC LIMIT 1`,
        [new Date().toISOString()],
      );
      return rows[0]?.payload ?? defaultPostagePolicy;
    },
    async productMeasureResolver(productIds) {
      if (!productIds.length) return [];
      const { rows } = await catalog.query<{ product_id: string; measure_snapshot: ProductMeasureSnapshot | null }>(
        `SELECT requested.product_id,
                CASE WHEN jsonb_typeof(shared.measure) = 'object'
                     THEN shared.measure
                       || jsonb_build_object('productId', requested.product_id, 'selectedOptions', listed.product -> 1)
                     ELSE nullif(shared.measure, 'null'::jsonb)
                END AS measure_snapshot
         FROM (SELECT DISTINCT unnest($1::text[]) AS product_id) AS requested
         JOIN catalog_item_product_measures AS kept
           ON kept.catalog_item_id = split_part(requested.product_id, '::', 1)
         CROSS JOIN LATERAL (SELECT kept.products -> requested.product_id AS product OFFSET 0) AS listed
         CROSS JOIN LATERAL (SELECT kept.measures -> (listed.product ->> 0)::int AS measure OFFSET 0) AS shared
         WHERE listed.product IS NOT NULL`,
        [productIds],
      );
      return rows;
    },
    async storageLocationShipFromResolver(id, account) {
      const { rows } = await inventory.query<{
        ship_from_address: AddressSnapshot;
        name: string;
        ship_from_code: string;
      }>(
        `SELECT * FROM inventory_storage_locations WHERE storage_location_id = $1${account ? " AND account_id = $2" : ""}`,
        account ? [id, account] : [id],
      );
      return rows[0] ?? null;
    },
  };
}

// The worker builds the projection from Fulfillment's manifest and its channel
// order runtime; the runner reads its source from a separate schema here so
// the native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool, ports: ReturnType<typeof planPorts>) {
  const services = fulfillment.createServices(createProjectionAwarePool(target), ports);
  const matches = fulfillment.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "fulfillment.channel-observation-subscription",
    handlerKind: "projection",
    sourceContextName: "channels",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("fulfillment", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "fulfillment",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...fulfillment,
          eventSubscriptions: fulfillment.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          eventReactions: [],
          projectionGroups: fulfillment.projectionGroups?.filter((g) => g.projectionName === projectionName),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the fulfillment order observation lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='channels' AND subscription_version=1`,
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events, in the order of their positions, but the
// ids, times and positions, which are the appender's own: an id must have the
// store's shape and an event one time. A rolled back page spends positions, and
// the incumbent's pages hold more facts.
async function events(db: PgQueryable) {
  return (
    await db.query<{ stream_id: string; event_type: string; payload: string; trace_id: string | null }>(
      `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload::text AS payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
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
// The channel record rows, written in the append's own transaction.
async function records(db: PgQueryable) {
  return (
    await db.query(
      "SELECT to_jsonb(r)::text AS row FROM fulfillment_channel_fulfillment_record_tenant_resolutions r ORDER BY channel_fulfillment_record_id",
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
      [projectionName],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true; unbound?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "fulfillment-order-observation-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [source, target, control, ordering, catalog, inventory] = roles.map((role, i) => {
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
      const probe = async ({ unbound, ...input }: ProbeInput = {}) => {
        const further = unbound ? {} : { ordering, catalog, inventory };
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
        proc.stdin.end(JSON.stringify({ source, target, control, ...further, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("fulfillment order observation runner exited without receipt");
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
  "records the orders a channel reports natively with the incumbent's appended events, record rows, package plans, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing fulfillment order observation fixture");
    const url = config.url.href;
    const pools = createMultiContextTestPools({
      source: url,
      admin: url,
      control: url,
      ordering: url,
      catalog: url,
      inventory: url,
    });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools, config.marker, config.major);
      const { source, native, control, ordering, catalog, inventory, inc, otherControl } = fixture;
      const ports = planPorts(ordering, catalog, inventory);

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

      const channels = createPostgresEventStore({ pool: source });
      const targets = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = (account = accepted.accountId, extra: object = {}) =>
        ({
          tenantId: "tnt_1",
          audit: { performedByUserId: "usr_connector", forAccountId: account },
          ...extra,
        }) as EventStoreContext;
      const order = (id: string) => ({
        accountId: accepted.accountId,
        connectionId: "con_1",
        providerKey: "tcgplayer",
        externalOrderReference: id,
      });
      const observations = (id: string) => "channels.order-fulfillment-observation-" + id;
      const recordStream = (id: string) =>
        "fulfillment.channel-fulfillment-record-" + channelFulfillmentRecordId(order(id));
      type Reported = Readonly<{ eventType: string; payload: JsonObject }>;
      const append = async (stream: string, reported: readonly Reported[], eventContext = context()) => {
        await channels.appendToStream({
          streamId: observations(stream),
          expectedVersion: "any",
          context: eventContext,
          events: reported,
        });
      };
      const appendFact = (stream: string, eventType: string, payload: object, eventContext?: EventStoreContext) =>
        append(stream, [{ eventType, payload: payload as JsonObject }], eventContext);
      const accept = (id: string, data: object = {}, stream = id, eventContext?: EventStoreContext) =>
        appendFact(stream, ACCEPTED, { ...accepted, ...order(id), ...data }, eventContext);
      const report = (id: string, status: string, data: object = {}, stream = id, eventContext?: EventStoreContext) =>
        appendFact(stream, STATUS_CHANGED, { ...order(id), status, ...data }, eventContext);
      // A Product's id as Catalog makes it: its item's id, "::" and the options it selects.
      const option = { dimensionId: "dim_condition", optionId: "opt_nm" };
      const productOf = (name: string) => `ci_${name}::${option.dimensionId}:${option.optionId}`;
      const line = (name: string, quantity: number, data: object = {}) => ({
        ...accepted.lines[0]!,
        catalogItemId: "ci_" + name,
        productId: productOf(name),
        quantity,
        ...data,
      });
      // The same stored fact on an order's record of both targets.
      const stored = async (id: string, type: string, payload: object = {}) => {
        for (const store of targets)
          await store.appendToStream({
            streamId: recordStream(id),
            expectedVersion: "any",
            context: context(),
            events: [{ eventType: "fulfillment.channel-fulfillment-record." + type, payload: payload as JsonObject }],
          });
      };
      const policy = async (id: string, payload: object | null, from = "2026-01-01", until: string | null = null) => {
        await ordering.query(
          `INSERT INTO ordering_postage_policy_pages (policy_id,status,payload,effective_from,effective_until,activated_at)
            VALUES ($1,'active',$2::jsonb,$3,$4,now())`,
          [id, JSON.stringify(payload), from, until],
        );
      };
      const noPolicy = () => ordering.query("DELETE FROM ordering_postage_policy_pages");
      // A product's item has one row: its measures without a product's own id and selected options, and each
      // product with the place of its measure and its options.
      const measure = (name: string, data: object | null) =>
        catalog.query("INSERT INTO catalog_item_product_measures VALUES ($1,$2::jsonb,$3::jsonb)", [
          "ci_" + name,
          JSON.stringify([
            data && {
              catalogItemId: "ci_" + name,
              unitLengthInches: 3.5,
              unitWidthInches: 2.5,
              unitHeightInches: 0.012,
              unitWeightOunces: 0.07,
              stackBehavior: "stackable",
              physicalFlags: ["bendable"],
              measureVersion: "m-" + name,
              ...data,
            },
          ]),
          JSON.stringify({ [productOf(name)]: [0, [option]] }),
        ]);
      const location = (id: string, account: string, address: object | null) =>
        inventory.query("INSERT INTO inventory_storage_locations VALUES ($1,$2,'Shelf','A1',$3::jsonb)", [
          id,
          account,
          address && JSON.stringify(address),
        ]);
      const ts = (db = inc, c = otherControl, owner = "fulfillment-order-observation-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source, ports).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "fulfillment-order-observation-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source, ports).group, ctx),
        );
      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await records(native)).toEqual(await records(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const all = new Set<string>();
      const named = (stream: string) => [...all].find((id) => recordStream(id) === stream) ?? "unnamed";
      // The facts on the orders' records so far: order, fact and version.
      const recorded = async (...ids: string[]) => {
        for (const id of ids) all.add(id);
        return (await events(native))
          .filter((event) => ids.includes(named(event.stream_id)))
          .map((event) => {
            const { stream_version: version } = event as unknown as { stream_version: string };
            return `${named(event.stream_id)} ${event.event_type.split(".").at(-1)} ${version}`;
          });
      };
      const created = async (id: string) => {
        const event = (await events(native)).find(
          (found) => found.stream_id === recordStream(id) && found.event_type.endsWith(".created"),
        );
        return JSON.parse(event!.payload) as {
          packagePlan: {
            packages: { mailpieceClass: string }[];
            postagePolicySnapshot: Record<string, unknown>;
          };
          exceptions: string[];
        };
      };
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const settledSteps = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        for (let i = 0; i < 20 && !settledSteps.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        await measure("card", {});
        await measure("slab", {
          unitLengthInches: 5.41,
          unitWidthInches: 3.3,
          unitHeightInches: 0.31,
          unitWeightOunces: 2.345,
          stackBehavior: "non-stackable",
          physicalFlags: ["rigid"],
        });
        await measure("metal", { unitWeightOunces: 1.005, physicalFlags: ["metal", "bendable"] });
        await measure("json-null", null);
        // A row that a publication without products emptied: it has no product, so it reads as no row.
        await catalog.query("INSERT INTO catalog_item_product_measures VALUES ('ci_emptied','[]','{}')");
        await location("loc_1", accepted.accountId, { ...accepted.shipTo, line1: "9 Shelf Ave" });
        await location("loc_2", "acc_other", accepted.shipTo);
        await location("loc_3", accepted.accountId, { ...accepted.shipTo, line2: "Rear", nested: { at: 1e21 } });
        await location("loc_4", accepted.accountId, null);
        // Each package plan: a letter; a signed and insured parcel of two
        // origins; more cards than a letter holds; an order the channel wants
        // tracked and whose address it keeps; numbers JavaScript renders its own
        // way; what has no measure or address of the seller's.
        const trace = {
          trace: {
            traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
            spanId: "00f067aa0ba902b7",
            parentSpanId: "b7ad6b7169203331",
            traceState: "vendor=1",
          },
        };
        const small = { productAmount: "12.50", lines: [line("card", 2)] };
        await accept("letter", small, undefined, context(undefined, trace));
        await accept("signed", {
          shippingOption: "priority",
          productAmount: "612.375",
          lines: [line("slab", 2), line("card", 3, { storageLocationId: "loc_3" }), line("slab", 1)],
        });
        await accept("many", { shippingOption: "expedited", productAmount: " 49.99USD", lines: [line("card", 9)] });
        await accept("tracked", { ...small, label: "tracked", shipTo: null });
        await accept("numbers", {
          label: "channel",
          productAmount: "free",
          orderedAt: 1e-7,
          shipTo: { ...accepted.shipTo, line2: "", phone: "\u2028\u00e9", email: "left@out.example" },
          lines: [line("card", 0.1 + 0.2), line("metal", 1)],
        });
        const missing = ["metal", "unmeasured", "json-null", "emptied", "unmeasured"];
        await accept("missing", {
          ...small,
          lines: missing.map((id, n) => line(id, 1, { storageLocationId: "loc_" + ((n % 4) + 1) })),
        });
        // A record over the event store's limit is stored in parts.
        await accept("split", { ...largeObservation(112), ...order("split") });
        await accept("ended", { ...small, status: "refunded" });
        // An order is accepted once, however often it is reported.
        await accept("letter", small, "letter-again");
        // Another seller's order, and a line sold elsewhere, quarantine the
        // record they name. Nothing is recorded on it afterwards.
        await accept("taken", small);
        await accept("taken", { ...small, accountId: "acc_other" }, "taken-other", context("acc_other"));
        await report("taken", "cancelled");
        await accept("elsewhere", {
          lines: [line("card", 1, { saleKey: { ...accepted.lines[0]!.saleKey, providerKey: "ebay" } })],
        });
        await accept("unproven", small, undefined, context("acc_other"));
        await accept("tenant", small);
        await accept("tenant", small, "tenant-other", context(undefined, { tenantId: "tnt_other" }));
        await accept("changed", small);
        await accept("changed", { ...small, lines: [line("card", 3)] }, "changed-again");
        await appendFact("letter", "channels.order-fulfillment-observation.other", {});
        // Of these the one in force, activated last, is used.
        await policy("ended", { ...defaultPostagePolicy, policyVersion: "ended" }, "2026-01-01", "2026-01-02");
        await policy("future", { ...defaultPostagePolicy, policyVersion: "future" }, "2126-01-01");
        await policy("first", { ...defaultPostagePolicy, policyVersion: "first" });
        await policy("latest", {
          ...defaultPostagePolicy,
          policyVersion: "latest",
          signatureRequiredPhysicalFlags: ["metal"],
          signatureRequiredShippingOptions: [],
          signatureRequiredDeclaredValueAmount: null,
          letterEnvelopeWeightOunces: 0.401,
        });
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        const orders = ["letter", "signed", "many", "tracked", "numbers", "missing", "split", "ended"];
        expect(await recorded(...orders)).toEqual([
          "letter created 1",
          "signed created 1",
          "many created 1",
          "tracked created 1",
          "numbers created 1",
          "missing created 1",
          "split snapshot-part 1",
          "split snapshot-part 2",
          "split created 3",
          "ended created 1",
        ]);
        expect(await recorded("taken", "elsewhere", "unproven", "tenant", "changed")).toEqual([
          "taken created 1",
          "taken quarantined 2",
          "elsewhere quarantined 1",
          "unproven quarantined 1",
          "tenant created 1",
          "tenant quarantined 2",
          "changed created 1",
          "changed quarantined 2",
        ]);
        const plans = await Promise.all(
          ["letter", "signed", "many", "tracked", "missing"].map(async (id) => {
            const { packagePlan, exceptions } = await created(id);
            const { shippingEvidenceTier, insuredValueAmount, policyVersion } = packagePlan.postagePolicySnapshot;
            return [
              id,
              packagePlan.packages[0]?.mailpieceClass,
              shippingEvidenceTier,
              insuredValueAmount,
              policyVersion,
            ]
              .concat(exceptions)
              .join(" ");
          }),
        );
        expect(plans).toEqual([
          "letter letter letter-untracked  latest",
          "signed parcel carrier-insured 612.38 latest",
          "many parcel tracked-parcel  latest",
          "tracked parcel tracked-parcel  latest",
          "missing  signature-confirmed  latest ship-from-unresolved missing-product-measures",
        ]);
        // The observation's user, tenant and account, and no trace.
        expect((await events(native)).find((event) => event.stream_id === recordStream("letter"))).toMatchObject({
          tenant_id: "tnt_1",
          for_account_id: accepted.accountId,
          performed_by_user_id: "usr_connector",
          trace_id: null,
          span_id: null,
        });
        // A projection's ledger records no output, whatever its handler appends.
        for (const row of await ledger(native)) expect(row.output_global_positions).toBeNull();
        console.info("a: acceptances, their package plans and the identities that quarantine");

        // With no policy stored, the default one plans.
        await noPolicy();
        await accept("default", small);
        // A status cancels an order that has no label yet, flags one that has,
        // once for each status, and changes nothing after its end.
        await stored("many", "label-attached");
        await stored("tracked", "label-attached");
        await stored("tracked", "dispatched");
        await stored("numbers", "delivered");
        for (const [id, status] of [
          ["letter", "active"],
          ["letter", "cancelled"],
          ["letter", "refunded"],
          ["many", "cancelled"],
          ["many", "cancelled"],
          ["many", "refunded"],
          ["tracked", "refunded"],
          ["numbers", "cancelled"],
          ["ended", "cancelled"],
          ["split", "refunded"],
          ["changed", "cancelled"],
        ] as const)
          await report(id, status);
        await accept("split", { ...largeObservation(112), ...order("split") }, "split-again");
        await report("signed", "cancelled", { accountId: "acc_other" }, "signed-other", context("acc_other"));
        note("c", await probe());
        await ts();
        await parity();
        expect((await created("default")).packagePlan.postagePolicySnapshot.policyVersion).toBe(
          defaultPostagePolicy.policyVersion,
        );
        expect((await recorded(...orders)).slice(10)).toEqual([
          "many label-attached 2",
          "tracked label-attached 2",
          "tracked dispatched 3",
          "numbers delivered 2",
          "letter cancelled 2",
          "many provider-change-flagged 3",
          "many provider-change-flagged 4",
          "tracked provider-change-flagged 4",
          "split cancelled 4",
          "signed quarantined 2",
        ]);
        console.info("c: a later status against each state of the record");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; each finds the record the other created.
        await accept("x", small);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "fulfillment-order-observation-incumbent" });
        await accept("y", small);
        await report("x", "cancelled");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "fulfillment-order-observation-native" });
        await report("y", "refunded");
        await accept("x", small, "x-again");
        note("b-incumbent-again", String((await ts(native, control)).processed));
        await ts();
        await parity();
        expect(await recorded("x", "y")).toEqual(["x created 1", "y created 1", "x cancelled 2", "y cancelled 2"]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // Fulfillment's commits are not among the ones the wake registry has the
        // incumbent announce, and the worker tells the host the same. A host
        // told to announces its append, with no trace even from a traced fact.
        await accept("w", small, undefined, context(undefined, trace));
        await accept("w", small, "w-again");
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(await drainWakes()).toEqual([]);
        expect(nativeWakes).toMatchObject([
          {
            correlationId: "event",
            emitted: "string",
            payload: {
              sourceContextName: "fulfillment",
              eventTypes: ["fulfillment.channel-fulfillment-record.created"],
            },
          },
        ]);
        await parity();
        console.info("w: commit wakes");

        // A lost recovery marker replays every observation. Each record is
        // there by now, so neither side appends anything again.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const settledEvents = await events(native);
        note("f-steps", await recoverUntilSettled(probe));
        const recoverIncumbent = async () => {
          let settled = "completed";
          await leased(otherControl, "fulfillment-order-observation-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, source, ports).group, ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };
        note("f-incumbent", await recoverIncumbent());
        await parity();
        expect(await events(native)).toEqual(settledEvents);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay appends nothing again");

        // An operator's rebuild replays even a current group.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(settledEvents);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The order is labelled between the handler's read and its append. That
        // fact rolls back and quarantines nothing, and the same pass reads the
        // moved stream and flags the order instead of cancelling it.
        await accept("i", small);
        note("i-accepted", await probe());
        await ts();
        await report("i", "cancelled");
        const move = (db: PgQueryable) =>
          db.query(
            `WITH moved AS (UPDATE event_store_streams SET current_version=current_version+1 WHERE stream_id=$1 RETURNING current_version)
              INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT 'evt_01ARYZ6S410000000000000000',$1,moved.current_version,'tnt_1','fulfillment','fulfillment.channel-fulfillment-record','fulfillment.channel-fulfillment-record.label-attached','{}',h.updated_at,h.updated_at,'usr_other',$2 FROM moved,event_store_streams h WHERE h.stream_id=$1`,
            [recordStream("i"), accepted.accountId],
          );
        const held = await native.connect();
        let raced: Promise<string>;
        try {
          await held.query("BEGIN");
          await move(held);
          raced = probe();
          for (let waited = 0; ; waited++) {
            const { rows } = await pools.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
              [roles[1]],
            );
            if (rows.length > 0) break;
            if (waited > 400) throw new Error("the native append never waited for the record's stream");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await held.query("COMMIT");
        } catch (error) {
          await held.query("ROLLBACK");
          throw error;
        } finally {
          held.release();
        }
        note("i-raced", await raced);
        expect((await quarantineDetail(native)).poison).toEqual([]);
        note("i-again", await probe());
        await move(inc);
        await ts();
        await parity();
        expect(await recorded("i")).toEqual(["i created 1", "i label-attached 2", "i provider-change-flagged 3"]);
        console.info("i: a stream that moved under the command is decided again");

        // The ledger write after the append fails: the facts, the head, the
        // record's row and the checkpoint all roll back with it.
        await accept("j", small);
        const unapplied = {
          events: await events(native),
          heads: await heads(native),
          records: await records(native),
          at: await checkpoint(native),
        };
        await native.query(`CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'refused' USING ERRCODE='40001'; END $$;
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION refuse_completion()`);
        note("j-refused", await probe());
        expect(await events(native)).toEqual(unapplied.events);
        expect(await heads(native)).toEqual(unapplied.heads);
        expect(await records(native)).toEqual(unapplied.records);
        expect((await checkpoint(native))?.pos).toEqual(unapplied.at?.pos);
        await native.query(
          "DROP TRIGGER refuse_completion ON event_subscription_applications; DROP FUNCTION refuse_completion()",
        );
        note("j-again", await probe());
        await ts();
        await parity();
        console.info("j: an append commits only with its ledger row");

        // What each side has to wait for stalls both groups and quarantines
        // nothing. The acceptance ahead of it in its page is applied.
        const stalls = async (label: string, native_: ProbeInput = {}) => {
          note(label, await probe(native_));
          let refused = "applied";
          await ts().catch(() => {
            refused = "stalled";
          });
          note(label + "-incumbent", refused);
          await parity();
        };
        const rename = async (db: PgQueryable, from: string, to: string) => {
          await db.query(`ALTER TABLE ${from} RENAME TO ${to}`);
        };
        await accept("s0", small);
        await report("s1", "cancelled", {}, "s1-status");
        await stalls("s-early");
        // Its acceptance comes on another stream, and later: only an operator's
        // correction of the status lets the group go on.
        await source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1", [
          observations("s1-status"),
          JSON.stringify({ ...order("s0"), status: "cancelled" }),
        ]);
        note("s-corrected", await probe());
        await ts();
        await parity();
        // Each of the three contexts is unreadable in turn, the policy is one
        // the plan throws over, and the host names none of them.
        await accept("s2", small);
        for (const [db, table] of [
          [ordering, "ordering_postage_policy_pages"],
          [catalog, "catalog_item_product_measures"],
          [inventory, "inventory_storage_locations"],
        ] as const) {
          await rename(db, table, "gone");
          await stalls("s-" + table.split("_")[0]);
          await rename(db, "gone", table);
        }
        await policy("broken", {});
        await stalls("s-policy");
        await noPolicy();
        note("s-unbound", await probe({ unbound: true }));
        // A context that does not answer is given up on, not waited for.
        const locked = await inventory.connect();
        try {
          await locked.query("BEGIN; LOCK TABLE inventory_storage_locations IN ACCESS EXCLUSIVE MODE");
          note("s-locked", await probe());
        } finally {
          await locked.query("ROLLBACK");
          locked.release();
        }
        await parity();
        note("s-mended", await probe());
        await ts();
        await parity();
        expect(await recorded("s0", "s2")).toEqual(["s0 created 1", "s0 cancelled 2", "s2 created 1"]);
        // So does an observation that is a list, and a record fact that is one,
        // which the store refuses to read.
        await accept("s3", small);
        const swap = async (dbs: PgQueryable[], stream: string, payload: string) => {
          let was = "";
          for (const db of dbs) {
            const { rows } = await db.query<{ was: string }>(
              `UPDATE event_store_events e SET payload=$2::jsonb FROM event_store_events o
                WHERE e.stream_id=$1 AND e.stream_version=1 AND o.event_id=e.event_id RETURNING o.payload::text AS was`,
              [stream, payload],
            );
            was = rows[0]!.was;
          }
          return was;
        };
        const observed = await swap([source], observations("s3"), "[]");
        await stalls("s-data");
        await swap([source], observations("s3"), observed);
        note("s-data-mended", await probe());
        await ts();
        const snapshot = await swap([native, inc], recordStream("s3"), "[]");
        await report("s3", "cancelled");
        await stalls("s-list");
        await swap([native, inc], recordStream("s3"), snapshot);
        note("s-listed", await probe());
        await ts();
        await parity();
        expect(await recorded("s3")).toEqual(["s3 created 1", "s3 cancelled 2"]);
        console.info("s: a status before its order, and every read that fails, stalls");

        // Cards that are not linked to stock: beside one that is, alone, and
        // one whose size nobody knows.
        await accept("u-mixed", { ...small, lines: [line("card", 2), unlinkedLine()] });
        await accept("u-only", { ...small, lines: [unlinkedLine()] });
        await accept("u-unsized", { ...small, lines: [unlinkedLine({ condition: "Unopened", singleCard: false })] });
        note("u", await probe());
        await ts();
        await parity();
        const unlinked = ["u-mixed", "u-only", "u-unsized"].map(async (id) => {
          const { packagePlan, exceptions } = await created(id);
          return [id, packagePlan.packages[0]?.mailpieceClass].concat(exceptions).join(" ");
        });
        expect(await Promise.all(unlinked)).toEqual([
          "u-mixed letter",
          "u-only letter",
          "u-unsized  missing-product-measures",
        ]);
        console.info("u: cards that are not linked to stock");

        // An order too large for one event is reported in parts, and its record
        // is created by the acceptance that completes them.
        const inParts = (
          id: string,
          data: Partial<ChannelOrderFulfillmentAcceptedPayload> = small,
          partBytes = 300,
        ) => {
          const { parts, completed } = acceptedInParts({ ...accepted, ...data, externalOrderReference: id }, partBytes);
          return [...parts, completed].map(
            (event): Reported => ({
              eventType: event.type,
              payload: event.data as JsonObject,
            }),
          );
        };
        await append("p-large", inParts("p-large", largeObservation(500), 48_000));
        await report("p-large", "cancelled");
        // One whose acceptance comes in a later pass than its parts.
        const late = inParts("p-late", small, 100);
        await append("p-late", late.slice(0, -1));
        note("p-parts", await probe());
        await ts();
        await parity();
        expect(await recorded("p-late")).toEqual([]);
        await append("p-late", late.slice(-1));
        // The whole order is the same report, and a status that counts parts is
        // still a status.
        await accept("p-late", small, "p-late-whole");
        await report("p-late", "refunded", { partCount: 1 });
        // Its stream may hold other events before the parts. Parts with other
        // lines than the record's quarantine it.
        await appendFact("p-other", "channels.order-fulfillment-observation.other", {});
        await append("p-other", inParts("p-other"));
        await append("p-other-lines", inParts("p-other", { ...small, lines: [line("card", 3)] }));
        note("p", await probe());
        await ts();
        await parity();
        expect((await recorded("p-large")).slice(-2)).toEqual(["p-large created 8", "p-large cancelled 9"]);
        expect(await recorded("p-late", "p-other")).toEqual([
          "p-late created 1",
          "p-late cancelled 2",
          "p-other created 1",
          "p-other quarantined 2",
        ]);
        console.info("p: orders in parts");

        // What the handler throws, each on its own stream: a line with no sale
        // key (deferring a later status), lines that are text, and a record
        // whose versions have a gap. Order k moves on.
        await accept("q3", small);
        await accept("k", small);
        note("d-ready", await probe());
        await ts();
        for (const db of [native, inc]) {
          await db.query("UPDATE event_store_events SET stream_version=2 WHERE stream_id=$1", [recordStream("q3")]);
          await db.query("UPDATE event_store_streams SET current_version=2 WHERE stream_id=$1", [recordStream("q3")]);
        }
        await accept("q1", { lines: [line("card", 1, { saleKey: null })] });
        await report("q1", "cancelled");
        await accept("q2", { lines: "card" });
        for (const id of ["q3", "k"]) await report(id, "cancelled");
        // An acceptance that does not directly follow exactly its own parts: each
        // is whole but for one damage. The last two are stored for another
        // account and by another tenant.
        type InParts = readonly [first: Reported, second: Reported, third: Reported, completed: Reported];
        const changed = ({ eventType, payload }: Reported, data: JsonObject): Reported => ({
          eventType,
          payload: { ...payload, ...data },
        });
        const part =
          (data: JsonObject) =>
          ([first, ...rest]: InParts) => [changed(first, data), ...rest];
        const completed =
          (data: JsonObject) =>
          ([first, second, third, last]: InParts) => [first, second, third, changed(last, data)];
        const damages: Record<string, (reported: InParts) => readonly Reported[]> = {
          "v-missing": ([, ...rest]) => rest,
          "v-twice": ([first, , ...rest]) => [first, first, ...rest],
          "v-order": ([first, second, ...rest]) => [second, first, ...rest],
          "v-bytes": part({ bytes: null }),
          "v-seller": part({ accountId: "acc_other" }),
          "v-count": completed({ partCount: 2 }),
          "v-digest": completed({ orderSha256: "0".repeat(64) }),
          "v-status": completed({ status: "cancelled" }),
          "v-named": (reported) => reported.map((event) => changed(event, { externalOrderReference: "v-another" })),
          "v-account": (reported) => reported,
          "v-tenant": (reported) => reported,
        };
        for (const [id, damage] of Object.entries(damages)) {
          const reported = inParts(id);
          expect(reported).toHaveLength(4);
          await append(id, damage(reported as unknown as InParts));
        }
        const restamp = async (id: string, column: "for_account_id" | "tenant_id", value: string) => {
          await source.query(`UPDATE event_store_events SET ${column}=$2 WHERE stream_id=$1 AND stream_version=1`, [
            observations(id),
            value,
          ]);
        };
        await restamp("v-account", "for_account_id", "acc_other");
        await restamp("v-tenant", "tenant_id", "tnt_other");
        await report("v-account", "cancelled");
        // Even for a record that is quarantined, which changes no more.
        await append("v-taken", inParts("taken").slice(1));
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              String(b.stream_id).slice(observations("").length),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (id: string) =>
          String(
            (
              await leased(otherControl, "fulfillment-order-observation-incumbent", (ctx) =>
                incumbent(inc, source, ports).runner.retryBlockedStream(observations(id), ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: observations("q3") }));
        note("d-retry-incumbent", await retryIncumbent("q3"));
        note("d-retry-none", await probe({ retry: observations("none_blocked") }));
        await parity();
        // The line is corrected: a retry creates the record and settles the
        // status deferred behind it, which cancels the order.
        await source.query("UPDATE event_store_events SET payload=$2::jsonb WHERE stream_id=$1 AND stream_version=1", [
          observations("q1"),
          JSON.stringify({ ...accepted, ...order("q1"), ...small }),
        ]);
        note("d-late", await probe({ retry: observations("q1") }));
        note("d-late-incumbent", await retryIncumbent("q1"));
        await parity();
        // So does the account of a part.
        await restamp("v-account", "for_account_id", accepted.accountId);
        note("d-parts", await probe({ retry: observations("v-account") }));
        note("d-parts-incumbent", await retryIncumbent("v-account"));
        await parity();
        expect(await recorded("k", "q1", "q2")).toEqual([
          "k created 1",
          "k cancelled 2",
          "q1 created 1",
          "q1 cancelled 2",
        ]);
        expect(await recorded(...Object.keys(damages), "v-another")).toEqual([
          "v-account created 1",
          "v-account cancelled 2",
        ]);
        console.info("d: the throws quarantine the same streams; a retry appends");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await recoverIncumbent());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 19 18",
        "c=applied 33 14",
        "b-incumbent=1",
        "b-native=applied 36 2",
        "b-incumbent-again=2",
        "w=applied 40 2",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 40 0",
        "g-steps=reset,completed",
        "g-after=applied 40 0",
        "i-accepted=applied 41 1",
        "i-raced=applied 42 1",
        "i-again=applied 42 0",
        "j-refused=page refused",
        "j-again=applied 43 1",
        "s-early=page refused",
        "s-early-incumbent=stalled",
        "s-corrected=applied 45 1",
        "s-ordering=page refused",
        "s-ordering-incumbent=stalled",
        "s-catalog=page refused",
        "s-catalog-incumbent=stalled",
        "s-inventory=page refused",
        "s-inventory-incumbent=stalled",
        "s-policy=page refused",
        "s-policy-incumbent=stalled",
        "s-unbound=page refused",
        "s-locked=page refused",
        "s-mended=applied 46 1",
        "s-data=source refused",
        "s-data-incumbent=stalled",
        "s-data-mended=applied 47 1",
        "s-list=page refused",
        "s-list-incumbent=stalled",
        "s-listed=applied 48 1",
        "u=applied 51 3",
        "p-parts=applied 67 16",
        "p=applied 79 11",
        "d-ready=applied 81 2",
        "d=applied 133 52",
        'd-blocked=[["q1",1],["q2",0],["q3",0],["v-account",1],["v-bytes",0],["v-count",0],["v-digest",0],["v-missing",0],["v-named",0],["v-order",0],["v-seller",0],["v-status",0],["v-taken",0],["v-tenant",0],["v-twice",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late=resolved",
        "d-late-incumbent=resolved",
        "d-parts=resolved",
        "d-parts-incumbent=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'fulfillment.fulfillment-channel-observation-subscription' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
