import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import {
  bootstrapContextDatabase,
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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channelsModule } from "../../../index";
import { deriveChannelListingId } from "../domain/canonical";

const name = "channel_desired_state_runner_parity";
const projection = "channel-listing-desired-state-reaction";
const keys = [
  projection + ":marketplace:v1",
  projection + ":catalog:v1",
  projection + ":inventory:v2",
  projection + ":channels:v1",
] as const;
// The groups that write down what a listing is composed from, in the order of their sources.
const factsKeys = [
  "channel-marketplace-publication-facts:marketplace:v1",
  "channel-catalog-publication-facts:catalog:v2",
  "channel-inventory-publication-facts:inventory:v2",
  "channel-owned-publication-state:channels:v1",
] as const;
const leaseName = "projection-group:channels." + projection;
// Channels reads the events it appends, so its reader and the target's writer share a schema.
const logins = [
  ["marketplace", "desired_marketplace_reader", "desired_marketplace_events"],
  ["catalog", "desired_catalog_reader", "desired_catalog_events"],
  ["inventory", "desired_inventory_reader", "desired_inventory_events"],
  ["channels", "desired_channels_reader", "desired_native"],
  ["target", "desired_target_writer", "desired_native"],
  ["control", "desired_lease_writer", "desired_control"],
] as const;
const roles = logins.map(([, role]) => role);
const schemas = [
  "desired_marketplace_events",
  "desired_catalog_events",
  "desired_inventory_events",
  "desired_native",
  "desired_control",
  "desired_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.CHANNEL_DESIRED_STATE_RUNNER_URL,
    marker = process.env.CHANNEL_DESIRED_STATE_RUNNER_MARKER,
    binary = process.env.CHANNEL_DESIRED_STATE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNEL_DESIRED_STATE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channel_desired_state_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channel_desired_state_runner_parity$/u.test(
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
    throw new Error("invalid desired state runner fixture");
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
          [name, "channel-desired-state-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, [, role, schema]] of logins.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const [marketplace, catalog, inventory, native, control, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  const sources = { marketplace, catalog, inventory };
  for (const [source, events] of Object.entries(sources)) {
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
    await events.query(
      `GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO desired_${source}_reader`,
    );
  }
  for (const target of [native, inc]) await bootstrapContextDatabase(channelsModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // An eBay binding's row holds the seller's encrypted identity, which this group does not read.
  await native.query(`GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO desired_channels_reader;
        GRANT SELECT ON channels_connection_facts,channels_connection_publication_settings,channels_listing_publication_facts,
          channels_seller_availability_facts,channels_inventory_item_facts,channels_inventory_hold_facts,
          channels_catalog_item_category_facts,channels_external_catalog_item_reference_facts,
          channels_external_product_reference_facts,channels_channel_listing_links,platform_policy_documents,
          channel_inventory_snapshots,channel_inventory_snapshot_rows TO desired_target_writer;
        GRANT SELECT (binding_id,account_id,current_connection_id) ON channels_ebay_seller_bindings TO desired_target_writer;
        GRANT SELECT (connection_id,account_id,setup_generation) ON channels_ebay_seller_setup TO desired_target_writer;
        GRANT SELECT (binding_id,connection_id,account_id,state) ON channels_ebay_listing_checks TO desired_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channels_inventory_allocation_facts,channel_outbound_lanes,channel_outbound_operations TO desired_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO desired_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO desired_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO desired_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO desired_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO desired_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO desired_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO desired_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

type Sources = Record<"marketplace" | "catalog" | "inventory", PgTransactionalPool>;
// The worker builds the four reactions from Channels' manifest and its services.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = channelsModule.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: async () => {
      throw new Error("Unexpected sale authoring");
    },
  });
  const matches = channelsModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => [s.sourceContextName, s.handlerKind])).toEqual([
    ["marketplace", "reaction"],
    ["catalog", "reaction"],
    ["inventory", "reaction"],
    ["channels", "reaction"],
  ]);
  const runners = matches.map((s) =>
    createSubscriptionRunner(
      "channels",
      target,
      s.sourceContextName === "channels" ? target : sources[s.sourceContextName as keyof Sources],
      s,
    ),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(runners.map((r) => r.checkpointBatchSize)).toEqual([1, 1, 1, 1]);
  const groups = (channelsModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "channels",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...channelsModule,
          eventSubscriptions: [],
          eventReactions: channelsModule.eventReactions?.filter((r) => r.reactionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1, handlerKind: "reaction" });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the desired state lease");
  return result.result;
}
const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const checkpoints = (db: PgQueryable) =>
  all(
    db,
    `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY array_position($2::text[],checkpoint_key)`,
    [projection, keys],
  );
// Every column of the target's events in the order of their positions. An id
// and a time are the appender's own: an id must have the store's shape, and an
// event one time.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT global_position::text,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,
        payload,metadata::text AS metadata,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,trace_state,
        event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent
        FROM event_store_events ORDER BY global_position`,
  );
// A time is the writer's own, so each is only checked to be recent.
const recent = (column: string) =>
  `CASE WHEN o.${column} IS NOT NULL THEN o.${column} BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' END AS ${column}`;
// Every column of the lanes and their operations. One the reaction wrote names
// its own event, whose id also derives the operation's.
const lanes = async (db: PgQueryable) => ({
  lanes: await all(db, "SELECT * FROM channel_outbound_lanes ORDER BY connection_id,channel_listing_id"),
  operations: await all(
    db,
    `SELECT CASE WHEN o.operation_id='cop_'||left(encode(sha256(convert_to(o.connection_id,'UTF8')||'\\x00'::bytea||
          convert_to(o.channel_listing_id,'UTF8')||'\\x00'::bytea||convert_to(e.event_id,'UTF8')),'hex'),40)
          THEN 'derived' ELSE o.operation_id END AS operation,
        o.connection_id,o.channel_listing_id,o.listing_id,o.operation_kind,o.operation_origin,o.listing_revision::text,
        o.source_desired_state_sequence::text,o.payload,o.payload_digest,o.status,o.revision::text,o.attempt_id,
        o.claim_generation::text,o.claimant_kind,o.claim_owner_id,o.reservation_id,o.claimed_until,o.attempt_count,
        o.staged_hold_count,o.last_rejection_code,o.terminal_reason,o.link_write_state,o.source_stream_id,
        o.source_stream_version::text,o.source_desired_state_hash,o.first_claimed_at,${recent("terminal_at")},${recent("enqueued_at")},
        o.next_attempt_at=o.enqueued_at AS due,o.source_global_position=e.global_position AS at_event,
        o.source_occurred_at=e.occurred_at AS when_it_occurred
        FROM channel_outbound_operations o LEFT JOIN event_store_events e ON e.event_id=o.source_event_id
        ORDER BY o.connection_id,o.channel_listing_id,o.source_desired_state_sequence,o.operation_origin`,
  ),
});
const allocations = (db: PgQueryable) => all(db, "SELECT * FROM channels_inventory_allocation_facts ORDER BY item_id");
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// The row count of every table: a reaction that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL ") + " ORDER BY name",
  );
}
// Each side mints the ids of the Channels events it appends.
const ownId = "CASE WHEN projection_key LIKE '%:channels:%' THEN 'own' ELSE event_id END AS event_id";
const ledger = (db: PgQueryable) =>
  all(
    db,
    `SELECT projection_key,${ownId},stream_id,stream_version,global_position,event_type,status FROM event_subscription_applications ORDER BY projection_key,global_position`,
  );
// Every deterministic column. Only error_message differs by design.
const quarantine = async (db: PgQueryable) => ({
  blocked: await all(
    db,
    "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
  ),
  poison: await all(
    db,
    `SELECT projection_key,${ownId},projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position`,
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channel-desired-state-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = Object.fromEntries(
        logins.map(([key, role], i) => {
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
          return [key, u.href];
        }),
      );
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
          if (result.length > 512) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ ...urls, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("desired state runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 384) throw new Error("invalid runner receipt");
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
  "keeps a seller's channel listings natively with the incumbent's runs, desired states, lanes, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing desired state fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { sources, native, control, inc, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const append = async (
        db: PgTransactionalPool,
        streamId: string,
        eventType: string,
        payload: JsonObject,
        account = "account-1",
      ) => {
        await createPostgresEventStore({ pool: db }).appendToStream({
          streamId,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_desired_fixture",
            audit: { performedByUserId: "usr_" + eventType.split(".")[0], forAccountId: account },
          } as EventStoreContext,
          events: [{ eventType, payload }],
        });
      };
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      // Facts of the four sources. Channels' own go to each side's store.
      const marketplace = (listing: string, kind: string, payload: JsonObject = {}) =>
        append(sources.marketplace, "marketplace.listing-" + listing, "marketplace.listing." + kind, payload);
      const availability = (kind: string, accountId: unknown = "account-1") =>
        append(
          sources.marketplace,
          "marketplace.seller-listing-availability-" + String(accountId),
          "marketplace.seller-listing-availability." + kind,
          { accountId: accountId as never },
        );
      const catalog = (item: string, kind: string) =>
        append(sources.catalog, "catalog.item-" + item, "catalog.catalog-item." + kind, {});
      const inventory = (kind: string, payload: JsonObject, stream = "inventory.fixture-" + kind) =>
        append(sources.inventory, stream, "inventory." + kind, payload);
      const channels = async (streamId: string, eventType: string, payload: JsonObject, account?: string) => {
        for (const db of [native, inc]) await append(db, streamId, "channels." + eventType, payload, account);
      };
      const configured = (connectionId: string) =>
        channels(
          "channels.channel-publication-configuration-" + connectionId,
          "channel-publication-configuration.settings-replaced",
          { connectionId },
        );

      // The facts Channels' other projections keep, as they store them.
      const put = async (table: string, key: string, row: Record<string, unknown>) => {
        const names = Object.keys(row);
        const keys = key.split(",");
        await onBoth(
          `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map((_, i) => "$" + (i + 1)).join(",")})
            ON CONFLICT (${key}) DO UPDATE SET ${names
              .filter((n) => !keys.includes(n))
              .map((n) => `${n}=EXCLUDED.${n}`)
              .join(",")}`,
          names.map((n) => row[n]),
        );
      };
      const at = "2026-12-01T00:00:00Z";
      const connected = (id: string, over: Record<string, unknown> = {}) =>
        put("channels_connection_facts", "connection_id", {
          connection_id: id,
          account_id: "account-1",
          provider_key: "tcgplayer",
          environment: "sandbox",
          status: "active",
          updated_at: at,
          connection_stream_version: 1,
          ...over,
        });
      const settings = (id: string, over: Record<string, unknown> = {}) =>
        put("channels_connection_publication_settings", "connection_id", {
          connection_id: id,
          title_prefix: "",
          title_suffix: "",
          description_footer: "",
          category_allowlist: "null",
          excluded_listing_ids: "[]",
          updated_at: at,
          last_stream_version: 1,
          publish_quantity_cap: null,
          low_stock_withhold_units: null,
          price_increase_percent: null,
          minimum_price_amount_minor: null,
          unmatched_condition: null,
          ...over,
        });
      const stocked = (item: string, total: number, over: Record<string, unknown> = {}) =>
        put("channels_inventory_item_facts", "item_id", {
          item_id: item,
          account_id: "account-1",
          catalog_item_id: "catalog-1",
          storage_location_id: null,
          total_quantity: total,
          updated_at: at,
          item_stream_version: 1,
          ...over,
        });
      const held = (hold: string, item: string, quantity: number, status = "active") =>
        put("channels_inventory_hold_facts", "hold_id", {
          hold_id: hold,
          item_id: item,
          quantity,
          status,
          updated_at: at,
          hold_stream_version: 1,
        });
      const revisions = new Map<string, number>();
      const listed = (listing: string, over: Record<string, unknown> = {}) => {
        const revision = (revisions.get(listing) ?? 0) + 1;
        revisions.set(listing, revision);
        return put("channels_listing_publication_facts", "listing_id", {
          listing_id: listing,
          account_id: "account-1",
          inventory_item_id: "item-" + listing,
          catalog_item_id: "catalog-1",
          price_amount: "20.00",
          price_currency_code: "USD",
          channel_prices: null,
          quantity_cap: 10,
          selected_options: "[]",
          selected_option_key: "",
          listing_status: "active",
          pause_reason: null,
          item_title: "Synthetic \u00e9 item",
          item_subtitle: null,
          product_summary: null,
          graded_card: null,
          updated_at: at,
          listing_stream_version: revision,
          ...over,
        });
      };
      const referenced = (item: string, key: string, over: Record<string, unknown> = {}) =>
        put("channels_external_catalog_item_reference_facts", "provider_key,external_key", {
          provider_key: "tcgplayer",
          external_key: key,
          catalog_item_id: item,
          link_state: "linked",
          updated_at: at,
          reference_stream_version: 1,
          ...over,
        });
      const categorized = (item: string, category: string, assigned = true) =>
        put("channels_catalog_item_category_facts", "catalog_item_id,category_id", {
          catalog_item_id: item,
          category_id: category,
          assigned,
          updated_at: at,
          catalog_item_stream_version: 1,
        });
      /** What a publication reports of the listing's newest desired state. */
      const report = async (connectionId: string, listing: string, outcome?: JsonObject) => {
        const channelListingId = deriveChannelListingId(connectionId, listing);
        const streamId = "channels.channel-listing-" + channelListingId;
        const [last] = await all(
          native,
          "SELECT payload FROM event_store_events WHERE stream_id=$1 AND event_type LIKE '%.desired-state-changed' ORDER BY stream_version DESC LIMIT 1",
          [streamId],
        );
        const desired = last!.payload as JsonObject;
        return {
          streamId,
          payload: {
            connectionId,
            channelListingId,
            operationId: "cop_fixture",
            reportedDesiredStateSequence: desired.desiredStateSequence!,
            reportedListingRevision: desired.listingRevision!,
            reportedDesiredStateHash: desired.desiredStateHash!,
            outcome: outcome ?? { kind: "succeeded", externalListingId: "external-" + listing },
            adoption: "identity-and-state-applied",
          } as JsonObject,
        };
      };
      const reported = async (connectionId: string, listing: string, outcome?: JsonObject) => {
        const { streamId, payload } = await report(connectionId, listing, outcome);
        await channels(streamId, "channel-listing.publication-recorded", payload);
      };

      /** How far the group that writes a source's facts down has come. This spec writes them itself. */
      const written = async (key: (typeof factsKeys)[number], position: number) => {
        const [projectionName, source, version] = key.split(":");
        await onBoth(
          `INSERT INTO event_subscription_checkpoints (checkpoint_key,projection_name,source_context_name,subscription_version,last_global_position,updated_at)
            VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position=EXCLUDED.last_global_position`,
          [key, projectionName, source, Number(version!.slice(1)), position],
        );
        await onBoth(
          `INSERT INTO event_projection_recovery_markers (projection_kind,projection_key,last_global_position,updated_at)
            VALUES ('subscription',$1,$2,now()) ON CONFLICT (projection_kind,projection_key) DO UPDATE SET last_global_position=EXCLUDED.last_global_position`,
          [key, position],
        );
      };
      const everything = 1_000_000_000;
      for (const key of factsKeys) await written(key, everything);

      let seen = 0;
      /** What the reaction appended since the last look, in few words. */
      const news = async () => {
        const rows = await all(
          native,
          "SELECT global_position::int AS position,event_type,payload FROM event_store_events WHERE global_position>$1 ORDER BY global_position",
          [seen],
        );
        seen = Number(rows.at(-1)?.position ?? seen);
        return rows
          .map(({ event_type, payload }) => {
            const p = payload as Record<string, unknown> & {
              draft?: { price: { amountMinor: number }; quantity: number };
              delist?: {
                lastPublishedPrice: { amountMinor: number };
                lastPublishedQuantity: number;
                delistReasons: string[];
              };
              outcome?: { kind: string; processedCount?: number };
            };
            switch (String(event_type).split(".").slice(1).join(".")) {
              case "channel-listing-reconciliation.run-enqueued":
                return `run ${String(p.connectionId)}/${String(p.scope)}:${String(p.scopeKey)}`;
              case "channel-listing-reconciliation.chunk-drained":
                return p.toCursor ? `chunk ${String(p.processedCount)}` : "restart";
              case "channel-listing-reconciliation.run-settled":
                return [p.outcome!.kind, p.outcome!.processedCount].filter((v) => v !== undefined).join(" ");
              case "channel-listing.desired-state-changed":
                return p.draft
                  ? `${String(p.intent)} ${String(p.listingId)} ${p.draft.price.amountMinor}x${p.draft.quantity}`
                  : p.delist
                    ? `delist ${String(p.listingId)} ${p.delist.lastPublishedPrice.amountMinor}x${p.delist.lastPublishedQuantity} ${p.delist.delistReasons.join("+")}`
                    : "";
              case "channel-listing.publication-blocked":
                return `blocked ${String(p.listingId)} ${(p.reasons as string[]).join("+")}`;
              default:
                return "";
            }
          })
          .filter(Boolean)
          .join("; ");
      };

      const ts = (db = inc, c = otherControl) =>
        leased(c, "desired-incumbent", (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "desired-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended)
          expect(event).toMatchObject({ tenant_id: "tnt_desired_fixture", minted: true, one_time: true, recent: true });
        expect(await heads(native)).toEqual(await heads(inc));
        expect(await lanes(native)).toEqual(await lanes(inc));
        expect(await allocations(native)).toEqual(await allocations(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
        expect(await counts(native)).toEqual(await counts(inc));
      }
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
        return receipt;
      };
      await withProbe(config, passwords, async (probe) => {
        // What a pass applied and left blocked of Marketplace, Catalog, Inventory and Channels.
        const tally = (receipt: string, ended = "applied") => {
          const members = [...receipt.matchAll(/:(\d+):(\d+)(?= |$)/gu)].map(
            (m) => [Number(m[1]), Number(m[2])] as const,
          );
          return members.length > 0 && receipt.startsWith(ended) ? members : undefined;
        };
        // Native passes until nothing is left: a pass appends facts the next one reads.
        const drained = async () => {
          const applied: number[] = [];
          for (let i = 0; i < 20; i++) {
            const receipt = await probe();
            const members = tally(receipt);
            if (!members) return receipt;
            members.forEach(([processed], n) => (applied[n] = (applied[n] ?? 0) + processed));
            if (members.every(([processed]) => processed === 0)) {
              const blocked = members.map(([, count]) => count);
              return applied.join(",") + (blocked.some(Boolean) ? " blocked " + blocked.join(",") : "");
            }
          }
          return "never settled";
        };
        const incumbentDrained = async (db = inc, c = otherControl) => {
          for (let i = 0; i < 20; i++) if ((await ts(db, c)).processed === 0) return;
          throw new Error("the incumbent never settled");
        };
        // Every fact, natively and then by the incumbent over the same facts.
        const both = async (tag: string) => {
          const applied = await drained();
          await incumbentDrained();
          note(tag, applied + " | " + (await news()));
          await parity();
        };
        // Recovery steps until one settles or refuses, starting after `first`.
        const recoverUntilSettled = async (first?: string) => {
          const steps = first ? [first] : [];
          const settled = (step: string) =>
            step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
          for (let i = 0; i < 12 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
          return steps.map((step) => (step.startsWith("recovery ") ? step : step.split(" ")[0])).join(",");
        };
        const incumbentSync = async () => {
          let settled = "completed";
          await leased(otherControl, "desired-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, sources), ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };
        const retryIncumbent = async (key: string, stream: string) =>
          (
            await leased(otherControl, "desired-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === key)!
                .retryBlockedStream(stream, ctx),
            )
          ).state;

        await both("empty");

        // One listing from its publication to its end, by each fact that can change it.
        await connected("a");
        await settings("a");
        await referenced("catalog-1", "product:1");
        await listed("l-a");
        await stocked("item-l-a", 4);
        await marketplace("l-a", "created", { listingId: "l-a" });
        await both("a-published");
        await marketplace("l-a", "published");
        await both("a-same");
        await listed("l-a", { price_amount: "21.5" });
        await marketplace("l-a", "price-updated");
        await both("a-repriced");
        await reported("a", "l-a");
        await marketplace("l-a", "quantity-cap-updated");
        await both("a-reported");
        await held("hold-1", "item-l-a", 1);
        await inventory("hold.placed", { itemId: "item-l-a", holdId: "hold-1" });
        await both("a-held");
        await settings("a", { price_increase_percent: 7, publish_quantity_cap: 2 });
        await configured("a");
        await both("a-raised");
        await reported("a", "l-a");
        await held("hold-1", "item-l-a", 4);
        await inventory("hold.extended", { holdId: "hold-1" });
        await both("a-sold-out");
        await reported("a", "l-a");
        await inventory("item.adjusted", { itemId: "item-l-a" });
        await both("a-delisted");
        await held("hold-1", "item-l-a", 4, "released");
        await inventory("hold.released", { holdId: "hold-1" });
        await both("a-back");
        await reported("a", "l-a", { kind: "rejected", code: "validation" });
        await inventory("item.created", { itemId: "item-l-a" });
        await both("a-refused");
        console.info("a: a listing is published, updated, taken off and put back");

        // Every setting and stored fact a composition reads.
        await settings("a", { category_allowlist: '["cards",7,"sealed"]' });
        await categorized("catalog-1", "cards");
        await categorized("catalog-1", "slabs", false);
        await configured("a");
        await both("b-allowed");
        await categorized("catalog-1", "slabs");
        await catalog("catalog-1", "category-assigned");
        await both("b-category");
        await settings("a", { category_allowlist: "[]" });
        await configured("a");
        await both("b-nothing-allowed");
        await settings("a", { excluded_listing_ids: '["other","l-a",null]' });
        await configured("a");
        await both("b-excluded");
        await settings("a", { low_stock_withhold_units: 4 });
        await configured("a");
        await both("b-withheld");
        await settings("a", { title_prefix: "p", title_suffix: "s", description_footer: "f" });
        for (const [version, status, kind] of [
          [1, "unavailable", "disabled"],
          [2, "available", "enabled"],
        ] as const) {
          await put("channels_seller_availability_facts", "account_id", {
            account_id: "account-1",
            status,
            updated_at: at,
            availability_stream_version: version,
          });
          await availability(kind);
          await both("b-" + status);
        }
        const graded = {
          gradingCompany: "PSA",
          grade: "10",
          certificationNumber: "1",
          population: { populationAtGrade: 12, populationHigher: 0, source: "s", asOf: null },
          conditionDescriptors: ["Gem \u00e9"],
        };
        const options = [
          { dimensionId: " b ", optionId: "2" },
          { dimensionId: "a", optionId: "\u00e9" },
          { dimensionId: " ", optionId: "1" },
        ];
        for (const [tag, over] of [
          ["draft", { listing_status: "draft" }],
          ["paused", { listing_status: "paused", pause_reason: "seller" }],
          ["dark", { listing_status: "paused", pause_reason: "channel-inbound-dark" }],
          ["euro", { price_currency_code: "EUR" }],
          ["unpriced", { price_amount: null }],
          ["no-currency", { price_currency_code: null }],
          ["scarce", { quantity_cap: 0 }],
          ["no-item", { inventory_item_id: "item-unknown" }],
          [
            "graded",
            {
              graded_card: JSON.stringify(graded),
              selected_options: JSON.stringify(options),
              selected_option_key: "a:\u00e9|b:2",
            },
          ],
          ["graded-null", { graded_card: "null" }],
        ] as const) {
          await listed("l-a", over);
          await marketplace("l-a", tag === "paused" ? "paused" : "price-updated");
          await both("b-" + tag);
        }
        await onBoth("DELETE FROM channels_connection_publication_settings WHERE connection_id='a'");
        await referenced("catalog-1", "product:2");
        await configured("a");
        await both("b-unset");
        await settings("a");
        await catalog("catalog-1", "external-catalog-item-reference-linked");
        await both("b-ambiguous");
        for (const key of ["product:1", "product:2"])
          await referenced("catalog-1", key, { link_state: "unlinked", reference_stream_version: 2 });
        await catalog("catalog-1", "external-catalog-item-reference-unlinked");
        await both("b-unlinked");
        await referenced("catalog-1", "product:1");
        // A pause takes nothing down. What changes meanwhile is wanted at once, so resuming adds nothing.
        const turned = async (kind: string, status: string, tag = "b-connection-" + kind) => {
          await connected("a", { status });
          await channels("channels.connection-a", "connection." + kind, { connectionId: "a" });
          await both(tag);
        };
        await turned("paused", "paused");
        await turned("resumed", "active");
        await turned("paused", "paused", "b-connection-paused-again");
        await listed("l-a", { price_amount: "22.00" });
        await marketplace("l-a", "price-updated");
        await both("b-paused-repriced");
        await held("hold-1", "item-l-a", 1);
        await inventory("hold.placed", { itemId: "item-l-a", holdId: "hold-1" });
        await both("b-paused-held");
        await turned("resumed", "active", "b-connection-resumed-changed");
        // One that sells out during a pause is taken off, and is back before the connection is.
        await turned("paused", "paused", "b-connection-paused-sold-out");
        await held("hold-1", "item-l-a", 4);
        await inventory("hold.extended", { holdId: "hold-1" });
        await both("b-paused-sold-out");
        await held("hold-1", "item-l-a", 4, "released");
        await inventory("hold.released", { holdId: "hold-1" });
        await both("b-paused-back");
        await listed("l-a");
        await marketplace("l-a", "price-updated");
        await both("b-paused-as-before");
        await turned("resumed", "active", "b-connection-resumed-as-before");
        await turned("disconnected", "disconnected");
        await turned("connected", "pending-setup");
        await turned("activated", "active");
        await connected("other", { provider_key: "synthetic", account_id: "account-2" });
        await settings("other");
        await listed("l-other", { account_id: "account-2" });
        await marketplace("l-other", "published");
        await both("b-unregistered");
        console.info("b: every setting and stored fact a composition reads");

        // A stock buffer in force, one that is over, one to come, a draft and
        // one nobody can read; then partitions.
        const policy = (
          document: string,
          bufferHoldbackUnits: unknown,
          from: string,
          until: string | null = null,
          status = "active",
        ) =>
          put("platform_policy_documents", "document_id", {
            document_id: document,
            policy_key: "inventory.channel-stock-allocation-buffer",
            context_name: "channels",
            schema_summary: "fixture",
            status,
            value: JSON.stringify({ bufferThresholdUnits: 5, bufferHoldbackUnits }),
            effective_from: from,
            effective_until: until,
            created_at: at,
            updated_at: at,
          });
        const again = async (tag: string) => {
          await inventory("item.adjusted", { itemId: "item-l-a" });
          await both(tag);
        };
        await policy("future", 4, "2999-01-01T00:00:00Z");
        await policy("over", 3, "2026-11-02T00:00:00Z", "2026-11-03T00:00:00Z");
        await policy("draft", 2, "2026-11-02T00:00:00Z", null, "draft");
        await policy("now", 1, "2026-11-01T00:00:00Z");
        await again("c-buffered");
        await policy("odd", "1", "2026-11-04T00:00:00Z");
        await again("c-fallback");
        const allocated = (mode: string, partitions: unknown, item = "item-l-a") =>
          inventory(
            "channel-stock-allocation.set",
            { inventoryItemId: item, accountId: "account-1", mode, partitions: partitions as never },
            "inventory.channel-stock-allocation-" + item,
          );
        await allocated("partitioned", [
          { channelConnectionId: "b", units: 9 },
          { channelConnectionId: "a", units: 3, note: "\u00e9" },
        ]);
        await both("c-partitioned");
        await allocated("partitioned", { b: 1, a: [1.5, 1e21] });
        await both("c-no-partition");
        await allocated("shared-pool", []);
        await both("c-shared");
        await put("channels_inventory_allocation_facts", "item_id", {
          item_id: "item-ahead",
          account_id: "account-1",
          mode: "shared-pool",
          partitions: "[]",
          updated_at: at,
          allocation_stream_version: 9,
        });
        await allocated("partitioned", [], "item-ahead");
        await both("c-older");
        console.info("c: buffers and partitions, and an allocation the projection already has");
        // A price the listing names for the channel is published as it is, and without
        // one there is none, whatever the listing costs here.
        const price = async (tag: string, listing: string, over: Record<string, unknown>) => {
          await listed(listing, over);
          await marketplace(listing, "price-updated");
          await both(tag);
        };
        const names = (prices: JsonObject) => ({ channel_prices: JSON.stringify(prices) });
        await settings("a", { price_increase_percent: 10 });
        await configured("a");
        await both("d-raised");
        await price("d-named", "l-a", names({ tcgplayer: "30.05", ebay: "31.00" }));
        await settings("a", {
          price_increase_percent: 10,
          minimum_price_amount_minor: 9_999,
          unmatched_condition: "skip",
        });
        await configured("a");
        await both("d-ruled");
        await price("d-named-in-euro", "l-a", { ...names({ tcgplayer: "30.05" }), price_currency_code: "EUR" });
        await price("d-named-elsewhere", "l-a", names({ ebay: "31.00" }));
        await price("d-named-nothing", "l-a", names({}));
        await price("d-not-named", "l-a", {});
        await settings("a");
        await configured("a");
        await both("d-as-before");
        console.info("d: a price named for the channel");
        // eBay: the seller's own listing until it is linked, then only while the last scan covers it.
        const ebay = deriveChannelListingId("e", "l-e");
        const existing = (kind: string) =>
          channels("channels.channel-listing-" + ebay, "channel-listing.existing-" + kind, {
            connectionId: "e",
            bindingId: "binding-e",
            channelListingId: ebay,
            listingId: "l-e",
            inventoryItemId: "item-l-e",
            externalListingId: "ebay-1",
            externalOfferId: "offer-1",
            variation: "a".repeat(64),
          });
        const scanned = async (tag: string, over: JsonObject = {}) => {
          const scan = {
            connectionId: "e",
            bindingId: "binding-e",
            setupGeneration: 1,
            heldItems: [],
            heldProducts: [],
            assigned: [],
            unidentified: false,
            legacy: "complete",
            ...over,
          };
          await channels("channels.ebay-listing-scan-binding-e", "ebay-listing-scan.completed", scan, "account-3");
          await both(tag);
        };
        await connected("e", { provider_key: "ebay", account_id: "account-3" });
        await settings("e", { price_increase_percent: 10 });
        await listed("l-e", { account_id: "account-3", catalog_item_id: "catalog-e" });
        await stocked("item-l-e", 3);
        await onBoth(
          `INSERT INTO channels_ebay_seller_bindings
            (binding_id,account_id,environment,subject_fingerprint,subject_key_id,iv,ciphertext,tag,current_connection_id,credential_reference,capabilities)
            VALUES ('binding-e','account-3','sandbox',$1,'fixture',decode(repeat('00',12),'hex'),decode('00','hex'),decode(repeat('00',16),'hex'),'e','fixture','[]')`,
          ["v1:ebay-subject-root-v1:" + "0".repeat(64)],
        );
        await onBoth(
          `INSERT INTO channels_ebay_seller_setup (connection_id,account_id,setup_generation,selection,selected_at)
            VALUES ('e','account-3',1,'{"connectionId":"e","setupGeneration":1}',$1)`,
          [at],
        );
        await scanned("e-own");
        await existing("managed");
        await stocked("item-l-e", 0);
        await scanned("e-sold-out");
        await stocked("item-l-e", 3);
        await scanned("e-linked");
        await reported("e", "l-e", {
          kind: "succeeded",
          externalListingId: "ebay-1",
          externalOfferId: "offer-2",
          providerRevision: "r1",
        });
        const assigned = (listingId: string) => [
          { inventoryItemId: "item-l-e", listingId, connectionId: "e", managed: true },
        ];
        await scanned("e-held", { heldItems: ["item-l-e"] });
        await scanned("e-elsewhere", { assigned: assigned("l-x") });
        await scanned("e-unidentified", { unidentified: true });
        await scanned("e-assigned", { unidentified: true, assigned: assigned("l-e") });
        await scanned("e-generation", { setupGeneration: 2 });
        await put("channels_external_product_reference_facts", "provider_key,external_key", {
          provider_key: "ebay",
          external_key: "epid-1",
          catalog_item_id: "catalog-e",
          selected_options: "[]",
          selected_option_key: "",
          link_state: "linked",
          updated_at: at,
          reference_stream_version: 1,
        });
        await scanned("e-held-product", { heldProducts: ["epid-1"] });
        await onBoth(
          "INSERT INTO channels_ebay_listing_checks (binding_id,account_id,connection_id,fence,state) VALUES ('binding-e','account-3','e','f','checking')",
        );
        await scanned("e-checking");
        await onBoth("UPDATE channels_ebay_listing_checks SET state='complete'");
        await channels("channels.ebay-listing-check-binding-e", "ebay-listing-check.finished", { connectionId: "e" });
        await both("e-checked");
        const sellers = { account_id: "account-3", catalog_item_id: "catalog-e" };
        await price("e-named", "l-e", { ...sellers, ...names({ tcgplayer: "30.05", ebay: "31.00" }) });
        await price("e-named-elsewhere", "l-e", { ...sellers, ...names({ tcgplayer: "30.05" }) });
        await price("e-not-named", "l-e", sellers);
        await existing("ended");
        await scanned("e-ended");
        console.info("e: an eBay listing is composed once it is linked and while the last scan covers it");

        // TCGplayer: a listing needs Catalog's name for it until it is linked to
        // the row the seller already had, which no offer names.
        const row = (kind: string) => {
          const channelListingId = deriveChannelListingId("t", "l-t");
          return channels("channels.channel-listing-" + channelListingId, "channel-listing.existing-" + kind, {
            connectionId: "t",
            channelListingId,
            listingId: "l-t",
            inventoryItemId: "item-l-t",
            externalListingId: "row-" + "\u00e9".repeat(508),
            externalOfferId: null,
          });
        };
        const own = (over: Record<string, unknown> = {}) =>
          listed("l-t", { account_id: "account-9", catalog_item_id: "catalog-t", ...over });
        const told = async (tag: string) => {
          await marketplace("l-t", "price-updated");
          await both(tag);
        };
        await connected("t", { account_id: "account-9" });
        await settings("t");
        await own();
        await stocked("item-l-t", 2);
        await told("t-unlinked");
        await referenced("catalog-t", "row:1");
        await referenced("catalog-t", "row:2");
        await told("t-ambiguous");
        await row("managed");
        await told("t-managed");
        await stocked("item-l-t", 0);
        await told("t-sold-out");
        await settings("t", { excluded_listing_ids: '["l-t"]' });
        await told("t-excluded");
        await settings("t", { category_allowlist: "[]" });
        await told("t-category");
        await settings("t");
        await own({ price_amount: null });
        await told("t-unpriced");
        await own();
        await told("t-priced");
        await row("ended");
        await told("t-ended");
        console.info("t: a TCGplayer row the seller already had stops once it is sold out, unless they left it out");

        // What a lane already holds: a repair and a repeated push give way, one
        // in flight stays, and a newer operation wins.
        const lane = deriveChannelListingId("a", "l-lane");
        const operation = (id: string, over: Record<string, unknown> = {}) =>
          put("channel_outbound_operations", "operation_id", {
            operation_id: id,
            connection_id: "a",
            channel_listing_id: lane,
            listing_id: "l-lane",
            operation_kind: "update",
            operation_origin: "repush",
            listing_revision: 1,
            source_desired_state_sequence: 1,
            payload: "{}",
            payload_digest: "0".repeat(64),
            status: "pending",
            revision: 3,
            next_attempt_at: at,
            source_event_id: id,
            source_stream_id: "fixture",
            source_stream_version: 1,
            source_global_position: 1,
            source_desired_state_hash: "0".repeat(64),
            source_occurred_at: at,
            enqueued_at: at,
            ...over,
          });
        const changed = async (tag: string, price: string) => {
          await listed("l-lane", { price_amount: price });
          await marketplace("l-lane", "price-updated");
          await both(tag);
        };
        const lanesNow = async () =>
          (await lanes(native)).operations
            .filter((o) => o.channel_listing_id === lane)
            .map((o) =>
              [o.operation, o.source_desired_state_sequence, o.status, o.revision, o.terminal_reason].join(":"),
            )
            .join(" ");
        await stocked("item-l-lane", 2);
        await changed("f-first", "1");
        await operation("repush", { attempt_id: "kept" });
        await operation("repair", { operation_origin: "reconciliation-repair" });
        await onBoth(
          `UPDATE channel_outbound_operations SET attempt_count=2,last_rejection_code='rate-limited',staged_hold_count=1,
            first_claimed_at=$1,claim_generation=4 WHERE channel_listing_id=$2 AND operation_origin='desired-state'`,
          [at, lane],
        );
        await changed("f-superseded", "2");
        note("f-replaced", await lanesNow());
        await onBoth(
          `UPDATE channel_outbound_operations SET status='in-flight',attempt_id='attempt',claimant_kind='inline',claim_owner_id='owner',
            claimed_until='2999-01-01T00:00:00Z' WHERE channel_listing_id=$1 AND operation_origin='desired-state'`,
          [lane],
        );
        await changed("f-in-flight", "3");
        note("f-behind", await lanesNow());
        await operation("newer", {
          status: "succeeded",
          terminal_at: at,
          source_desired_state_sequence: 40,
          source_stream_version: 40,
        });
        await changed("f-newer", "4");
        note("f-kept", await lanesNow());
        console.info("f: a lane's next operation");

        // Facts that arrive together start a run again, and a run goes a hundred listings at a time.
        const many = Array.from({ length: 205 }, (_, i) => "m-" + String(i).padStart(3, "0"));
        await connected("m", { account_id: "account-4" });
        await settings("m");
        await stocked("item-many", 5);
        for (const listing of many)
          await listed(listing, { account_id: "account-4", inventory_item_id: "item-many", quantity_cap: 3 });
        const counted = async (tag: string) => {
          await both(tag);
          const said = receipts.pop()!.slice(tag.length + 1);
          note(tag, said.replace(/publish m-\d+ 2000x3; /gu, ""));
        };
        await inventory("item.adjusted", { itemId: "item-many" });
        await probe();
        const started = Date.now();
        await probe();
        console.info(`g: a native pass that composes 100 listings took ${Date.now() - started} ms`);
        await counted("g-many");
        for (let i = 0; i < 3; i++) await inventory("item.adjusted", { itemId: "item-many" });
        await counted("g-again");
        // A run whose chunks counted listings that are gone fails.
        const [ran] = await all(
          native,
          "SELECT stream_id,max(stream_version)::int AS version FROM event_store_events WHERE stream_id=(SELECT stream_id FROM event_store_events WHERE payload->>'scopeKey'='item-many' LIMIT 1) GROUP BY 1",
        );
        const scope = String(ran!.stream_id);
        const runId = `clr_${scope.slice("channels.channel-listing-reconciliation-scope-".length)}_${Number(ran!.version) + 1}`;
        for (const [kind, payload] of [
          ["run-enqueued", { connectionId: "m", scope: "inventory-item", scopeKey: "item-many" }],
          ["chunk-drained", { fromCursor: null, toCursor: "m-200", processedCount: 999, remaining: true }],
        ] as const)
          await channels(scope, "channel-listing-reconciliation." + kind, { runId, ...payload });
        await both("g-miscounted");
        console.info("g: a run restarts, goes a hundred at a time, and fails when its count is off");
        // One fact for several connections of one seller, and facts that touch nothing.
        await connected("a2");
        await settings("a2", { excluded_listing_ids: '["l-a"]' });
        await marketplace("l-a", "withdrawn");
        await marketplace("ignored", "created", { listingId: "l-a" });
        await marketplace("unknown", "auto-unlisted");
        await marketplace("l-a", "operator-unlisted");
        await availability("enabled");
        await availability("enabled", 7);
        await catalog("catalog-idle", "external-product-reference-linked");
        await catalog("catalog-1", "external-product-reference-unlinked");
        await inventory("hold.expired", { holdId: "hold-unknown" });
        await inventory("hold.consumed", {});
        await inventory("item.created", { itemId: "" });
        await inventory("item.created", {});
        await channels("channels.connection-gone", "connection.disconnected", { connectionId: "gone" });
        await both("h");
        console.info("h: each of a seller's connections, and facts nothing hangs on");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await listed("l-a", { price_amount: "30" });
        await marketplace("l-a", "price-updated");
        await catalog("catalog-1", "category-assigned");
        await inventory("item.adjusted", { itemId: "item-l-a" });
        await configured("a2");
        await incumbentDrained(native, control);
        await incumbentDrained();
        note("i-incumbent", await news());
        await parity();
        const owners = async () => [...new Set((await checkpoints(native)).map((c) => c.owner))];
        expect(await owners()).toEqual(["desired-incumbent"]);
        await listed("l-a", { price_amount: "31" });
        await marketplace("l-a", "price-updated");
        await catalog("catalog-1", "category-removed");
        await inventory("item.adjusted", { itemId: "item-l-a" });
        await configured("a2");
        await both("i-native");
        expect(await owners()).toEqual(["desired-state-native"]);
        console.info("i: handback to the incumbent and back on one fenced target");

        // A fact whose payload is no object stalls both.
        await marketplace("array", "published");
        const payload = (value: string) =>
          sources.marketplace.query(
            "UPDATE event_store_events SET payload=$1 WHERE stream_id='marketplace.listing-array'",
            [value],
          );
        await payload("[]");
        note("j-stall", await probe());
        await expect(ts()).rejects.toThrow();
        await payload("{}");
        await both("j-settles");
        console.info("j: a payload that is no object stalls both");

        // A replay enqueues every scope again, as the incumbent's does.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[3]]);
        const before = (await events(native)).length;
        note("k-steps", await recoverUntilSettled());
        note("k-incumbent", await incumbentSync());
        await drained();
        await incumbentDrained();
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("k-appended", String((await events(native)).length - before));
        await news();
        note("k-current", await probe({ step: "recover" }));
        console.info("k: a replay appends what the incumbent's does");

        // A change waits for the group that writes it down, and records nothing meanwhile. Nobody
        // who sells this item has a channel, so its changes ask for no run.
        await listed("l-idle", { account_id: "account-idle", catalog_item_id: "catalog-idle" });
        const head = async (stream: string) => {
          for (const db of [sources.marketplace, sources.catalog, sources.inventory, native]) {
            const [found] = await all(
              db,
              "SELECT max(global_position)::int AS position FROM event_store_events WHERE stream_id=$1",
              [stream],
            );
            if (found!.position !== null) return Number(found!.position);
          }
          throw new Error("no fact on " + stream);
        };
        const waits = async (tag: string, key: (typeof factsKeys)[number], stream: string) => {
          const position = await head(stream);
          await written(key, position - 1);
          const receipt = await probe();
          note(tag, tally(receipt, "waiting")?.join(" ") ?? receipt);
          await expect(ts()).rejects.toThrow(`${key.split(":")[0]} has not applied `);
          await parity();
          // At the change itself the group has applied it.
          await written(key, position);
          await both(tag + "-written");
          await written(key, everything);
        };
        await listed("l-a", { price_amount: "32" });
        await marketplace("l-a", "price-updated");
        await waits("m-marketplace", factsKeys[0], "marketplace.listing-l-a");
        await catalog("catalog-idle", "category-assigned");
        await waits("m-catalog", factsKeys[1], "catalog.item-catalog-idle");
        await inventory("item.adjusted", { itemId: "item-l-a" });
        await waits("m-inventory", factsKeys[2], "inventory.fixture-item.adjusted");
        await configured("a2");
        await waits("m-channels", factsKeys[3], "channels.channel-publication-configuration-a2");
        // An import can keep one source waiting for as long as it runs. What the later ones say is
        // applied meanwhile, by either runtime and also when the other had the pass before.
        await catalog("catalog-idle", "category-assigned");
        await written(factsKeys[1], (await head("catalog.item-catalog-idle")) - 1);
        const goesOn = async (tag: string, left: number) => {
          await stocked("item-l-a", left);
          await inventory("item.adjusted", { itemId: "item-l-a" });
          const applied = [0, 0, 0, 0];
          for (let i = 0; i < 6; i++) {
            const members = tally(await probe(), "waiting");
            expect(members).toHaveLength(4);
            members!.forEach(([processed], n) => (applied[n]! += processed));
            // The incumbent reports the wait once nothing else is left.
            const incumbentPass = ts();
            if (i < 5) await incumbentPass.catch((error) => expect(String(error)).toContain("has not applied "));
            else await expect(incumbentPass).rejects.toThrow("has not applied ");
          }
          note(tag, applied.join(",") + " | " + (await news()));
          await parity();
          await expect(ts(native, control)).rejects.toThrow("has not applied ");
          await parity();
        };
        await goesOn("m-goes-on", 3);
        await goesOn("m-goes-on-again", 2);
        // Handed back with changes left to apply, and taken over again.
        await stocked("item-l-a", 3);
        await inventory("item.adjusted", { itemId: "item-l-a" });
        const untilItWaits = async (db: typeof native, c: typeof control) => {
          let passes = 0;
          for (; passes < 20; passes++) {
            const waited = await ts(db, c).then(
              () => "",
              (error: unknown) => String(error),
            );
            if (!waited) continue;
            expect(waited).toContain("has not applied ");
            break;
          }
          expect(passes).toBeGreaterThan(0);
          expect(passes).toBeLessThan(20);
        };
        await untilItWaits(native, control);
        await untilItWaits(inc, otherControl);
        note("m-handed-back", await news());
        await parity();
        await goesOn("m-taken-over", 1);
        await written(factsKeys[1], everything);
        await both("m-went-on");
        // What the group appends itself, and an eBay listing fact, wait for nothing.
        await written(factsKeys[3], 0);
        await listed("l-a", { price_amount: "33" });
        await marketplace("l-a", "price-updated");
        await inventory("item.adjusted", { itemId: "item-l-a" });
        await channels("channels.ebay-listing-check-m", "ebay-listing-check.finished", { connectionId: "gone" });
        await both("m-own");
        await written(factsKeys[3], everything);
        console.info("m: a change waits for the group that writes it down");

        // A rebuild replays the other sources while one waits, and completes only once none does.
        await catalog("catalog-idle", "category-assigned");
        await written(factsKeys[1], (await head("catalog.item-catalog-idle")) - 1);
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        const heldOpen = async (tag: string) => {
          note(tag, await recoverUntilSettled());
          note(tag + "-incumbent", (await incumbentSync()).replace(/evt_\w+/u, "it"));
          for (const db of [native, inc])
            expect(await generation(db)).toMatchObject({ state: "rebuilding", rebuilding: true });
          await parity();
        };
        await heldOpen("p-waits");
        await news();
        await stocked("item-l-a", 2);
        await inventory("item.adjusted", { itemId: "item-l-a" });
        await heldOpen("p-goes-on");
        note("p-sent", await news());
        await written(factsKeys[1], everything);
        note("p-completes", await recoverUntilSettled());
        note("p-completes-incumbent", await incumbentSync());
        expect(await generation(native)).toEqual(await generation(inc));
        await both("p-after");
        console.info("p: a rebuild with a source that waits replays the others and completes after the wait");

        // One that has stopped on the change's stream does not catch up, so the stream stops here too.
        const stoppedAt = (position: number, state = "blocked") =>
          onBoth(
            `INSERT INTO event_projection_blocked_streams (projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,state,updated_at)
              VALUES ($1,'marketplace.listing-l-a',$2,1,$2,$3,now())
              ON CONFLICT (projection_key,stream_id) DO UPDATE SET first_blocked_global_position=EXCLUDED.first_blocked_global_position,state=EXCLUDED.state`,
            [factsKeys[0], position, state],
          );
        await stoppedAt(everything);
        await listed("l-a", { price_amount: "34" });
        await marketplace("l-a", "price-updated");
        await both("m-later");
        await stoppedAt((await head("marketplace.listing-l-a")) + 1);
        await listed("l-a", { price_amount: "35" });
        await marketplace("l-a", "price-updated");
        await listed("l-lane", { price_amount: "5" });
        await marketplace("l-lane", "price-updated");
        await both("m-stopped");
        // The sources after the stopped one go on, by either runtime over the same rows.
        await stocked("item-l-a", 2);
        await inventory("item.adjusted", { itemId: "item-l-a" });
        await both("m-stopped-goes-on");
        await incumbentDrained(native, control);
        await stocked("item-l-a", 1);
        await inventory("item.adjusted", { itemId: "item-l-a" });
        await both("m-stopped-goes-on-again");
        const ofListing = { retry: "marketplace.listing-l-a", checkpoint: keys[0] };
        note("m-retry", await probe(ofListing));
        note("m-retry-incumbent", await retryIncumbent(keys[0], ofListing.retry));
        await parity();
        await stoppedAt(0, "resolved");
        note("m-resolved", await probe(ofListing));
        note("m-resolved-incumbent", await retryIncumbent(keys[0], ofListing.retry));
        note("m-composed", await news());
        await parity();
        await both("m-caught-up");
        console.info("m: a stream its facts have stopped on stops here too, and the others go on");

        // Another change to the same listing or run is recorded while the reaction decides:
        // nothing of the fact is kept, no stream stops, and it is applied again. The native pass does
        // that by itself, so its receipt already counts the fact; the incumbent's next pass does it.
        const overtaken = async <T>(
          db: PgTransactionalPool,
          [streamId, eventType, payload]: readonly [string, string, JsonObject],
          pass: () => Promise<T>,
        ) => {
          const other = await db.connect();
          try {
            await other.query("BEGIN");
            await other.query("SELECT FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", [streamId]);
            const passed = pass();
            passed.catch(() => undefined);
            for (let waited = 0; ; waited++) {
              const [waiting] = await all(
                pools.admin,
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
              );
              if (waiting) break;
              if (waited > 400) throw new Error("the pass never waited for " + streamId);
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
            // Only now: the store's append fence keeps a real append's position from being passed over.
            await other.query(
              `WITH last AS (SELECT * FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version DESC LIMIT 1),
                moved AS (UPDATE event_store_streams SET current_version=current_version+1,updated_at=now() WHERE stream_id=$1 RETURNING current_version)
                INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,occurred_at,recorded_at,performed_by_user_id,for_account_id)
                SELECT $4,$1,moved.current_version,last.tenant_id,last.stream_context_name,last.stream_category,$2,$3,now(),now(),'usr_channels','account-1' FROM last,moved`,
              [
                streamId,
                "channels." + eventType,
                JSON.stringify(payload),
                "evt_0" + randomBytes(13).toString("hex").slice(1).toUpperCase(),
              ],
            );
            await other.query("COMMIT");
            return await passed;
          } catch (error) {
            await other.query("ROLLBACK");
            throw error;
          } finally {
            other.release();
          }
        };
        const overtakes = async (tag: string, reason: string, change: readonly [string, string, JsonObject]) => {
          const receipt = await overtaken(native, change, () => probe());
          note(tag, tally(receipt)?.join(" ") ?? receipt);
          await expect(overtaken(inc, change, () => ts())).rejects.toThrow(reason);
          expect(await quarantine(native)).toEqual(await quarantine(inc));
          await both(tag + "-again");
        };
        await listed("l-a", { price_amount: "36" });
        await marketplace("l-a", "price-updated");
        const published = await report("a", "l-a");
        await overtakes("o-listing", "was recorded first.", [
          published.streamId,
          "channel-listing.publication-recorded",
          published.payload,
        ]);
        const [connection] = await all(
          native,
          "SELECT stream_id,max(stream_version)::int AS version FROM event_store_events WHERE stream_id=(SELECT stream_id FROM event_store_events WHERE payload->>'scope'='connection' AND payload->>'scopeKey'='a2' LIMIT 1) GROUP BY 1",
        );
        const run = String(connection!.stream_id);
        const enqueued = (after: number) => ({
          runId: `clr_${run.slice("channels.channel-listing-reconciliation-scope-".length)}_${Number(connection!.version) + after}`,
          connectionId: "a2",
          scope: "connection",
          scopeKey: "a2",
        });
        await channels(run, "channel-listing-reconciliation.run-enqueued", enqueued(1));
        await overtakes("o-run", "was asked for again during a page.", [
          run,
          "channel-listing-reconciliation.run-enqueued",
          enqueued(2),
        ]);
        console.info("o: a listing or run another change got to first is decided again");

        // A Catalog Item nobody sells asks for nothing, so its changes don't wait. A listing of one
        // waits for them instead, and meanwhile a channel shows no more of it than it did.
        const catalogUpTo = (position: number) => written(factsKeys[1], position);
        /** What the group that writes a listing's creation down keeps of it. */
        const creationWritten = async (listing: string) => {
          const [event] = await all(
            sources.marketplace,
            "SELECT event_id,global_position FROM event_store_events WHERE stream_id=$1 AND stream_version=1",
            ["marketplace.listing-" + listing],
          );
          await onBoth(
            `INSERT INTO event_subscription_applications
              (projection_key,event_id,stream_id,stream_version,global_position,event_type,status,started_at,updated_at)
              VALUES ($1,$2,$3,1,$4,'marketplace.listing.created','applied',now(),now())`,
            [factsKeys[0], event!.event_id, "marketplace.listing-" + listing, event!.global_position],
          );
        };
        /** Catalog changes an item before a seller lists it, and only the listing is written down. */
        const listedEarly = async (listing: string, item: string, over: Record<string, unknown> = {}) => {
          const before = await head("catalog.item-catalog-idle");
          await catalogUpTo(before);
          await catalog(item, "category-assigned");
          await both("w-passed-" + listing);
          await listed(listing, { account_id: "account-w", catalog_item_id: item, ...over });
          await stocked("item-" + listing, 4, { account_id: over.account_id ?? "account-w" });
          await marketplace(listing, "created", { listingId: listing });
          await creationWritten(listing);
        };
        /** Passes of both while a source waits, until nothing else is left. */
        const meanwhile = async (tag: string) => {
          const applied = [0, 0, 0, 0];
          for (let i = 0; i < 7; i++) {
            const receipt = await probe();
            const members = tally(receipt, "waiting");
            if (!members) throw new Error(tag + ": " + receipt);
            members.forEach(([processed], n) => (applied[n]! += processed));
            const incumbentPass = ts();
            const waiting = /has not applied |is too far behind to tell /u;
            if (i < 6) await incumbentPass.catch((error) => expect(String(error)).toMatch(waiting));
            else await expect(incumbentPass).rejects.toThrow(waiting);
          }
          note(tag, applied.join(",") + " | " + (await news()));
          await parity();
        };
        const sold = async (tag: string, listing: string, left: number, look = meanwhile, account = "account-w") => {
          await stocked("item-" + listing, left, { account_id: account });
          await inventory("item.adjusted", { itemId: "item-" + listing });
          await look(tag);
        };
        await connected("w", { account_id: "account-w" });
        await settings("w", { category_allowlist: '["allowed"]' });
        await listedEarly("l-w", "catalog-w");
        await meanwhile("w-waits");
        await sold("w-unlinked", "l-w", 3);
        await referenced("catalog-w", "row:w");
        await categorized("catalog-w", "left-out");
        await catalogUpTo(everything);
        await both("w-created");
        // The facts start again from the first event, but what this item needs is still there.
        await catalogUpTo(0);
        await settings("w");
        await listed("l-known", { account_id: "account-w", catalog_item_id: "catalog-w" });
        await stocked("item-l-known", 1, { account_id: "account-w" });
        await marketplace("l-known", "created", { listingId: "l-known" });
        await both("w-known");
        console.info("w: a new listing waits for the changes of its own card that nobody waited for");

        // One the seller already had there, first as the channel shows it, then as it was last sent.
        await onBoth(
          `INSERT INTO channel_inventory_snapshots (snapshot_id,snapshot_generation,connection_id,provider_key,surface,
              parsed_row_count,completeness,ingested_at,captured_at,captured_at_source)
            SELECT 'snapshot-'||n,n,'w','tcgplayer',CASE n WHEN 3 THEN 'staged' ELSE 'live' END,1,'unverified',now(),now(),'ingest'
            FROM generate_series(1,3) AS n`,
        );
        await onBoth(
          `INSERT INTO channel_inventory_snapshot_rows (snapshot_id,snapshot_generation,connection_id,provider_key,surface,
              external_key,condition_text,total_quantity,pending_quantity_delta,price_amount_text,price_amount_minor,currency,
              reference_columns,row_number,ingested_at,captured_at,captured_at_source)
            SELECT 'snapshot-'||n,n,'w','tcgplayer',CASE n WHEN 3 THEN 'staged' ELSE 'live' END,'product:1','Near Mint',
              CASE n WHEN 2 THEN 5 ELSE 9 END,0,'11.11',CASE n WHEN 2 THEN 1111 ELSE 9999 END,'USD','{}',2,now(),now(),'ingest'
            FROM generate_series(1,3) AS n`,
        );
        const manages = (listing: string, externalListingId: string) => {
          const channelListingId = deriveChannelListingId("w", listing);
          return channels("channels.channel-listing-" + channelListingId, "channel-listing.existing-managed", {
            connectionId: "w",
            channelListingId,
            listingId: listing,
            inventoryItemId: "item-" + listing,
            externalListingId,
            externalOfferId: null,
          });
        };
        await listedEarly("l-row", "catalog-row");
        await manages("l-row", "tcgplayer:9:product:1:9:Near Mint");
        await sold("w-row-more", "l-row", 6);
        await sold("w-row-same", "l-row", 5);
        await sold("w-row-fewer", "l-row", 4);
        await listed("l-row", { account_id: "account-w", catalog_item_id: "catalog-row", price_amount: "30" });
        await sold("w-row-price", "l-row", 4);
        await sold("w-row-fewer-again", "l-row", 3);
        await reported("w", "l-row", { kind: "succeeded", externalListingId: "tcgplayer:9:product:1:9:Near Mint" });
        await sold("w-row-more-again", "l-row", 6);
        // A category that is refused keeps a lower quantity from no channel, and ends nothing yet.
        await settings("w", { category_allowlist: "[]" });
        await sold("w-row-refused", "l-row", 3);
        await sold("w-row-refused-fewer", "l-row", 2);
        await settings("w");
        await sold("w-row-gone", "l-row", 0);
        await sold("w-row-back", "l-row", 1);
        await categorized("catalog-row", "allowed");
        await catalogUpTo(everything);
        await both("w-row-created");
        // One the export doesn't name goes out as it is, and a paused connection ends it.
        await listedEarly("l-unnamed", "catalog-unnamed");
        await manages("l-unnamed", "tcgplayer:9:product:2:0:");
        await sold("w-unnamed", "l-unnamed", 4);
        await connected("w", { account_id: "account-w", status: "disconnected" });
        await sold("w-disconnected", "l-unnamed", 4);
        await connected("w", { account_id: "account-w" });
        await catalogUpTo(everything);
        await both("w-unnamed-created");
        // One on eBay goes out at the price and quantity its seller confirmed, and then only down.
        await listedEarly("l-ebay", "catalog-ebay", { account_id: "account-3" });
        const onEbay = deriveChannelListingId("e", "l-ebay");
        await channels("channels.channel-listing-" + onEbay, "channel-listing.existing-managed", {
          connectionId: "e",
          bindingId: "binding-e",
          channelListingId: onEbay,
          listingId: "l-ebay",
          inventoryItemId: "item-l-ebay",
          externalListingId: "ebay-2",
          externalOfferId: "offer-3",
          variation: "b".repeat(64),
        });
        await sold("w-ebay", "l-ebay", 4, meanwhile, "account-3");
        await sold("w-ebay-more", "l-ebay", 6, meanwhile, "account-3");
        await sold("w-ebay-fewer", "l-ebay", 2, meanwhile, "account-3");
        await sold("w-ebay-gone", "l-ebay", 0, meanwhile, "account-3");
        await sold("w-ebay-back", "l-ebay", 1, meanwhile, "account-3");
        await catalogUpTo(everything);
        await both("w-ebay-created");
        console.info("w: a listing a channel has only goes down while its creation waits");

        // The facts have stopped on the card, so the new listing stops too until both are retried.
        const stoppedOn = (state: string, position: number) =>
          onBoth(
            `INSERT INTO event_projection_blocked_streams (projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,state,updated_at)
              VALUES ($1,'catalog.item-catalog-stopped',$2,1,$2,$3,now())
              ON CONFLICT (projection_key,stream_id) DO UPDATE SET state=EXCLUDED.state`,
            [factsKeys[1], position, state],
          );
        await listedEarly("l-stopped", "catalog-stopped");
        await stoppedOn("blocked", await head("catalog.item-catalog-stopped"));
        await catalogUpTo(everything);
        await both("w-stopped");
        await sold("w-stopped-unlinked", "l-stopped", 3, both);
        await manages("l-stopped", "tcgplayer:9:product:1:9:Near Mint");
        await sold("w-stopped-fewer", "l-stopped", 2, both);
        await sold("w-stopped-more", "l-stopped", 9, both);
        const ofStopped = { retry: "marketplace.listing-l-stopped", checkpoint: keys[0] };
        note("w-retry", await probe(ofStopped));
        note("w-retry-incumbent", await retryIncumbent(keys[0], ofStopped.retry));
        await parity();
        await stoppedOn("resolved", 0);
        note("w-resolved", await probe(ofStopped));
        note("w-resolved-incumbent", await retryIncumbent(keys[0], ofStopped.retry));
        note("w-composed", await news());
        await both("w-stopped-after");

        // Where the ledger no longer reaches back to what the facts have written down, an item
        // without any may have had a change.
        await catalogUpTo(await head("catalog.item-catalog-idle"));
        for (const item of ["catalog-trimmed", "catalog-later"]) await catalog(item, "category-assigned");
        await both("w-passed-both");
        await onBoth("DELETE FROM event_subscription_applications WHERE projection_key=$1 AND global_position<=$2", [
          keys[1],
          await head("catalog.item-catalog-trimmed"),
        ]);
        await listed("l-trimmed", { account_id: "account-w", catalog_item_id: "catalog-trimmed" });
        await stocked("item-l-trimmed", 1, { account_id: "account-w" });
        await marketplace("l-trimmed", "created", { listingId: "l-trimmed" });
        await meanwhile("w-trimmed");
        await referenced("catalog-trimmed", "row:trimmed");
        await both("w-trimmed-known");
        await catalogUpTo(everything);
        console.info("w: a new listing stops with its card's facts, and waits where the ledger can't tell");

        // What the incumbent refuses quarantines the fact's stream until it is corrected.
        await listed("l-bad", { selected_option_key: "not:derived" });
        await stocked("item-l-bad", 1);
        await marketplace("l-bad", "published");
        await marketplace("l-bad", "price-updated");
        await both("l");
        const blocked = async () =>
          (await quarantine(native)).blocked
            .filter((b) => b.state !== "resolved")
            .map((b) => [b.stream_id, b.state, b.deferred_event_count].join(":"))
            .join(" ");
        note("l-blocked", await blocked());
        const stream = "marketplace.listing-l-bad";
        note("l-retry", await probe({ retry: stream, checkpoint: keys[0] }));
        note("l-retry-incumbent", await retryIncumbent(keys[0], stream));
        await parity();
        await listed("l-bad");
        note("l-corrected", await probe({ retry: stream, checkpoint: keys[0] }));
        note("l-corrected-incumbent", await retryIncumbent(keys[0], stream));
        note("l-composed", await news());
        await parity();
        note("l-none", await probe({ retry: "marketplace.listing-l-a", checkpoint: keys[0] }));
        note("l-foreign", await probe({ retry: stream, checkpoint: "other:marketplace:v1" }));
        console.info("l: what the incumbent refuses quarantines the stream until it is corrected");

        const corrected = async (
          tag: string,
          key: (typeof keys)[number],
          on: PgQueryable[],
          id: string,
          value: JsonObject,
        ) => {
          await both(tag);
          note(tag + "-blocked", await blocked());
          for (const db of on)
            await db.query("UPDATE event_store_events SET payload=$1 WHERE stream_id=$2", [JSON.stringify(value), id]);
          note(tag + "-corrected", await probe({ retry: id, checkpoint: key }));
          note(tag + "-incumbent", await retryIncumbent(key, id));
          await parity();
        };
        await allocated("neither", [], "item-odd");
        await corrected("l-mode", keys[2], [sources.inventory], "inventory.channel-stock-allocation-item-odd", {
          inventoryItemId: "item-odd",
          accountId: "account-1",
          mode: "shared-pool",
          partitions: [],
        });
        const odd = "channels.channel-listing-reconciliation-scope-odd";
        await channels(odd, "channel-listing-reconciliation.run-enqueued", { runId: "not-a-run" });
        await corrected("l-run", keys[3], [native, inc], odd, { runId: `clr_${"0".repeat(64)}_1` });
        await channels("channels.channel-listing-odd", "channel-listing.desired-state-changed", { intent: "remove" });
        await both("l-desired");
        await append(sources.catalog, "catalog.other-x", "catalog.catalog-item.category-assigned", {});
        await both("l-stream");
        note("l-left", await blocked());
        console.info("l: each source's refused fact is quarantined");

        // A lost marker with a blocked stream: neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("n-steps", await recoverUntilSettled());
        note("n-incumbent", await incumbentSync());
        const unfinished = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(unfinished);
        expect(await generation(inc)).toEqual(unfinished);
        console.info("n: a reset with a blocked stream leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native passes applied of Marketplace, Catalog, Inventory and Channels, then what they appended.
const RECEIPTS = [
  "empty=0,0,0,0 | ",
  "a-published=1,0,0,1 | publish l-a 2000x4",
  "a-same=1,0,0,0 | ",
  "a-repriced=1,0,0,1 | publish l-a 2150x4",
  "a-reported=1,0,0,0 | ",
  "a-held=0,0,1,3 | run a/inventory-item:item-l-a; update l-a 2150x3; complete 1",
  "a-raised=0,0,0,4 | run a/connection:a; update l-a 2301x2; complete 1",
  "a-sold-out=0,0,1,3 | run a/inventory-item:item-l-a; delist l-a 2301x2 sold-out; complete 1",
  "a-delisted=0,0,1,2 | run a/inventory-item:item-l-a; complete 1",
  "a-back=0,0,1,3 | run a/inventory-item:item-l-a; update l-a 2301x2; complete 1",
  "a-refused=0,0,1,2 | run a/inventory-item:item-l-a; complete 1",
  "b-allowed=0,0,0,4 | run a/connection:a; update l-a 2150x4; complete 1",
  "b-category=0,1,0,3 | run a/catalog-item:catalog-1; delist l-a 2301x0 category-not-allowed; complete 1",
  "b-nothing-allowed=0,0,0,3 | run a/connection:a; complete 1",
  "b-excluded=0,0,0,4 | run a/connection:a; delist l-a 2301x0 listing-excluded; complete 1",
  "b-withheld=0,0,0,4 | run a/connection:a; delist l-a 2301x0 low-stock-withheld; complete 1",
  "b-unavailable=1,0,0,3 | run a/account:account-1; delist l-a 2301x0 seller-unavailable; complete 1",
  "b-available=1,0,0,3 | run a/account:account-1; update l-a 2150x4; complete 1",
  "b-draft=1,0,0,1 | delist l-a 2301x0 listing-not-active",
  "b-paused=1,0,0,1 | delist l-a 2301x0 listing-not-active",
  "b-dark=1,0,0,1 | update l-a 2000x4",
  "b-euro=1,0,0,1 | delist l-a 2301x0 invalid-currency",
  "b-unpriced=1,0,0,1 | delist l-a 2301x0 missing-price",
  "b-no-currency=1,0,0,1 | delist l-a 2301x0 missing-price",
  "b-scarce=1,0,0,1 | delist l-a 2301x0 sold-out",
  "b-no-item=1,0,0,0 | blocked l-a inventory-facts-unavailable",
  "b-graded=1,0,0,1 | update l-a 2000x4",
  "b-graded-null=1,0,0,1 | update l-a 2000x4",
  "b-unset=0,0,0,3 | run a/connection:a; blocked l-a publication-settings-missing; complete 1",
  "b-ambiguous=0,1,0,3 | run a/catalog-item:catalog-1; update l-a 2000x4; complete 1",
  "b-unlinked=0,1,0,2 | run a/catalog-item:catalog-1; complete 1",
  "b-connection-paused=0,0,0,3 | run a/connection:a; complete 1",
  "b-connection-resumed=0,0,0,3 | run a/connection:a; complete 1",
  "b-connection-paused-again=0,0,0,3 | run a/connection:a; complete 1",
  "b-paused-repriced=1,0,0,1 | update l-a 2200x4",
  "b-paused-held=0,0,1,3 | run a/inventory-item:item-l-a; update l-a 2200x3; complete 1",
  "b-connection-resumed-changed=0,0,0,3 | run a/connection:a; complete 1",
  "b-connection-paused-sold-out=0,0,0,3 | run a/connection:a; complete 1",
  "b-paused-sold-out=0,0,1,3 | run a/inventory-item:item-l-a; delist l-a 2301x0 sold-out; complete 1",
  "b-paused-back=0,0,1,3 | run a/inventory-item:item-l-a; update l-a 2200x4; complete 1",
  "b-paused-as-before=1,0,0,1 | update l-a 2000x4",
  "b-connection-resumed-as-before=0,0,0,3 | run a/connection:a; complete 1",
  "b-connection-disconnected=0,0,0,4 | run a/connection:a; delist l-a 2301x0 connection-not-active; complete 1",
  "b-connection-connected=0,0,0,3 | run a/connection:a; complete 1",
  "b-connection-activated=0,0,0,4 | run a/connection:a; update l-a 2000x4; complete 1",
  "b-unregistered=1,0,0,0 | blocked l-other provider-composition-profile-unregistered+inventory-facts-unavailable",
  "c-buffered=0,0,1,3 | run a/inventory-item:item-l-a; update l-a 2000x3; complete 1",
  "c-fallback=0,0,1,3 | run a/inventory-item:item-l-a; update l-a 2000x4; complete 1",
  "c-partitioned=0,0,1,3 | run a/inventory-item:item-l-a; update l-a 2000x3; complete 1",
  "c-no-partition=0,0,1,3 | run a/inventory-item:item-l-a; delist l-a 2301x0 sold-out; complete 1",
  "c-shared=0,0,1,3 | run a/inventory-item:item-l-a; update l-a 2000x4; complete 1",
  "c-older=0,0,1,0 | ",
  "d-raised=0,0,0,4 | run a/connection:a; update l-a 2200x4; complete 1",
  "d-named=1,0,0,1 | update l-a 3005x4",
  "d-ruled=0,0,0,3 | run a/connection:a; complete 1",
  "d-named-in-euro=1,0,0,1 | delist l-a 2301x0 invalid-currency",
  "d-named-elsewhere=1,0,0,1 | delist l-a 2301x0 missing-price",
  "d-named-nothing=1,0,0,1 | delist l-a 2301x0 missing-price",
  "d-not-named=1,0,0,1 | update l-a 2200x4",
  "d-as-before=0,0,0,4 | run a/connection:a; update l-a 2000x4; complete 1",
  "e-own=0,0,0,3 | run e/connection:e; complete 1",
  "e-sold-out=0,0,0,4 | run e/connection:e; delist l-e 2200x0 sold-out; complete 1",
  "e-linked=0,0,0,4 | run e/connection:e; update l-e 2200x3; complete 1",
  "e-held=0,0,0,3 | run e/connection:e; blocked l-e provider-scope-not-current; complete 1",
  "e-elsewhere=0,0,0,3 | run e/connection:e; complete 1",
  "e-unidentified=0,0,0,3 | run e/connection:e; complete 1",
  "e-assigned=0,0,0,4 | run e/connection:e; update l-e 2200x3; complete 1",
  "e-generation=0,0,0,3 | run e/connection:e; blocked l-e provider-scope-not-current; complete 1",
  "e-held-product=0,0,0,3 | run e/connection:e; complete 1",
  "e-checking=0,0,0,3 | run e/connection:e; complete 1",
  "e-checked=0,0,0,4 | run e/connection:e; update l-e 2200x3; complete 1",
  "e-named=1,0,0,1 | update l-e 3100x3",
  "e-named-elsewhere=1,0,0,1 | delist l-e 2200x3 missing-price",
  "e-not-named=1,0,0,1 | update l-e 2200x3",
  "e-ended=0,0,0,3 | run e/connection:e; complete 1",
  "t-unlinked=1,0,0,0 | blocked l-t provider-catalog-item-reference-unlinked",
  "t-ambiguous=1,0,0,0 | blocked l-t provider-catalog-item-reference-ambiguous",
  "t-managed=1,0,0,1 | update l-t 2000x2",
  "t-sold-out=1,0,0,1 | delist l-t 2000x0 sold-out",
  "t-excluded=1,0,0,0 | blocked l-t sold-out+listing-excluded",
  "t-category=1,0,0,0 | blocked l-t sold-out+category-not-allowed",
  "t-unpriced=1,0,0,0 | blocked l-t sold-out+missing-price",
  "t-priced=1,0,0,1 | delist l-t 2000x0 sold-out",
  "t-ended=1,0,0,0 | blocked l-t provider-catalog-item-reference-ambiguous",
  "f-first=1,0,0,1 | publish l-lane 100x2",
  "f-superseded=1,0,0,1 | publish l-lane 200x2",
  "f-replaced=repair:1:failed:4:superseded-by-newer-desired-state repush:1:failed:4:superseded-by-newer-desired-state derived:2:pending:2:",
  "f-in-flight=1,0,0,1 | publish l-lane 300x2",
  "f-behind=repair:1:failed:4:superseded-by-newer-desired-state repush:1:failed:4:superseded-by-newer-desired-state derived:2:in-flight:2: derived:3:pending:1:",
  "f-newer=1,0,0,1 | publish l-lane 400x2",
  "f-kept=repair:1:failed:4:superseded-by-newer-desired-state repush:1:failed:4:superseded-by-newer-desired-state derived:2:in-flight:2: derived:3:pending:1: newer:40:succeeded:3:",
  "g-many=0,0,0,108 | run m/inventory-item:item-many; chunk 100; chunk 100; complete 205",
  "g-again=0,0,3,7 | run m/inventory-item:item-many; run m/inventory-item:item-many; run m/inventory-item:item-many; restart; chunk 100; chunk 100; complete 205",
  "g-miscounted=0,0,0,3 | run m/inventory-item:item-many; chunk 999; failed",
  "h=6,2,4,18 | blocked l-a listing-excluded; run a/account:account-1; run a2/account:account-1; run a/catalog-item:catalog-1; run a2/catalog-item:catalog-1; run m/catalog-item:catalog-1; run other/catalog-item:catalog-1; run gone/connection:gone; complete 2; publish l-lane 400x2; complete 2; complete 2; complete 2; chunk 100; complete 1; complete 0; chunk 100; complete 205",
  "i-incumbent=update l-a 3000x4; run a/catalog-item:catalog-1; run a2/catalog-item:catalog-1; run m/catalog-item:catalog-1; run other/catalog-item:catalog-1; run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; run a2/connection:a2; complete 2; complete 2; chunk 100; complete 1; complete 1; complete 1; complete 2; chunk 100; complete 205",
  "i-native=1,1,1,18 | update l-a 3100x4; run a/catalog-item:catalog-1; run a2/catalog-item:catalog-1; run m/catalog-item:catalog-1; run other/catalog-item:catalog-1; run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; run a2/connection:a2; complete 2; complete 2; chunk 100; complete 1; complete 1; complete 1; complete 2; chunk 100; complete 205",
  "j-stall=source refused",
  "j-settles=1,0,0,0 | ",
  "k-steps=reset,completed",
  "k-incumbent=completed",
  "k-appended=126",
  "k-current=current",
  "m-marketplace=0,0 0,0 0,0 0,0",
  "m-marketplace-written=1,0,0,1 | update l-a 3200x4",
  "m-catalog=0,0 0,0 0,0 0,0",
  "m-catalog-written=0,1,0,0 | ",
  "m-inventory=0,0 0,0 0,0 0,0",
  "m-inventory-written=0,0,1,4 | run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; complete 1; complete 1",
  "m-channels=0,0 0,0 0,0 0,0",
  "m-channels-written=0,0,0,3 | run a2/connection:a2; complete 2",
  "m-goes-on=0,0,1,5 | run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; update l-a 3200x3; complete 1; complete 1",
  "m-goes-on-again=0,0,1,5 | run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; update l-a 3200x2; complete 1; complete 1",
  "m-handed-back=run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; update l-a 3200x3; complete 1; complete 1",
  "m-taken-over=0,0,1,5 | run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; update l-a 3200x1; complete 1; complete 1",
  "m-went-on=0,1,0,0 | ",
  "m-own=1,0,1,8 | update l-a 3300x1; run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; run gone/connection:gone; complete 1; complete 1; complete 0",
  "p-waits=reset,replayed,recovery waits",
  "p-waits-incumbent=channel-catalog-publication-facts has not applied catalog.catalog-item.category-assigned it yet.",
  "p-goes-on=replayed,recovery waits",
  "p-goes-on-incumbent=channel-catalog-publication-facts has not applied catalog.catalog-item.category-assigned it yet.",
  "p-sent=run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; update l-a 3300x2; complete 1; complete 1",
  "p-completes=completed",
  "p-completes-incumbent=completed",
  "p-after=0,0,0,0 | ",
  "m-later=1,0,0,1 | update l-a 3400x2",
  "m-stopped=2,0,0,2 blocked 1,0,0,0 | publish l-lane 500x2; publish l-lane 500x2",
  "m-stopped-goes-on=0,0,1,5 blocked 1,0,0,0 | run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; update l-a 3500x2; complete 1; complete 1",
  "m-stopped-goes-on-again=0,0,1,5 blocked 1,0,0,0 | run a/inventory-item:item-l-a; run a2/inventory-item:item-l-a; update l-a 3500x1; complete 1; complete 1",
  "m-retry=still blocked",
  "m-retry-incumbent=still-blocked",
  "m-resolved=resolved",
  "m-resolved-incumbent=resolved",
  "m-composed=",
  "m-caught-up=0,0,0,0 | ",
  "o-listing=1,0 0,0 0,0 1,0",
  "o-listing-again=0,0,0,0 | update l-a 3600x1",
  "o-run=0,0 0,0 0,0 1,0",
  "o-run-again=0,0,0,3 | run a2/connection:a2; run a2/connection:a2; restart; complete 2",
  "w-passed-l-w=0,1,0,0 | ",
  "w-waits=0,0,0,0 | ",
  "w-unlinked=0,0,1,2 | run w/inventory-item:item-l-w; complete 1",
  "w-created=1,0,0,0 | blocked l-w category-not-allowed",
  "w-known=1,0,0,1 | publish l-known 2000x1",
  "w-passed-l-row=0,1,0,0 | ",
  "w-row-more=0,0,1,2 | run w/inventory-item:item-l-row; complete 1",
  "w-row-same=0,0,1,2 | run w/inventory-item:item-l-row; complete 1",
  "w-row-fewer=0,0,1,3 | run w/inventory-item:item-l-row; update l-row 1111x4; complete 1",
  "w-row-price=0,0,1,2 | run w/inventory-item:item-l-row; complete 1",
  "w-row-fewer-again=0,0,1,3 | run w/inventory-item:item-l-row; update l-row 1111x3; complete 1",
  "w-row-more-again=0,0,1,2 | run w/inventory-item:item-l-row; complete 1",
  "w-row-refused=0,0,1,2 | run w/inventory-item:item-l-row; complete 1",
  "w-row-refused-fewer=0,0,1,3 | run w/inventory-item:item-l-row; update l-row 1111x2; complete 1",
  "w-row-gone=0,0,1,3 | run w/inventory-item:item-l-row; delist l-row 1111x3 sold-out; complete 1",
  "w-row-back=0,0,1,2 | run w/inventory-item:item-l-row; complete 1",
  "w-row-created=1,0,0,1 | update l-row 3000x1",
  "w-passed-l-unnamed=0,1,0,0 | ",
  "w-unnamed=0,0,1,3 | run w/inventory-item:item-l-unnamed; update l-unnamed 2000x4; complete 1",
  "w-disconnected=0,0,1,2 | run w/inventory-item:item-l-unnamed; blocked l-unnamed connection-not-active; complete 1",
  "w-unnamed-created=1,0,0,1 | update l-unnamed 2000x4",
  "w-passed-l-ebay=0,1,0,0 | ",
  "w-ebay=0,0,1,3 | run e/inventory-item:item-l-ebay; update l-ebay 2200x4; complete 1",
  "w-ebay-more=0,0,1,2 | run e/inventory-item:item-l-ebay; complete 1",
  "w-ebay-fewer=0,0,1,3 | run e/inventory-item:item-l-ebay; update l-ebay 2200x2; complete 1",
  "w-ebay-gone=0,0,1,3 | run e/inventory-item:item-l-ebay; delist l-ebay 2200x0 sold-out; complete 1",
  "w-ebay-back=0,0,1,2 | run e/inventory-item:item-l-ebay; complete 1",
  "w-ebay-created=1,0,0,1 | update l-ebay 2200x1",
  "w-passed-l-stopped=0,1,0,0 | ",
  "w-stopped=1,0,0,0 blocked 1,0,0,0 | ",
  "w-stopped-unlinked=0,0,1,2 blocked 1,0,0,0 | run w/inventory-item:item-l-stopped; complete 1",
  "w-stopped-fewer=0,0,1,3 blocked 1,0,0,0 | run w/inventory-item:item-l-stopped; update l-stopped 1111x2; complete 1",
  "w-stopped-more=0,0,1,2 blocked 1,0,0,0 | run w/inventory-item:item-l-stopped; complete 1",
  "w-retry=still blocked",
  "w-retry-incumbent=still-blocked",
  "w-resolved=resolved",
  "w-resolved-incumbent=resolved",
  "w-composed=update l-stopped 2000x9",
  "w-stopped-after=0,0,0,1 | ",
  "w-passed-both=0,2,0,0 | ",
  "w-trimmed=0,0,0,0 | ",
  "w-trimmed-known=1,0,0,1 | publish l-trimmed 2000x1",
  "l=2,0,0,0 blocked 1,0,0,0 | ",
  "l-blocked=marketplace.listing-l-bad:blocked:1",
  "l-retry=still blocked",
  "l-retry-incumbent=still-blocked",
  "l-corrected=resolved",
  "l-corrected-incumbent=resolved",
  "l-composed=publish l-bad 2000x1; publish l-bad 2000x1",
  "l-none=already resolved",
  "l-foreign=retry refused",
  "l-mode=0,0,1,2 blocked 0,0,1,0 | ",
  "l-mode-blocked=inventory.channel-stock-allocation-item-odd:blocked:0",
  "l-mode-corrected=resolved",
  "l-mode-incumbent=resolved",
  "l-run=0,0,0,1 blocked 0,0,0,1 | run undefined/undefined:undefined",
  "l-run-blocked=channels.channel-listing-reconciliation-scope-odd:blocked:0",
  "l-run-corrected=resolved",
  "l-run-incumbent=resolved",
  "l-desired=0,0,0,1 blocked 0,0,0,1 | ",
  "l-stream=0,1,0,0 blocked 0,1,0,1 | ",
  "l-left=catalog.other-x:blocked:0 channels.channel-listing-odd:blocked:0",
  "n-steps=reset,recovery stalled",
  "n-incumbent=Projection group 'channels.channel-listing-desired-state-reaction' cannot complete rebuild with blocked streams.",
];
