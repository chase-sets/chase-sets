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
  eventCorePostgresSchemaSql,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as marketplaceModule } from "../../../../index";
import { decodeListingEvidencePolicyValue } from "../../../listing-evidence-policy/domain/policy";

const name = "marketplace_inventory_supply_runner_parity";
const projectionName = "marketplace-inventory-supply-projection";
const key = projectionName + ":inventory:v1";
const leaseName = "projection-group:marketplace." + projectionName;
const eventTypes = [
  "inventory.storage-location.created",
  "inventory.storage-location.updated",
  "inventory.storage-location.archived",
  "inventory.item.created",
  "inventory.item.adjusted",
  "inventory.hold.placed",
  "inventory.hold.converted",
  "inventory.hold.extended",
  "inventory.hold.released",
  "inventory.hold.expired",
  "inventory.hold.consumed",
];
const channel = "platform_event_store_commits";
const roles = [
  "marketplace_inventory_supply_source_reader",
  "marketplace_inventory_supply_target_writer",
  "marketplace_inventory_supply_lease_writer",
] as const;
/** The time of every id the fixture makes: the first ten characters of its ULID. */
const ulidTime = "01ARZ3NDEK";
/** A canonical id for a short label in Crockford's digits. */
const typed = (prefix: string, label: string) => prefix + "_" + ulidTime + "TSV4RRFFQ69G" + label.padStart(4, "0");
const schemas = [
  "marketplace_inventory_supply_events",
  "marketplace_inventory_supply_native",
  "marketplace_inventory_supply_control",
  "marketplace_inventory_supply_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.MARKETPLACE_INVENTORY_SUPPLY_RUNNER_URL,
    marker = process.env.MARKETPLACE_INVENTORY_SUPPLY_RUNNER_MARKER,
    binary = process.env.MARKETPLACE_INVENTORY_SUPPLY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.MARKETPLACE_INVENTORY_SUPPLY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/marketplace_inventory_supply_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/marketplace_inventory_supply_runner_parity$/u.test(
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
    throw new Error("invalid marketplace inventory supply runner fixture");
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
          [name, "marketplace-inventory-supply-runner-parity:" + marker, roles, major],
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
  // Marketplace's full schema, its event store among it: the commands read and
  // append to listing streams there. Migrations, not that schema, create the
  // owner predicates' tables and the store's identity.
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(marketplaceModule));
    for (const part of ["configuration-epoch-schema", "owner-stream-reservation-schema"])
      await target.query(eventCorePostgresSchemaSql.split(`-- ${part}:start`)[1]!.split(`-- ${part}:end`)[0]!);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO marketplace_inventory_supply_source_reader",
  );
  // The append inserts events and moves stream heads, and changes no stored
  // event. Closing a listing's owner predicate settles the reservations on it
  // and the requests that hold them. The reset clears the subscription's ledger,
  // checkpoint and marker, and no projected row. A recovery reads the policy, the
  // Catalog Item and the seller's account.
  await native.query(`GRANT SELECT,INSERT ON event_store_events TO marketplace_inventory_supply_target_writer;
        GRANT SELECT ON marketplace_catalog_items,marketplace_account_pages,platform_policy_documents,platform_policy_document_history TO marketplace_inventory_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON marketplace_supply_locations,marketplace_supply_items,marketplace_supply_holds TO marketplace_inventory_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO marketplace_inventory_supply_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO marketplace_inventory_supply_target_writer;
        GRANT SELECT ON event_configuration_store_identity TO marketplace_inventory_supply_target_writer;
        GRANT SELECT,UPDATE ON event_owner_stream_reservations,event_request_terminals TO marketplace_inventory_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_owner_stream_invalidations TO marketplace_inventory_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO marketplace_inventory_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO marketplace_inventory_supply_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO marketplace_inventory_supply_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO marketplace_inventory_supply_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the projection from Marketplace's manifest and its listing
// services; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = marketplaceModule.createServices(createProjectionAwarePool(target), {});
  const matches = marketplaceModule.buildSubscriptions!(services).filter((s) => s.projectionName === projectionName);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "marketplace.inventory-supply-projection",
    sourceContextName: "inventory",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.handlerKind).not.toBe("reaction");
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers).sort()).toEqual([...eventTypes].sort());
  const runner = createSubscriptionRunner("marketplace", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = marketplaceModule.buildProjectionGroups().filter((g) => g.projectionName === projectionName);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "marketplace",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...marketplaceModule,
          eventSubscriptions: marketplaceModule.eventSubscriptions?.filter((s) => s.projectionName === projectionName),
          eventReactions: [],
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only" });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the marketplace inventory supply lease");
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
    [key, projectionName],
  );
  return rows[0];
}
// Every column of the target's events but the ids and times, which are the
// appender's own: an id must have the store's shape and an event one time. The
// time a recovery evaluates and publishes at is the command's too, so it is
// masked where the run made it. Both append in one order; a position itself also
// counts appends that were rolled back.
const stamp = "COALESCE(payload#>>'{evidenceRequirements,evaluatedAt}',payload->>'publishedAt')";
async function events(db: PgQueryable) {
  return (
    await db.query<{
      stream_id: string;
      event_type: string;
      payload: string;
      performed_by_user_id: string;
      trace_id: string | null;
    }>(
      `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        CASE WHEN NOT made THEN payload WHEN payload ? 'publishedAt' THEN jsonb_set(payload,'{publishedAt}','"made"')
          ELSE jsonb_set(payload,'{evidenceRequirements,evaluatedAt}','"made"') END::text AS payload,
        metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,
        parent_span_id,trace_state,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events
          CROSS JOIN LATERAL (SELECT COALESCE(${stamp} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}[.][0-9]{3}Z$'
            AND (${stamp})::timestamptz BETWEEN recorded_at-interval '1 minute' AND recorded_at,false) AS made) m
        ORDER BY global_position`,
    )
  ).rows;
}
// The times of each recovery: its requirements are evaluated when it publishes.
async function recoveries(db: PgQueryable) {
  const { rows } = await db.query<{ evaluated: string; published: string }>(
    `SELECT r.payload#>>'{evidenceRequirements,evaluatedAt}' AS evaluated,p.payload->>'publishedAt' AS published
      FROM event_store_events r JOIN event_store_events p ON p.stream_id=r.stream_id AND p.stream_version=r.stream_version+1
      WHERE r.event_type='marketplace.listing.evidence-requirements-refreshed' AND p.event_type='marketplace.listing.published'`,
  );
  return rows;
}
// Every projected column as the server's JSON text.
async function supply(db: PgQueryable) {
  const pages: string[] = [];
  for (const [table, id] of [
    ["marketplace_supply_locations", "storage_location_id"],
    ["marketplace_supply_items", "item_id"],
    ["marketplace_supply_holds", "hold_id"],
  ] as const)
    pages.push(
      ...(await db.query(`SELECT to_jsonb(p)::text AS page FROM ${table} p ORDER BY p.${id} COLLATE "C"`)).rows.map(
        (row) => String(row.page),
      ),
    );
  return pages;
}
// What closing an owner predicate leaves, with each time as whether it was set
// by the write under test.
async function predicates(db: PgQueryable) {
  const all = async (sql: string) => (await db.query(sql)).rows;
  return {
    reservations: await all(
      "SELECT reservation_id,owner_stream_id,status,release_status,released_at>created_at AS released FROM event_owner_stream_reservations ORDER BY reservation_id",
    ),
    invalidations: await all(
      "SELECT owner_stream_id,generation,status,affected_reservation_ids,updated_at>now()-interval '10 minutes' AS recent FROM event_owner_stream_invalidations ORDER BY owner_stream_id",
    ),
    terminals: await all(
      "SELECT request_id,status,binding,updated_at>created_at AS moved FROM event_request_terminals ORDER BY request_id",
    ),
  };
}
async function heads(db: PgQueryable) {
  return (
    await db.query(
      `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY s.stream_id`,
    )
  ).rows;
}
// The row count of every table: a command that wrote anywhere else would show.
// The incumbent also keeps a listing's snapshot, a cache the port does not write.
async function counts(db: PgQueryable) {
  const { rows } = await db.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' AND c.relname<>'event_store_aggregate_snapshots' ORDER BY 1",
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

const address = {
  name: "Shop",
  company: null,
  line1: "1 Main St",
  line2: null,
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
  phone: null,
  email: null,
};
/** A channel-only listing's creation, whole and valid. */
const channelOnly = (listingId: string, inventoryItemId: string, quantityCap: number) => ({
  schemaVersion: 2,
  publicationScope: "channel-only",
  nativeVisibility: "disabled",
  nativeFeeState: "not-enrolled",
  listingId,
  accountId: "acc_seller",
  inventoryItemId,
  catalogItemId: "item_1",
  productId: "item_1::",
  itemLanguageCode: "en",
  itemTitle: "Card",
  itemSubtitle: null,
  selectedOptions: [],
  productSummary: null,
  productMeasureSnapshot: null,
  gradedCard: null,
  storageLocationName: null,
  shipFromCode: null,
  shipFromAddress: address,
  priceAmount: "10.00",
  priceCurrencyCode: "USD",
  marketplaceSalesFeeUnitAmount: null,
  sellerNetUnitAmount: null,
  shippingAllowancePercentageBps: 0,
  termsScheduleId: null,
  termsAgreementId: null,
  termsResolvedAt: null,
  feeQuoteFingerprint: null,
  feeLocks: [],
  quantityCap,
  purchaseLimits: { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null },
  evidenceRequirements: null,
  evidence: [],
});

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "marketplace-inventory-supply-runner-"));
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
        if (!(await done)) throw new Error("marketplace inventory supply runner exited without receipt");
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
  "projects a seller's stock and keeps listings within it natively with the incumbent's rows, appended events, stream heads, wakes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing marketplace inventory supply fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: { payload: JsonObject; correlationId: unknown; emitted: string }[] = [];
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
        // A rolled-back append uses up positions, on its own side only.
        const { firstGlobalPosition: _first, lastGlobalPosition: _last, ...payload } = rest.payload as JsonObject;
        wakes.push({
          ...rest,
          payload,
          correlationId: minted ? "event" : rest.correlationId,
          emitted: typeof emittedAt,
        });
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
        const order = (wake: (typeof wakes)[number]) => JSON.stringify(wake.payload.eventTypes);
        return wakes.splice(0).sort((a, b) => order(a).localeCompare(order(b)));
      };

      const stock = createPostgresEventStore({ pool: source });
      const listings = [native, inc].map((pool) => createPostgresEventStore({ pool }));
      const context = {
        tenantId: "tnt_inventory_supply_fixture",
        audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
      } as EventStoreContext;
      const at = "2026-12-01T03:00:00.000Z";
      const lst = (label: string) => typed("lst", label);
      const listing = (label: string) => "marketplace.listing-" + lst(label);
      const inv = (label: string) => "inv_" + label;
      type Data = Record<string, unknown>;
      type StoredFact = readonly [string, Data];
      // A stored Inventory fact, which both sides then read. A traced one shows
      // that the commands leave its trace behind.
      const stored = (streamId: string, eventType: string, payload: Data, extra: object = {}) =>
        stock.appendToStream({
          streamId,
          expectedVersion: "any",
          context: { ...context, ...extra },
          events: [{ eventType, payload: payload as JsonObject }],
        });
      const located = (id: string, kind = "created", data: Data = {}) =>
        stored("inventory.storage-location-" + id, "inventory.storage-location." + kind, {
          storageLocationId: id,
          accountId: "acc_seller",
          name: "Main",
          shipFromCode: "AUS",
          shipFromAddress: address,
          ...data,
        });
      const item = (label: string) => "inventory.item-" + inv(label);
      const stocked = (label: string, totalQuantity: number, data: Data = {}) =>
        stored(item(label), "inventory.item.created", {
          itemId: inv(label),
          accountId: "acc_seller",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          selectedOptions: [],
          gradedCard: null,
          storageLocationId: "loc_1",
          totalQuantity,
          acquisitionCostAmount: null,
          acquisitionCostCurrencyCode: null,
          ...data,
        });
      const moved = (label: string, quantityDelta: number, data: Data = {}, extra?: object) =>
        stored(
          item(label),
          "inventory.item.adjusted",
          { itemId: inv(label), quantityDelta, reason: "count", ...data },
          extra,
        );
      const hold = (id: string, kind: string, data: Data) =>
        stored("inventory.hold-" + id, "inventory.hold." + kind, { holdId: id, ...data });
      const held = (id: string, label: string, quantity: number, data: Data = {}) =>
        hold(id, "placed", { accountId: "acc_seller", itemId: inv(label), quantity, notes: null, ...data });
      // Facts of one of Marketplace's streams, the same on both targets.
      const wrote = async (streamId: string, prefix: string, ...facts: StoredFact[]) => {
        for (const store of listings)
          await store.appendToStream({
            streamId,
            expectedVersion: "any",
            context,
            events: facts.map(([type, payload]) => ({ eventType: prefix + type, payload: payload as JsonObject })),
          });
      };
      const did = (label: string, ...facts: StoredFact[]) => wrote(listing(label), "marketplace.listing.", ...facts);
      const seller = (accountId: string, ...facts: StoredFact[]) =>
        wrote(
          "marketplace.seller-listing-availability-" + accountId,
          "marketplace.seller-listing-availability.",
          ...facts,
        );
      const measure = {
        catalogItemId: "cat_1",
        productId: "cat_1::",
        selectedOptions: [],
        measureVersion: "pm_1",
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.01,
        unitWeightOunces: 0.1,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        source: "profile",
        confidence: "measured",
      };
      const created = (label: string, stockLabel: string, quantityCap: number, data: Data = {}): StoredFact => [
        "created",
        {
          listingId: lst(label),
          accountId: "acc_seller",
          inventoryItemId: inv(stockLabel),
          catalogItemId: "cat_1",
          productId: "cat_1::",
          itemLanguageCode: "en",
          itemTitle: "Card",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          productMeasureSnapshot: measure,
          gradedCard: null,
          storageLocationName: "Main",
          shipFromCode: "AUS",
          shipFromAddress: address,
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          marketplaceSalesFeeUnitAmount: "0.50",
          sellerNetUnitAmount: "9.50",
          shippingAllowancePercentageBps: 0,
          termsScheduleId: "cts_1",
          termsAgreementId: null,
          termsResolvedAt: at,
          feeQuoteFingerprint: null,
          feeLocks: [],
          quantityCap,
          purchaseLimits: { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null },
          evidenceRequirements: null,
          evidence: [],
          ...data,
        },
      ];
      const published = (label: string): StoredFact => [
        "published",
        { listingId: lst(label), sellerAccountId: "acc_seller", publishedAt: at },
      ];
      const short: StoredFact = ["paused", { reason: "inventory-capacity" }];
      // A listing on sale, unless its later facts say otherwise.
      const listed = (label: string, stockLabel: string, cap: number, data: Data = {}, ...facts: StoredFact[]) =>
        did(label, created(label, stockLabel, cap, data), published(label), ...facts);
      const photo = (id: string, view: string, data: Data = {}) => ({
        photoId: id,
        slotId: view,
        viewKind: view,
        altText: null,
        capturedAt: null,
        uploadedAt: at,
        sortOrder: 0,
        status: "active",
        assetSet: { sourceHash: "hash_" + id, source: { width: 1200, height: 1600 } },
        ...data,
      });
      const slab = ["slab", "front", "back"].map((view) => photo("pho_" + view, view));
      const card = (certificationNumber: string | null) => ({
        gradingCompany: "PSA",
        grade: "10",
        certificationNumber,
      });
      const predicate = (label: string) => "predicate:" + JSON.stringify(["repricing-listing", lst(label)]);
      // An exact repricing request's hold on a listing, and that request's
      // terminal unless it has none yet.
      const reserved = async (label: string, request: string, status?: "OPEN" | "COMMITTED" | "ABORTED") => {
        const input = {
          reservationId: "res_" + request,
          operationId: "op_" + request,
          ownerStreamId: predicate(label),
          purpose: "repricing-listing",
          resourceKey: predicate(label),
          consumer: { storeId: "marketplace", incarnation: "fixture", requestId: request },
          seal: { version: 2, storeIncarnation: "fixture" },
          target: { listingId: lst(label), priceAmount: "4.50" },
          commandFingerprint: "print_" + request,
        };
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::text::jsonb,$12,'OPEN',now()-interval '1 day')`,
            [
              input.reservationId,
              input.operationId,
              input.ownerStreamId,
              input.purpose,
              input.resourceKey,
              input.consumer.storeId,
              input.consumer.incarnation,
              request,
              input.seal.version,
              input.seal.storeIncarnation,
              JSON.stringify(input.target),
              input.commandFingerprint,
            ],
          );
        const settledAs = async (outcome: string) => {
          const binding = {
            consumerStoreId: "marketplace",
            consumerIncarnation: "fixture",
            requestId: request,
            commandFingerprint: input.commandFingerprint,
            target: input.target,
            reservations: [input],
            preparationDeadline: "2026-12-02T10:01:00.000Z",
          };
          for (const db of [native, inc])
            await db.query(
              "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace',$1,$2,$3::text::jsonb,now()-interval '1 day',now()-interval '1 day')",
              [request, outcome, JSON.stringify(binding)],
            );
        };
        if (status) await settledAs(status);
        return settledAs;
      };
      for (const db of [native, inc])
        await db.query("INSERT INTO event_configuration_store_identity VALUES (true,'marketplace','fixture')");
      const ts = (db = inc, c = otherControl, owner = "marketplace-inventory-supply-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "marketplace-inventory-supply-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        expect(await supply(native)).toEqual(await supply(inc));
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended) expect(event).toMatchObject({ minted: true, one_time: true, recent: true });
        for (const db of [native, inc])
          for (const { evaluated, published } of await recoveries(db)) expect(evaluated).toBe(published);
        expect(await predicates(native)).toEqual(await predicates(inc));
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect((await checkpoint(native))?.pos).toEqual((await checkpoint(inc))?.pos);
        expect(await counts(native)).toEqual(await counts(inc));
      }
      // Each listing as its last fact leaves it: on sale, off sale, or what it waits for.
      const standing = async (...labels: string[]) => {
        const last = new Map<string, string>();
        for (const event of await events(native)) {
          const data = JSON.parse(event.payload) as Data;
          if (event.event_type === "marketplace.listing.published") last.set(event.stream_id, "on");
          if (event.event_type === "marketplace.listing.channel-activated") last.set(event.stream_id, "on");
          if (event.event_type === "marketplace.listing.paused")
            last.set(event.stream_id, String(data.inventoryCapacityRecoveryBlock ?? data.reason));
          if (event.event_type === "marketplace.listing.withdrawn") last.set(event.stream_id, "withdrawn");
        }
        return labels.map((label) => last.get(listing(label)));
      };
      const appendedBy = async (user: string) =>
        (await events(native)).filter((event) => event.performed_by_user_id === user).length;
      const system = () => appendedBy("usr_marketplace_system");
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
        // S has listings A, B and C, none yet registered for the item. Four are
        // on sale and three in stock, so the last is paused; each hold then
        // pauses another. A hold's end brings back what fits, in order: A with
        // the one unit left, then B. K's item has no location, so its supply is
        // unknown; once it has one, K stays on sale with one of its two units.
        await listed("A", "S", 2);
        await listed("B", "S", 1);
        await listed("C", "S", 1);
        await listed("K", "T", 2);
        await located("loc_1");
        await stocked("S", 3, {
          selectedOptions: [{ dimensionId: "dim_1", optionId: "opt_1" }],
          gradedCard: { gradingCompany: "PSA", grade: "10", certificationNumber: "12345678" },
          acquisitionCostAmount: "4.5",
          acquisitionCostCurrencyCode: "USD",
        });
        await stocked("T", 1, { storageLocationId: "loc_2", selectedOptions: null });
        await held("h1", "S", 1, {
          purpose: "order",
          sourceRef: { orderId: "ord_1", kind: "order" },
          expiresAt: "2026-12-03T10:00:00+02:00",
        });
        await held("h2", "S", 2, { reason: "Ordering commitment", expiresAt: "2026-12-03T10:00:00Z" });
        await held("h3", "Z", 1, { reason: "Set aside" });
        await stored("inventory.hold-h1", "inventory.hold.noted", { holdId: "h1" });
        await drainWakes();
        note("a", await probe());
        // A host given no wake contexts notifies nobody.
        expect(await drainWakes()).toEqual([]);
        await ts();
        await parity();
        expect(await standing("A", "B", "C", "K")).toEqual([
          "inventory-capacity",
          "inventory-capacity",
          "inventory-capacity",
          "on",
        ]);
        await hold("h1", "converted", { purpose: "checkout", sourceRef: null, expiresAt: null });
        await hold("h1", "extended", { expiresAt: "2026-12-04T10:00:00.123Z" });
        await hold("h1", "released", { releasedAt: at, releaseReason: "checkout-cancelled" });
        await hold("h2", "expired", { expiredAt: at });
        await hold("h4", "released", { releasedAt: at, releaseReason: "manual" });
        note("a-freed", await probe());
        await ts();
        await parity();
        expect(await standing("A", "B", "C")).toEqual(["on", "on", "inventory-capacity"]);
        await moved("S", 1, {}, { trace: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" } });
        await located("loc_2");
        await located("loc_2", "updated", { name: "Back room", shipFromCode: "DAL" });
        await located("loc_2", "archived");
        await moved("T", 0);
        note("a-more", await probe());
        await ts();
        await parity();
        expect(await standing("A", "B", "C", "K")).toEqual(["on", "on", "on", "on"]);
        const settled = await system();
        await moved("S", 0);
        note("a-again", await probe());
        await ts();
        await parity();
        expect(await system()).toBe(settled);
        expect((await events(native)).filter((event) => event.trace_id !== null)).toEqual([]);
        console.info("a: shortage pauses last first, recovery takes what fits first, stored shapes");

        // An order's unit ships: the total falls in one fact and its hold ends in
        // the next. Between them the unit counts twice, so BB would not fit; only
        // the hold's end reconciles, and neither listing leaves the marketplace.
        await listed("AA", "AA", 1);
        await listed("BB", "AA", 1);
        await stocked("AA", 3);
        await held("h5", "AA", 1, { purpose: "order", sourceRef: { orderId: "ord_5", kind: "order" } });
        await moved("AA", -1, { reason: "Stock consumed", reasonCode: "sale-consumed" });
        await hold("h5", "consumed", { consumedAt: at, consumptionReason: "Order shipped" });
        note("s", await probe());
        await ts();
        await parity();
        expect(await standing("AA", "BB")).toEqual(["on", "on"]);
        const shipped = [listing("AA"), listing("BB")];
        expect((await events(native)).filter((event) => shipped.includes(event.stream_id))).toHaveLength(4);
        console.info("s: shipped units leave the total and their hold without pausing a listing");

        // U's registry names a listing that was never created. D is paused by
        // its seller, E withdrawn, F sold on a channel only, H on sale, and J
        // was paused for a shortage and then said what it waited for.
        await did("D", created("D", "U", 1), published("D"), ["paused", { reason: "seller" }]);
        await did("E", created("E", "U", 1), published("E"), ["withdrawn", {}]);
        await did(
          "F",
          ["created", channelOnly(lst("F"), inv("U"), 2)],
          ["channel-activated", { connectionId: "con_1", targetPriceRevision: 1, allocationRevision: 1 }],
        );
        await listed("H", "U", 1);
        await listed("J", "U", 1, {}, [
          "paused",
          { reason: "inventory-capacity", inventoryCapacityRecoveryBlock: "evidence-incomplete" },
        ]);
        await wrote("marketplace.inventory-listing-capacity-" + inv("U"), "marketplace.", [
          "inventory-listings.registered",
          { inventoryItemId: inv("U"), listingIds: ["D", "E", "F", "G", "H"].map(lst) },
        ]);
        await wrote("marketplace.inventory-listing-capacity-" + inv("U"), "marketplace.", [
          "inventory-listing-capacity.committed",
          { inventoryItemId: inv("U"), listingId: lst("J"), quantityCap: 1 },
        ]);
        await stocked("U", 2);
        await moved("U", 2);
        await moved("U", -4);
        note("u", await probe());
        await ts();
        await parity();
        expect(await standing("D", "E", "F", "G", "H", "J")).toEqual([
          "seller",
          "withdrawn",
          "inventory-capacity",
          undefined,
          "inventory-capacity",
          "inventory-capacity",
        ]);
        await moved("U", 2);
        note("u-back", await probe());
        await ts();
        await parity();
        expect(await standing("D", "E", "F", "H", "J")).toEqual([
          "seller",
          "withdrawn",
          "inventory-capacity",
          "on",
          "on",
        ]);
        console.info("u: listings a reconciliation leaves alone, and one sold on a channel only");

        // A listing that waits for photos offers its units on its seller's channels. It counts beside QB, a
        // shortage takes it off as it does any other, and it is not held back once it was one that stock kept off.
        const unseen: StoredFact = ["paused", { reason: "photos-missing" }];
        await listed("QA", "QA", 2, {}, unseen);
        await listed("QB", "QA", 2);
        await listed("QC", "QA", 1, {}, unseen);
        await listed("QD", "QD", 3, {}, unseen);
        await stocked("QA", 5);
        await stocked("QD", 3);
        await moved("QD", -2);
        note("q", await probe());
        await ts();
        await parity();
        expect(await standing("QA", "QB", "QC", "QD")).toEqual([
          "photos-missing",
          "on",
          "photos-missing",
          "photos-missing",
        ]);
        await moved("QA", -1);
        note("q-short", await probe());
        await ts();
        await parity();
        expect(await standing("QA", "QB", "QC")).toEqual(["photos-missing", "on", "inventory-capacity"]);
        await moved("QA", -2);
        await moved("QD", -1);
        note("q-shorter", await probe());
        await ts();
        await parity();
        expect(await standing("QA", "QB", "QC", "QD")).toEqual([
          "photos-missing",
          "inventory-capacity",
          "inventory-capacity",
          "inventory-capacity",
        ]);
        await moved("QA", 2);
        await moved("QD", 1);
        note("q-back", await probe());
        await ts();
        await parity();
        expect(await standing("QA", "QB", "QC", "QD")).toEqual(["photos-missing", "on", "inventory-capacity", "on"]);
        console.info("q: listings that wait for photos share the stock");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await listed("V", "V", 1);
        await stocked("V", 0);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-inventory-supply-incumbent" });
        await ts();
        await parity();
        await moved("V", 1);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "marketplace-inventory-supply-native" });
        await moved("V", -1);
        note("b-again", await probe());
        await ts();
        await parity();
        expect(await standing("V")).toEqual(["inventory-capacity"]);
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A host given Marketplace as a wake context notifies as the incumbent does.
        await moved("V", 1);
        await moved("V", -1);
        await drainWakes();
        note("w", await probe({ wakes: true }));
        const nativeWakes = await drainWakes();
        await ts();
        expect(nativeWakes).toEqual(await drainWakes());
        expect(nativeWakes).toHaveLength(4);
        await parity();
        console.info("w: commit wakes");

        // What each listing waits for under the launch policy, one item each: a
        // price, a measure, a seller who is back, photos, a certificate, a
        // Catalog Item, a known seller. The next fact finds it unchanged and
        // writes nothing.
        const sellers = (sql: string, values: unknown[]) =>
          Promise.all([native, inc].map((db) => db.query(sql, values)));
        await sellers(
          `INSERT INTO marketplace_account_pages (account_id,display_name,status,badges,rating_count_as_seller,updated_at)
            VALUES ('acc_known','Known','active','[]',2,$1),('acc_trusted','Trusted','active','["founder","trusted-seller"]',0,$1)`,
          [at],
        );
        await seller("acc_away", [
          "disabled",
          {
            accountId: "acc_away",
            reasonCategory: null,
            availableAgainOn: null,
            availableAgainAt: null,
            disabledAt: at,
          },
        ]);
        const mint = [{ dimensionId: "dim_seed_condition", optionId: "chc_seed_condition_mint" }];
        const waiting: Record<string, Data> = {
          P1: { priceAmount: null, priceCurrencyCode: null },
          M1: { productMeasureSnapshot: null },
          W1: { accountId: "acc_away" },
          G1: { gradedCard: card("12345678") },
          // The front and the back are enough for a graded card.
          G2: { gradedCard: card(null), evidence: slab.filter(({ slotId }) => slotId !== "slab") },
          G3: { gradedCard: card("12345678"), evidence: slab },
          X1: { catalogItemId: null },
          T1: { priceAmount: "250.00", evidence: [photo("pho_1", "front")], accountId: "acc_known" },
          T2: { priceAmount: "250.00", evidence: [photo("pho_1", "front")], accountId: "acc_trusted" },
          T3: { priceAmount: "249.99" },
          C1: { selectedOptions: mint, evidence: [photo("pho_1", "front")] },
          C2: { selectedOptions: mint, evidence: [photo("pho_1", "condition")] },
        };
        const labels = Object.keys(waiting);
        for (const label of labels) {
          await listed(label, label, 1, waiting[label], short);
          await stocked(label, 1);
        }
        note("c", await probe());
        await ts();
        await parity();
        expect(await standing(...labels)).toEqual([
          "price-incomplete",
          "shipping-measure-missing",
          "seller-away",
          "evidence-incomplete",
          "publication-unavailable",
          "on",
          "publication-unavailable",
          "evidence-incomplete",
          "on",
          "on",
          "evidence-incomplete",
          "on",
        ]);
        const said = await system();
        for (const label of labels) await moved(label, 0);
        note("c-again", await probe());
        await ts();
        await parity();
        expect(await system()).toBe(said);
        await did("P1", ["price-updated", { priceAmount: "9.00", priceCurrencyCode: "USD" }]);
        await seller("acc_away", ["enabled", { accountId: "acc_away", enabledAt: at, enabledBy: "seller" }]);
        await did(
          "G1",
          ["photos-added", { evidence: slab.map((shot) => ({ ...shot, slotId: null })) }],
          ...slab.map(
            ({ photoId, slotId, viewKind }): StoredFact => [
              "photo-classified",
              { photoId, slotId, viewKind, altText: null, capturedAt: at },
            ],
          ),
          ["photo-replaced", { replacedPhotoId: "pho_back", photo: photo("pho_new", "back") }],
          ["photos-reordered", { orderedPhotoIds: ["pho_new", "pho_front", "pho_slab"] }],
        );
        await did("G2", ["certification-number-set", { certificationNumber: "12345678" }]);
        await sellers("UPDATE marketplace_account_pages SET rating_count_as_seller=3 WHERE account_id=$1", [
          "acc_known",
        ]);
        await did("G3", ["photo-removed", { photoId: "pho_back" }], short);
        for (const label of labels) await moved(label, 0);
        note("c-ready", await probe());
        await ts();
        await parity();
        expect(await standing("P1", "W1", "G1", "G2", "G3", "T1")).toEqual([
          "on",
          "on",
          "on",
          "on",
          "evidence-incomplete",
          "on",
        ]);
        console.info("c: what a listing waits for, said once and cleared");

        // A stored policy applies while its window is open. It selects by what
        // Catalog and the seller's account say, merges the rules that match and
        // names its document and version.
        const slot = (slotId: string, data: Data = {}) => ({
          slotId,
          viewKind: slotId,
          minimumWidthPixels: null,
          minimumHeightPixels: null,
          maximumAgeHours: null,
          ...data,
        });
        const rule = (ruleId: string, priority: number, selector: Data, outcome: Data) => ({
          ruleId,
          explanationCode: "listing-evidence." + ruleId,
          priority,
          selector: {
            catalogItemIds: [],
            productIds: [],
            blueprintIds: [],
            categoryIds: [],
            options: [],
            gradedItem: null,
            priceBand: null,
            seller: { minimumReviewCount: null, badgeKeys: [], riskLevels: [] },
            ...selector,
          },
          outcome: {
            minimumPhotoCount: 0,
            requiredSlots: [],
            sellerTrust: null,
            buyerAcknowledgment: "none",
            ...outcome,
          },
        });
        const policy = (...rules: object[]) =>
          JSON.stringify(
            decodeListingEvidencePolicyValue({
              schemaVersion: 1,
              policyName: "Fixture",
              lifecycle: "active",
              sourcePolicyDocumentId: null,
              validation: null,
              rules,
            } as never),
          );
        const current = policy(
          rule(
            "every",
            20,
            {},
            { requiredSlots: [slot("front", { minimumWidthPixels: 100, maximumAgeHours: 48 }), slot("back")] },
          ),
          rule(
            "blueprint",
            10,
            {
              blueprintIds: ["bpt_1"],
              categoryIds: ["ctg_2", "ctg_9"],
              priceBand: { minimumAmount: "5.00", maximumAmount: "20.00" },
            },
            {
              minimumPhotoCount: 3,
              requiredSlots: [slot("front", { minimumWidthPixels: 1200, maximumAgeHours: null })],
              buyerAcknowledgment: "required",
            },
          ),
          rule(
            "founder",
            30,
            { seller: { minimumReviewCount: null, badgeKeys: ["founder"], riskLevels: [] } },
            { sellerTrust: { satisfaction: "any", minimumReviewCount: 5, acceptedBadgeKeys: ["trusted-seller"] } },
          ),
          rule(
            "risky",
            40,
            { seller: { minimumReviewCount: null, badgeKeys: [], riskLevels: ["high"] } },
            { minimumPhotoCount: 9 },
          ),
        );
        const refuses = policy(rule("never", 1, {}, { minimumPhotoCount: 50 }));
        const documents = [
          ["pol_ended", "active", refuses, "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z", 1],
          ["pol_now", "active", current, "2026-01-02T00:00:00Z", null, 2],
          ["pol_older", "active", refuses, "2026-01-01T00:00:00Z", null, 1],
          ["pol_draft", "scheduled", refuses, "2026-01-03T00:00:00Z", null, 1],
          ["pol_later", "active", refuses, "2099-01-01T00:00:00Z", null, 1],
        ] as const;
        for (const [id, status, value, from, until, writes] of documents) {
          await sellers(
            `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,effective_until,created_at,updated_at)
              VALUES ($1,'marketplace.listing-evidence','marketplace','fixture',$2,$3::text::jsonb,$4,$5,$4,$4)`,
            [id, status, value, from, until],
          );
          for (let write = 1; write <= writes; write++)
            await sellers(
              `INSERT INTO platform_policy_document_history (event_id,document_id,policy_key,event_type,actor_user_id,status,value,effective_from,effective_until,recorded_at)
                VALUES ($1,$2,'marketplace.listing-evidence','written','usr_operator',$3,$4::text::jsonb,$5,$6,$5)`,
              [id + "_" + write, id, status, value, from, until],
            );
        }
        await sellers(
          `INSERT INTO marketplace_catalog_items (catalog_item_id,title,blueprint_id,category_ids,status)
            VALUES ('cat_1','Card','bpt_1','["ctg_1","ctg_2"]','published'),('cat_2','Other',NULL,'[]','published')`,
          [],
        );
        // Marketplace's copy of the Catalog is complete, so what a row does not say is not so.
        await sellers(
          `INSERT INTO event_projection_group_generations (target_context_name,projection_name,state,updated_at)
            VALUES ('marketplace','marketplace-catalog-item-projection','active',now())`,
          [],
        );
        const recent = new Date(Date.now() - 3_600_000).toISOString();
        const pair = [photo("pho_1", "front", { capturedAt: recent }), photo("pho_2", "back")];
        const three = [...pair, photo("pho_3", "corner", { slotId: null, viewKind: null })];
        const asked: Record<string, Data> = {
          Q1: { evidence: three },
          Q2: { evidence: pair },
          Q3: { evidence: pair, catalogItemId: "cat_2", productId: "cat_2::" },
          Q4: { evidence: [photo("pho_1", "front"), pair[1]], catalogItemId: "cat_2" },
          Q5: { evidence: pair, priceAmount: "20.00", accountId: "acc_trusted" },
          Q6: {
            evidence: pair.map((shot) => ({ ...shot, assetSet: { ...shot.assetSet, sourceHash: "one" } })),
            priceAmount: "4.99",
          },
        };
        for (const [label, data] of Object.entries(asked)) {
          await listed(label, label, 1, data, short);
          await stocked(label, 1);
        }
        note("p", await probe());
        await ts();
        await parity();
        expect(await standing(...Object.keys(asked))).toEqual([
          "on",
          "evidence-incomplete",
          "on",
          "evidence-incomplete",
          "on",
          "evidence-incomplete",
        ]);
        const requirements = (await events(native))
          .filter(
            (event) =>
              event.event_type === "marketplace.listing.evidence-requirements-refreshed" &&
              ["Q1", "Q3", "Q5"].some((label) => event.stream_id === listing(label)),
          )
          .map((event) => (JSON.parse(event.payload) as { evidenceRequirements: Data }).evidenceRequirements);
        expect(requirements.map((found) => [found.policyId, found.policyVersion, found.matchedRuleIds])).toEqual([
          ["pol_now", 2, ["blueprint", "every"]],
          ["pol_now", 2, ["every"]],
          ["pol_now", 2, ["every", "founder"]],
        ]);
        console.info("p: a stored policy, its window, version, selection and merged rules");

        // A rule by blueprint and category waits while the item's own Catalog facts can still arrive: with no row
        // (K1), before its publication (K2) and after its stream stopped (K4). It does not where the price rules
        // it out anyway (K3), nor for an item that is known (K5).
        const catalogKey = "marketplace-catalog-item-projection:catalog:v4";
        const later: Record<string, Data> = {
          K1: { catalogItemId: "cat_6" },
          K2: { catalogItemId: "cat_7" },
          K3: { catalogItemId: "cat_6", priceAmount: "4.99" },
          K4: { catalogItemId: "cat_8" },
          K5: { catalogItemId: "cat_2" },
          K6: { catalogItemId: "cat_2" },
        };
        const added = async (label: string) => {
          await listed(label, label, 1, { evidence: pair, ...later[label] }, short);
          await stocked(label, 1);
        };
        await sellers(
          `INSERT INTO marketplace_catalog_items (catalog_item_id,title,status)
            VALUES ('cat_7','Draft','draft'),('cat_8','Stopped','published')`,
          [],
        );
        await sellers(
          `INSERT INTO event_projection_blocked_streams (projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,state,updated_at)
            VALUES ($1,'catalog.item-cat_8',1,1,1,'retrying',now()),($1,'catalog.item-cat_2',1,1,1,'resolved',now()),
              ('another-projection:catalog:v1','catalog.item-cat_2',1,1,1,'blocked',now())`,
          [catalogKey],
        );
        for (const label of ["K1", "K2", "K3", "K4", "K5"]) await added(label);
        note("k", await probe());
        await ts();
        await parity();
        expect(await standing("K1", "K2", "K3", "K4", "K5")).toEqual([
          "publication-unavailable",
          "publication-unavailable",
          "on",
          "publication-unavailable",
          "on",
        ]);
        // While the copy is rebuilt nothing is sure but a rule that already matches.
        await sellers(
          `INSERT INTO marketplace_catalog_items (catalog_item_id,title,blueprint_id,category_ids,status)
            VALUES ('cat_6','Card','bpt_1','["ctg_2"]','published')`,
          [],
        );
        await sellers("UPDATE marketplace_catalog_items SET status='published' WHERE catalog_item_id='cat_7'", []);
        await sellers("DELETE FROM event_projection_blocked_streams WHERE stream_id LIKE 'catalog.item-%'", []);
        const copy = (state: string, rebuilding: number | null) =>
          sellers(
            `UPDATE event_projection_group_generations SET state=$1,rebuilding_generation=$2
              WHERE projection_name='marketplace-catalog-item-projection'`,
            [state, rebuilding],
          );
        await copy("rebuilding", 2);
        for (const label of ["K1", "K2", "K4"]) await moved(label, 0);
        await added("K6");
        note("k-rebuilding", await probe());
        await ts();
        await parity();
        expect(await standing("K1", "K2", "K4", "K6")).toEqual([
          "evidence-incomplete",
          "publication-unavailable",
          "publication-unavailable",
          "publication-unavailable",
        ]);
        // A checkpoint past its recovery marker says that a crash emptied the rows.
        await copy("active", null);
        await sellers(
          `INSERT INTO event_subscription_checkpoints (checkpoint_key,projection_name,source_context_name,subscription_version,last_global_position,updated_at)
            VALUES ($1,'marketplace-catalog-item-projection','catalog',4,5,now())`,
          [catalogKey],
        );
        await moved("K6", 0);
        note("k-lost", await probe());
        await ts();
        await parity();
        expect(await standing("K6")).toEqual(["publication-unavailable"]);
        await sellers(
          `INSERT INTO event_projection_recovery_markers (projection_kind,projection_key,last_global_position,updated_at)
            VALUES ('subscription',$1,5,now())`,
          [catalogKey],
        );
        for (const label of ["K2", "K4", "K6"]) await moved(label, 0);
        note("k-known", await probe());
        await ts();
        await parity();
        expect(await standing("K2", "K4", "K6")).toEqual(["on", "on", "on"]);
        await sellers("DELETE FROM platform_policy_documents", []);
        console.info("k: a listing waits for the Catalog facts a rule asks about");

        // A location's facts apply over a row of an earlier version, and over one without a version that is no
        // newer than they are.
        const places = [
          ["n1", null, "2000-01-01T00:00:00Z"],
          ["n2", null, "2099-01-01T00:00:00Z"],
          ["n3", 0, "2099-01-01T00:00:00Z"],
          ["n4", 3, "2000-01-01T00:00:00Z"],
          ["n5", null, "2000-01-01T00:00:00Z"],
          ["n6", null, "2099-01-01T00:00:00Z"],
          ["n7", 1, "2099-01-01T00:00:00Z"],
        ] as const;
        for (const [id, version, updatedAt] of places) {
          await sellers(
            `INSERT INTO marketplace_supply_locations (storage_location_id,account_id,name,ship_from_code,ship_from_address,last_stream_version,updated_at)
              VALUES ($1,'acc_seller','Kept','OLD','{}',$2,$3)`,
            [id, version, updatedAt],
          );
          await located(id);
          if (id < "n4") continue;
          await located(id, "updated", { name: "Moved" });
          if (id !== "n7") await located(id, "archived");
        }
        note("l", await probe());
        await ts();
        await parity();
        const { rows: placed } = await native.query(
          `SELECT storage_location_id AS id,name,is_archived AS archived,last_stream_version AS version
            FROM marketplace_supply_locations WHERE storage_location_id LIKE 'n_' ORDER BY 1`,
        );
        expect(placed.map((row) => Object.values(row as object))).toEqual([
          ["n1", "Main", false, 1],
          ["n2", "Kept", false, null],
          ["n3", "Main", false, 1],
          ["n4", "Kept", false, 3],
          ["n5", "Moved", true, 3],
          ["n6", "Kept", false, null],
          ["n7", "Moved", false, 2],
        ]);
        console.info("l: a location row takes no fact older than it");

        // Listings an exact repricing request still holds. The write closes the
        // listing to new requests, gives each open request a final outcome and
        // releases what it held: M as it is paused, N as it goes back on sale.
        await listed("M", "M", 1);
        await listed("N", "N", 1, {}, short);
        await reserved("M", "m", "OPEN");
        await reserved("N", "n", "COMMITTED");
        await stocked("M", 0);
        await stocked("N", 1);
        note("r", await probe());
        note("r-again", await probe());
        for (let i = 0; i < 3; i++) await ts();
        await parity();
        expect(await standing("M", "N")).toEqual(["inventory-capacity", "on"]);
        expect((await predicates(native)).reservations.map((row) => Object.values(row as object).slice(2, 4))).toEqual([
          ["RELEASED", "ABORTED"],
          ["RELEASED", "COMMITTED"],
        ]);
        expect((await quarantineDetail(native)).blocked).toEqual([]);
        // R's request has no terminal, so nobody can say how it ends. The group
        // waits without a quarantine, and goes on once the request has one.
        await listed("R", "R", 1);
        const settledAs = await reserved("R", "r");
        await stocked("R", 0);
        const waits = await events(native);
        note("r-pending", await probe());
        expect(await events(native)).toEqual(waits);
        expect((await quarantineDetail(native)).poison).toEqual([]);
        await settledAs("COMMITTED");
        note("r-settled", await probe());
        note("r-settled-again", await probe());
        for (let i = 0; i < 2; i++) await ts();
        await parity();
        expect(await standing("R")).toEqual(["inventory-capacity"]);
        console.info("r: a reserved listing is settled before it is written");

        // A lost recovery marker replays every fact. The rows already hold the
        // newest version of each, so a listing off sale that now fits, or waits
        // for something else, is all a replay can still write.
        const lost = async () => {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        };
        const incumbentRecovers = async () => {
          let outcome = "completed";
          await leased(otherControl, "marketplace-inventory-supply-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, source).group, ctx),
          ).catch((error: unknown) => {
            outcome = error instanceof Error ? error.message : "rejected";
          });
          return outcome;
        };
        await lost();
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentRecovers());
        await parity();
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        const kept = await events(native);
        const keptRows = await supply(native);
        console.info("f: replay settles as the incumbent's does");

        // An operator's rebuild replays even a current group, and by now nothing is left to write.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await events(native)).toEqual(kept);
        expect(await supply(native)).toEqual(keptRows);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // A value no command writes stops the native group and quarantines
        // nothing. Once the fact holds one it reads, it goes on.
        await stocked("Y", 1, { accountId: { id: "acc_seller" } });
        note("t-stalled", await probe());
        expect((await quarantineDetail(native)).poison).toEqual([]);
        expect(await supply(native)).toEqual(keptRows);
        const correct = (streamId: string, expression: string) =>
          source.query(`UPDATE event_store_events SET payload=${expression} WHERE stream_id=$1 AND stream_version=1`, [
            streamId,
          ]);
        await correct(item("Y"), `payload||'{"accountId":"acc_seller"}'`);
        note("t-corrected", await probe());
        await ts();
        await parity();
        console.info("t: a value this port does not bind stalls without a quarantine");

        // What PostgreSQL and the commands refuse, each on its own stream: a
        // location without an address, an item without an account (deferring a later fact), a quantity that is
        // not a number, a time that is none, a listing with an event it does not
        // know, and a seller with one. KK keeps moving.
        await located("loc_3", "created", { shipFromAddress: undefined });
        await stocked("1Q", 1, { accountId: undefined });
        await moved("1Q", 1);
        await held("2Q", "S", 1, { quantity: "many" });
        await held("3Q", "S", 0);
        await hold("3Q", "released", { releasedAt: "soon", releaseReason: "manual" });
        await listed("4Q", "4Q", 1, {}, ["archived", {}]);
        await stocked("4Q", 0);
        await listed("5Q", "5Q", 1, { accountId: "acc_odd" }, short);
        await seller("acc_odd", ["resting", { accountId: "acc_odd" }]);
        await stocked("5Q", 1);
        await listed("KK", "KK", 1);
        await stocked("KK", 0);
        note("d", await probe());
        await ts();
        await parity();
        expect(await standing("KK")).toEqual(["inventory-capacity"]);
        note(
          "d-blocked",
          JSON.stringify(
            (await quarantineDetail(native)).blocked.map((b) => [
              (b.stream_id as string).slice(-2),
              b.deferred_event_count,
            ]),
          ),
        );
        const retryIncumbent = async (streamId: string) =>
          String(
            (
              await leased(otherControl, "marketplace-inventory-supply-incumbent", (ctx) =>
                incumbent(inc, source).runner.retryBlockedStream(streamId, ctx),
              )
            ).state,
          );
        note("d-retry", await probe({ retry: item("4Q") }));
        note("d-retry-incumbent", await retryIncumbent(item("4Q")));
        note("d-retry-none", await probe({ retry: item("S") }));
        await parity();
        // 6Q goes back on sale with fewer units in stock than it may sell.
        await listed("6Q", "1Q", 3, {}, short);
        await correct(item("1Q"), `payload||'{"accountId":"acc_seller"}'`);
        await correct("inventory.hold-2Q", `payload||'{"quantity":1}'`);
        for (const streamId of [item("1Q"), "inventory.hold-2Q"]) {
          note("d-late-" + streamId.slice(-2), await probe({ retry: streamId }));
          note("d-late-incumbent-" + streamId.slice(-2), await retryIncumbent(streamId));
        }
        await parity();
        expect(await standing("6Q", "C")).toEqual(["on", "inventory-capacity"]);
        console.info("d: refusals quarantine the same streams; a retry applies the fact and what it deferred");

        // A lost recovery marker with blocked streams: both replay and complete no rebuild.
        await lost();
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await incumbentRecovers());
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 7 6",
        "a-freed=applied 12 5",
        "a-more=applied 17 5",
        "a-again=applied 18 1",
        "s=applied 22 4",
        "u=applied 25 3",
        "u-back=applied 26 1",
        "q=applied 29 3",
        "q-short=applied 30 1",
        "q-shorter=applied 32 2",
        "q-back=applied 34 2",
        "b-incumbent=1",
        "b-native=applied 36 1",
        "b-again=applied 37 1",
        "w=applied 39 2",
        "c=applied 51 12",
        "c-again=applied 63 12",
        "c-ready=applied 75 12",
        "p=applied 81 6",
        "k=applied 86 5",
        "k-rebuilding=applied 90 4",
        "k-lost=applied 91 1",
        "k-known=applied 94 3",
        "l=applied 108 14",
        "r=applied 110 2",
        "r-again=applied 110 0",
        "r-pending=page refused",
        "r-settled=applied 111 1",
        "r-settled-again=applied 111 0",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 111 0",
        "g-steps=reset,completed",
        "g-after=applied 111 0",
        "t-stalled=page refused",
        "t-corrected=applied 112 1",
        "d=applied 121 9",
        'd-blocked=[["2Q",0],["3Q",0],["1Q",1],["4Q",0],["5Q",0],["_3",0]]',
        "d-retry=still blocked",
        "d-retry-incumbent=still-blocked",
        "d-retry-none=already resolved",
        "d-late-1Q=resolved",
        "d-late-incumbent-1Q=resolved",
        "d-late-2Q=resolved",
        "d-late-incumbent-2Q=resolved",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'marketplace.marketplace-inventory-supply-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
