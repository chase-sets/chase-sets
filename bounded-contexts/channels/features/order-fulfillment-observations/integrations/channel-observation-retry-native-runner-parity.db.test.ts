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
import { admitConnectorInbound } from "../../connector-feed/read-model/inbound";
import { hashChannelDesiredState } from "../../listing-composition/domain/canonical";
import { tcgplayerSaleKey } from "../../tcgplayer-orders/domain/contracts";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { composeChannelOrderFulfillmentInbound, type ChannelOrderFulfillmentObservation } from "../domain/contracts";
import { fulfillmentFixture } from "../tests/fixtures";

const name = "channel_observation_retry_runner_parity";
const projection = "channel-fulfillment-observation-retry";
const keys = [projection + ":inventory:v1", projection + ":channels:v1"] as const;
const leaseName = "projection-group:channels." + projection;
const roles = ["retry_inventory_reader", "retry_channels_reader", "retry_target_writer", "retry_lease_writer"] as const;
const schemas = [
  "retry_inventory_events",
  "retry_channels_events",
  "retry_native",
  "retry_control",
  "retry_incumbent",
  "incumbent_control",
] as const;
type FullRead = Extract<ChannelOrderFulfillmentObservation, { variant: "full" }>;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.CHANNEL_OBSERVATION_RETRY_RUNNER_URL,
    marker = process.env.CHANNEL_OBSERVATION_RETRY_RUNNER_MARKER,
    binary = process.env.CHANNEL_OBSERVATION_RETRY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNEL_OBSERVATION_RETRY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channel_observation_retry_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channel_observation_retry_runner_parity$/u.test(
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
    throw new Error("invalid observation retry runner fixture");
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
          [name, "channel-observation-retry-runner-parity:" + marker, roles, major],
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
  const [inventory, channels, native, control, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [inventory, channels]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Positions do not overlap, so each checkpoint names the source its member read.
  await channels.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  // The worker reads Channels' facts from its own store. A schema of their own
  // here gives the reader a role of its own and both sides the same facts.
  for (const target of [native, inc]) await bootstrapContextDatabase(channelsModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await inventory.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO retry_inventory_reader",
  );
  await channels.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO retry_channels_reader",
  );
  await native.query(`GRANT SELECT ON channel_connector_inbound_events,channel_connector_inbound_payloads,channel_connections,
          channels_connection_facts,channels_listing_publication_facts,channels_inventory_item_facts,channels_channel_listing_links,
          channel_tcgplayer_row_handovers,channel_order_lines,channel_order_observations,channel_fulfillment_item_facts,channels_ebay_order_lines TO retry_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channel_fulfillment_consumer,channel_fulfillment_observations,channel_fulfillment_orders,
          channel_order_attention TO retry_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO retry_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO retry_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO retry_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO retry_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO retry_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO retry_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO retry_lease_writer",
  );
  return { inventory, channels, native, control, inc, otherControl, passwords };
}

type Sources = { inventory: PgTransactionalPool; channels: PgTransactionalPool };
// The worker builds both reactions from Channels' manifest and its services.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = channelsModule.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: async () => {
      throw new Error("Unexpected sale authoring");
    },
  });
  const matches = channelsModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => [s.sourceContextName, s.handlerKind])).toEqual([
    ["inventory", "reaction"],
    ["channels", "reaction"],
  ]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("channels", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(runners.map((r) => r.checkpointBatchSize)).toEqual([1, 1]);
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
  if (!result.acquired) throw new Error("incumbent could not acquire the observation retry lease");
  return result.result;
}
const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
const checkpoints = (db: PgQueryable) =>
  all(
    db,
    `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key DESC`,
    [projection],
  );
// A time is the writer's own, so each is only checked to be recent.
const recent = (column: string) =>
  `CASE WHEN ${column} IS NOT NULL THEN ${column} BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' END AS ${column}`;
/** Every column of what an interpretation of a connection's reads writes. */
const interpreted = async (db: PgQueryable) => ({
  reads: await all(
    db,
    `SELECT provider_event_id,connection_id,account_id,order_reference,digest,sequence::text,state,reason,revision::text,
        received_at::text,${recent("changed_at")} FROM channel_fulfillment_observations ORDER BY sequence`,
  ),
  orders: await all(
    db,
    `SELECT connection_id,order_reference,account_id,status,content_digest,last_sequence::text,revision::text,
        provider_order_status::text,${recent("accepted_at")} FROM channel_fulfillment_orders ORDER BY 1,2`,
  ),
  consumers: await all(db, "SELECT connection_id,cursor FROM channel_fulfillment_consumer ORDER BY 1"),
  issues: await all(
    db,
    `SELECT account_id,connection_id,order_reference,reason,generation::text,affected_lines::text,answer,
        ${recent("opened_at")},${recent("resolved_at")} FROM channel_order_attention ORDER BY 2,3,4`,
  ),
});
// Every column of the target's events in the order of their positions. An id,
// a time and a position are the appender's own: an id must have the store's
// shape, an event one time, and an accepted order the event's own acceptedAt.
const events = (db: PgQueryable) =>
  all(
    db,
    `SELECT e.stream_id,e.stream_version,e.tenant_id,e.stream_context_name,e.stream_category,e.event_type,
        (e.payload-'acceptedAt')::text AS payload,e.metadata::text AS metadata,e.performed_by_user_id,e.for_account_id,e.trace_id,
        e.span_id,e.parent_span_id,e.trace_state,e.event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,
        e.occurred_at=e.recorded_at AS one_time,e.recorded_at BETWEEN now()-interval '10 minutes' AND now()+interval '1 minute' AS recent,
        e.payload->>'acceptedAt'=to_char(o.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS accepted
        FROM event_store_events e LEFT JOIN channel_fulfillment_orders o ON o.connection_id=e.payload->>'connectionId'
          AND o.order_reference=e.payload->>'externalOrderReference' ORDER BY e.global_position`,
  );
const heads = (db: PgQueryable) =>
  all(
    db,
    `SELECT s.stream_id,s.current_version,s.updated_at=e.recorded_at AS moved_with_event FROM event_store_streams s
        LEFT JOIN event_store_events e ON e.stream_id=s.stream_id AND e.stream_version=s.current_version ORDER BY 1`,
  );
// The row count of every table: a retry that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
const ledger = (db: PgQueryable) =>
  all(
    db,
    "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status FROM event_subscription_applications ORDER BY projection_key,global_position",
  );
// How many facts name positions appended for them, beside the events in the store.
const outputs = async (db: PgQueryable) =>
  JSON.stringify(
    (
      await all(
        db,
        `SELECT count(*) FILTER (WHERE jsonb_array_length(COALESCE(to_jsonb(output_global_positions),'[]'))>0)::int AS named,
        (SELECT count(*)::int FROM event_store_events) AS appended FROM event_subscription_applications`,
      )
    )[0],
  );
// Every deterministic column. Only error_message differs by design.
const quarantine = async (db: PgQueryable) => ({
  blocked: await all(
    db,
    "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
  ),
  poison: await all(
    db,
    "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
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
  const dir = await mkdtemp(join(tmpdir(), "channel-observation-retry-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [inventory, channels, target, control] = roles.map((role, i) => {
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
        proc.stdin.end(JSON.stringify({ inventory, channels, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("observation retry runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 96) throw new Error("invalid runner receipt");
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
  "interprets a connection's unsettled order reads natively with the incumbent's reads, orders, issues, events, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing observation retry fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, control, inc, otherControl, passwords, ...sources } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const stores = {
        inventory: createPostgresEventStore({ pool: sources.inventory }),
        channels: createPostgresEventStore({ pool: sources.channels }),
      };
      const append = async (source: keyof typeof stores, streamId: string, eventType: string, payload: JsonObject) => {
        await stores[source].appendToStream({
          streamId,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_retry_fixture",
            audit: { performedByUserId: "usr_" + source, forAccountId: "acc_" + source },
          } as EventStoreContext,
          events: [{ eventType, payload }],
        });
      };
      // The three facts that have a connection's reads interpreted again.
      const sold = (connection: unknown, stream = "sale-" + String(connection)) =>
        append("inventory", "inventory.external-channel-sale-" + stream, "inventory.external-channel-sale.recorded", {
          connectionAuditReference: connection as never,
        });
      const listed = (connection: unknown, stream = "link-" + String(connection)) =>
        append("channels", "channels.channel-listing-" + stream, "channels.channel-listing.desired-state-changed", {
          connectionId: connection as never,
        });
      const reviewed = (connection: string) =>
        append(
          "channels",
          "channels.channel-publication-configuration-" + connection,
          "channels.channel-publication-configuration.mapping-review-decided",
          { connectionId: connection },
        );
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      /** A TCGplayer connection that lists one item, as Channels' other projections store it. */
      const connected = async (connection: string, provider = "tcgplayer") => {
        await onBoth(
          `INSERT INTO channel_connections
            (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,bindings,projection_updated_at,last_stream_version)
            VALUES ($1,'account-1',$2,'sandbox','active','2026-12-01Z','2026-12-01Z','[{"storageLocationId":"location-1","revision":1}]','2026-12-01Z',1)`,
          [connection, provider],
        );
        await onBoth(
          `INSERT INTO channels_connection_facts
            (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
            VALUES ($1,'account-1',$2,'sandbox','active','2026-12-01Z',1)`,
          [connection, provider],
        );
        await onBoth(
          `INSERT INTO channels_inventory_item_facts
            (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
            VALUES ($1,'account-1','catalog-1','location-1',10,'2026-12-01Z',1)`,
          ["item-" + connection],
        );
        await onBoth("INSERT INTO channel_fulfillment_item_facts VALUES ($1,'account-1','catalog-1::raw')", [
          "item-" + connection,
        ]);
        await onBoth(
          `INSERT INTO channels_listing_publication_facts
            (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,price_currency_code,quantity_cap,
              selected_options,selected_option_key,listing_status,updated_at,listing_stream_version,item_title)
            VALUES ($1,'account-1',$2,'catalog-1','10.00','USD',10,'[]','key','active','2026-12-01Z',1,'Synthetic \u00e9 item')`,
          ["listing-" + connection, "item-" + connection],
        );
      };
      const linked = async (
        connection: string,
        listing = connection,
        external: string | null = tcgplayerExternalListingId("101", "Near Mint"),
      ) =>
        onBoth(
          `INSERT INTO channels_channel_listing_links
            (connection_id,listing_id,channel_listing_id,external_listing_id,last_desired_state_sequence,last_desired_listing_revision,
              last_desired_state_hash,last_desired_intent,last_desired_payload,publish_state,updated_at,last_stream_version)
            VALUES ($1,$2,$3,$4,1,1,$5,'update','{}','published','2026-12-01Z',1)`,
          [connection, "listing-" + listing, "link-" + listing, external, "1".repeat(64)],
        );
      /** The first read of an order that is ready to ship. */
      const full = (connection: string, reference: string, over: Partial<FullRead> = {}): FullRead => {
        const base = fulfillmentFixture(reference);
        const lines = base.lines.map(({ providerOrderLineIdentity: _, ...line }) => ({
          ...line,
          providerOrderLineIdentity: tcgplayerSaleKey("account-1", connection, reference, line).orderLineIdentity,
        }));
        return { ...base, lines, ...over };
      };
      const says = (value: string, surface: "list" | "detail" = "list") => ({ surface, value });
      const status = (reference: string, value: string, surface: "list" | "detail" = "list") =>
        ({
          version: 1,
          variant: "status-only",
          providerKey: "tcgplayer",
          externalOrderReference: reference,
          providerOrderStatus: says(value, surface),
          revision: `synthetic-${surface}-${value}`,
        }) as ChannelOrderFulfillmentObservation;
      const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
      const admit = async (
        connection: string,
        observation: ChannelOrderFulfillmentObservation,
        receivedAt = ago(0),
      ) => {
        const envelope = await composeChannelOrderFulfillmentInbound(observation);
        for (const db of [native, inc])
          await withPgTransaction(db, (tx) => admitConnectorInbound(tx, connection, envelope, receivedAt));
        return JSON.stringify([connection, envelope.inboundKind, envelope.externalReference]);
      };
      /** Inventory's committed sale of an order's one line, as the sale recorder stores it. */
      const recorded = async (connection: string, read: FullRead, over: JsonObject = {}, facts: JsonObject = {}) => {
        const line = read.lines[0]!;
        const saleKey = tcgplayerSaleKey("account-1", connection, read.externalOrderReference, line);
        await onBoth(
          `INSERT INTO channel_order_lines (connection_id,sale_key_fingerprint,facts_fingerprint,committed_sale,backdated)
            VALUES ($1,$2,$3,$4::text::jsonb,false)`,
          [
            connection,
            hashChannelDesiredState({ saleKey, ...over }),
            hashChannelDesiredState({
              productId: line.productId,
              skuId: line.skuId,
              quantity: line.quantity,
              unitPriceAmount: line.unitPriceAmount,
              soldAt: read.orderedAt,
              currencyCode: "USD",
              ...facts,
            }),
            JSON.stringify({
              saleKey,
              accountId: "account-1",
              inventoryItemId: "item-" + connection,
              storageLocationId: "location-1",
              requestedQuantity: line.quantity,
              ...over,
            }),
          ],
        );
      };
      const read = async (connection: string) =>
        (
          await all(
            native,
            "SELECT order_reference AS o,state,reason FROM channel_fulfillment_observations WHERE connection_id=$1 ORDER BY sequence",
            [connection],
          )
        )
          .map((r) => [r.o, r.state, r.reason].filter(Boolean).join(":"))
          .join(" ");
      const issues = async (connection: string) =>
        (
          await all(
            native,
            "SELECT order_reference AS o,reason,generation,resolved_at IS NULL AS open FROM channel_order_attention WHERE connection_id=$1 ORDER BY 1,2",
            [connection],
          )
        )
          .map((r) => [r.o, r.reason, r.generation, r.open ? "open" : "resolved"].join(":"))
          .join(" ");

      const ts = (db = inc, c = otherControl) =>
        leased(c, "retry-incumbent", (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "retry-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await interpreted(native)).toEqual(await interpreted(inc));
        const appended = await events(native);
        expect(appended).toEqual(await events(inc));
        for (const event of appended)
          expect(event).toMatchObject({
            tenant_id: "tnt_channels_worker",
            performed_by_user_id: "usr_channels_worker",
            minted: true,
            one_time: true,
            recent: true,
          });
        expect(await heads(native)).toEqual(await heads(inc));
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
        // One native pass, then the incumbent's over the same facts.
        const both = async (tag: string) => {
          note(tag, await probe());
          await ts();
          await parity();
        };
        // Recovery steps until one settles or refuses, starting after `first`.
        const recoverUntilSettled = async (first?: string) => {
          const steps = first ? [first] : [];
          const settled = (step: string) =>
            step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
          for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
          return steps.join(",");
        };
        const incumbentSync = async () => {
          let settled = "completed";
          await leased(otherControl, "retry-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, sources), ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          return settled;
        };
        const retryIncumbent = async (key: string, stream: string) =>
          (
            await leased(otherControl, "retry-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === key)!
                .retryBlockedStream(stream, ctx),
            )
          ).state;

        await both("empty");

        // A read waits until its sale is recorded, whichever fact asks. The
        // order is accepted once, then follows its later reads: a shipped one
        // changes no status, a cancelled one does.
        await connected("a");
        await linked("a");
        const first = full("a", "a1");
        await admit("a", first);
        await listed("a");
        await both("a-waits");
        note("a-waiting", await read("a"));
        await recorded("a", first);
        await sold("a");
        await both("a-accepts");
        note("a-accepted", await read("a"));
        await admit("a", { ...first, providerOrderStatus: says("Processing", "detail") });
        await admit("a", status("a1", "Shipped - In Transit"));
        await listed("a");
        await both("a-ships");
        await admit("a", status("a1", "Canceled"));
        await reviewed("a");
        await both("a-cancels");
        note("a-reads", await read("a"));
        const appended = await events(native);
        expect(appended.map((e) => [e.event_type, e.stream_version, e.for_account_id])).toEqual([
          ["channels.order-fulfillment-observation.accepted", "1", "account-1"],
          ["channels.order-fulfillment-observation.status-changed", "2", "account-1"],
        ]);
        // The buyer's address stays with the read.
        expect(JSON.parse(String(appended[0]!.payload))).toMatchObject({ shipTo: null, status: "active" });
        expect(JSON.stringify(appended)).not.toMatch(/Synthetic Recipient|Example St|78701/u);
        note("a-outputs", await outputs(native));
        note("a-incumbent-outputs", await outputs(inc));
        console.info("a: a read is accepted once its sale is recorded, and its order follows later reads");

        // Orders that ended before they were accepted, and a status of one nobody has read.
        await connected("b");
        await linked("b");
        await admit("b", full("b", "b1", { providerOrderStatus: says("Canceled") }));
        await admit("b", full("b", "b2"));
        await admit("b", status("b2", "Shipped - Delivered"));
        await admit("b", status("b3", "Ready to Ship"));
        await admit("b", status("b4", "Completed - Paid"));
        await sold("b");
        await both("b");
        note("b-reads", await read("b"));
        // A later read of an order that had ended is accepted.
        const again = full("b", "b1");
        await admit("b", again);
        await recorded("b", again);
        await sold("b");
        await both("b-again");
        note("b-again-reads", await read("b"));
        console.info("b: an order that ended before its acceptance leaves nothing to pack");

        // A day without the sale asks the seller; the sale resolves it.
        await connected("c");
        await linked("c");
        const late = full("c", "c1");
        await admit("c", late, ago(25));
        await listed("c");
        await both("c-asks");
        note("c-asked", (await read("c")) + " " + (await issues("c")));
        await listed("c");
        await both("c-same");
        note("c-unchanged", await issues("c"));
        await recorded("c", late);
        await sold("c");
        await both("c-settles");
        note("c-settled", (await read("c")) + " " + (await issues("c")));
        console.info("c: a sale that is a day late is asked about until it is recorded");

        // A SKU nothing is listed under, then listed twice, then once; an item without a title waits too.
        await connected("d");
        const unmapped = full("d", "d1");
        await admit("d", unmapped);
        await recorded("d", unmapped);
        await sold("d");
        await both("d-unmapped");
        note("d-asked", (await read("d")) + " " + (await issues("d")));
        await linked("d");
        await onBoth("UPDATE channels_listing_publication_facts SET item_title=NULL WHERE listing_id='listing-d'");
        await listed("d");
        await both("d-untitled");
        await onBoth("UPDATE channels_listing_publication_facts SET item_title='Named' WHERE listing_id='listing-d'");
        await reviewed("d");
        await both("d-mapped");
        note("d-settled", (await read("d")) + " " + (await issues("d")));
        console.info("d: a SKU without a listing waits for one");

        // What refuses a read: a sale of other facts, two sales of one line, a
        // line that names another order, an order settled by hand, and an
        // accepted order that says something else.
        await connected("e");
        await linked("e");
        const [e1, e2, e3, e4, e5] = ["e1", "e2", "e3", "e4", "e5"].map((reference) => full("e", reference)) as [
          FullRead,
          FullRead,
          FullRead,
          FullRead,
          FullRead,
        ];
        await recorded("e", e1, {}, { unitPriceAmount: "9.00" });
        await recorded("e", e2);
        await recorded("e", e2, { note: "another" });
        await recorded("e", e5);
        await onBoth(
          `INSERT INTO channel_order_attention (account_id,connection_id,order_reference,reason,generation,affected_lines,opened_at,answer)
            VALUES ('account-1','e','e4','channel-order-sale-absent',1,'[]',now(),'handled')`,
        );
        for (const observation of [e1, e2, { ...e3, lines: full("e", "other").lines }, e4, e5])
          await admit("e", observation);
        await admit("e", { ...e5, shippingAmount: "4.00" });
        await sold("e");
        await both("e");
        note("e-reads", await read("e"));
        note("e-issues", await issues("e"));
        console.info("e: each reason a read is refused for");

        // A row passed on since the sale: the listing that gave it up first
        // after an order sold it. Two that gave it up together leave nobody to
        // say, and an order at the moment of a handover belongs to the next holder.
        await connected("p");
        await linked("p");
        for (const holder of ["p-first", "p-second", "p-third"]) {
          await connected(holder);
          await linked("p", holder, null);
        }
        for (const [at, holder] of [
          ["2026-09-10T00:00:00Z", "p-first"],
          ["2026-09-11T00:00:00Z", "p-second"],
          ["2026-09-11T00:00:00Z", "p-third"],
        ] as const)
          await onBoth("INSERT INTO channel_tcgplayer_row_handovers VALUES ('p','101',$1,$2)", [
            at,
            "listing-" + holder,
          ]);
        const holderSale = async (reference: string, orderedAt: string, item: string) => {
          const observation = full("p", reference, { orderedAt });
          await admit("p", observation);
          await recorded("p", observation, { inventoryItemId: item });
        };
        await holderSale("p1", "2026-09-09T23:59:59.999Z", "item-p-first");
        await holderSale("p2", "2026-09-09T12:00:00.000Z", "item-p");
        await holderSale("p3", "2026-09-10T00:00:00.000Z", "item-p-second");
        await holderSale("p4", "2026-09-11T00:00:00.000Z", "item-p");
        await sold("p");
        await both("p");
        note("p-reads", await read("p"));
        console.info("p: a sale belongs to the listing that held its row at the time");

        // Two reads of one order wait together: the first is accepted once the
        // sale is recorded, and the other says something else. A read that no
        // sale matches is superseded by a newer one that does. A read whose
        // content is gone expires, and one that is no observation settles nothing.
        await connected("f");
        await linked("f");
        const waited = full("f", "f1");
        await admit("f", waited);
        await admit("f", { ...waited, providerShippingType: says("Standard") });
        const matched = full("f", "f5");
        await admit("f", { ...matched, lines: full("f", "other").lines });
        await admit("f", matched);
        const gone = await admit("f", full("f", "f2"));
        const odd = await admit("f", full("f", "f3"));
        const old = await admit("f", full("f", "f4"), ago(24 * 89));
        await onBoth(
          'UPDATE channel_connector_inbound_payloads SET payload=\'{"records":[{"version":2}]}\' WHERE provider_event_id=$1',
          [odd],
        );
        await listed("f");
        await both("f-waits");
        note("f-waiting", await read("f"));
        await onBoth("DELETE FROM channel_connector_inbound_payloads WHERE provider_event_id=ANY($1::text[])", [
          [gone, old],
        ]);
        await recorded("f", waited);
        await recorded("f", matched);
        await sold("f");
        await both("f-settles");
        note("f-settled", await read("f"));
        // The sweep meets a read again whose own row is gone: the order remembers it was newer.
        await onBoth("DELETE FROM channel_fulfillment_observations WHERE order_reference='f5'");
        await listed("f");
        await both("f-again");
        note("f-remembered", await read("f"));
        console.info("f: a newer read of an order supersedes one that waited, and one without content expires");

        // Lines of an issue keep the incumbent's order by identity and detail.
        await connected("g");
        await linked("g");
        const outcome = (order: string, lines: unknown[]) =>
          onBoth(
            `INSERT INTO channel_order_observations
              (provider_event_id,connection_id,account_id,sequence,order_reference,record,state,line_outcomes,received_at)
              VALUES ($1,'g','account-1',1,$1,'{}','completed',$2::text::jsonb,'2026-12-20Z')
              ON CONFLICT (provider_event_id) DO UPDATE SET line_outcomes=EXCLUDED.line_outcomes`,
            [order, JSON.stringify(lines)],
          );
        const reason = "tcgplayer-order-unmapped";
        await outcome("g1", [
          { reason, identity: "line-B", detail: "b" },
          { reason, identity: "line-a", detail: "z" },
          { reason, identity: "line-\u00e9", detail: null },
          { reason, identity: "line-B", detail: "A" },
          { reason, identity: "line_1" },
          { reason, identity: "line-10" },
          { reason, identity: "line-2" },
          { reason: null, identity: "line-0" },
          { reason: "tcgplayer-order-other", identity: "line-0", detail: { kept: true } },
        ]);
        await admit("g", full("g", "g1"));
        await listed("g");
        await both("g");
        note("g-issues", await issues("g"));
        note(
          "g-lines",
          String(
            (
              await all(
                native,
                "SELECT string_agg(line->>'identity'||COALESCE('/'||(line->>'detail'),''),' ' ORDER BY n) AS lines FROM channel_order_attention,jsonb_array_elements(affected_lines) WITH ORDINALITY AS l(line,n) WHERE order_reference='g1' AND reason=$1",
                [reason],
              )
            )[0]!.lines,
          ),
        );
        console.info("g: an issue's lines are stored in the incumbent's order");

        // The sweep over every read of a connection goes a hundred at a time and
        // keeps its horizon while newer reads arrive.
        await connected("h");
        const consumer = async () => {
          const [row] = await all(native, "SELECT cursor FROM channel_fulfillment_consumer WHERE connection_id='h'");
          return row === undefined ? "none" : row.cursor === null ? "start" : "within";
        };
        for (let i = 0; i < 205; i++) await admit("h", status("h" + i, "Ready to Ship"));
        await listed("h");
        await both("h-first");
        const swept = [await consumer()];
        await admit("h", status("h-new", "Ready to Ship"));
        for (const tag of ["h-second", "h-third", "h-fourth"]) {
          await listed("h");
          await both(tag);
          swept.push(await consumer());
        }
        note("h-swept", swept.join(","));
        // A sweep whose counts no longer hold goes no further.
        for (let i = 0; i < 101; i++) await admit("h", status("h-more" + i, "Ready to Ship"));
        await listed("h");
        await both("h-more");
        const [lost] = await all(
          native,
          "SELECT min(provider_event_id) AS id FROM channel_connector_inbound_events WHERE connection_id='h'",
        );
        for (const table of ["payloads", "events"])
          await onBoth(`DELETE FROM channel_connector_inbound_${table} WHERE provider_event_id=$1`, [lost!.id]);
        await listed("h");
        await both("h-miscounted");
        note("h-kept", await consumer());
        console.info("h: the sweep keeps its place between facts");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        await connected("i");
        await linked("i");
        const handed = full("i", "i1");
        await admit("i", handed);
        await recorded("i", handed);
        await sold("i");
        await listed("i");
        note("i-incumbent", String((await ts(native, control)).processed));
        await ts();
        await parity();
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual(["retry-incumbent", "retry-incumbent"]);
        await admit("i", status("i1", "Canceled"));
        await sold("i");
        await listed("i");
        await both("i-native");
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "observation-retry-native",
          "observation-retry-native",
        ]);
        note("i-reads", await read("i"));
        console.info("i: handback to the incumbent and back on one fenced target");

        // Facts nobody's reads hang on: another provider's connection, one
        // Channels does not know, and one a fact names in no text.
        await connected("ebay", "ebay");
        await sold("ebay");
        await sold("unknown");
        await sold(7, "number");
        await sold(null, "null");
        await listed({ id: "a" }, "object");
        await both("j");
        console.info("j: a fact without a TCGplayer connection interprets nothing");

        // Two lines without an identity cannot be ordered. The incumbent's
        // comparison throws; the native group stops there and quarantines nothing.
        await outcome("g2", [
          { reason, detail: "a" },
          { reason, detail: "b" },
        ]);
        await admit("g", full("g", "g2"));
        await listed("g");
        note("k-stall", await probe());
        expect((await quarantine(native)).poison).toEqual([]);
        await outcome("g2", [{ reason, identity: "line-1", detail: "a" }]);
        await both("k-settles");
        console.info("k: lines nobody can order stop the native group until they can be");

        // A fact whose payload is no object stalls both.
        await sold("a", "array");
        await sources.inventory.query(
          "UPDATE event_store_events SET payload='[]' WHERE stream_id='inventory.external-channel-sale-array'",
        );
        note("l-stall", await probe());
        await expect(ts()).rejects.toThrow();
        await sources.inventory.query(
          "UPDATE event_store_events SET payload='{\"connectionAuditReference\":\"a\"}' WHERE stream_id='inventory.external-channel-sale-array'",
        );
        await both("l-settles");
        console.info("l: a payload that is no object stalls both");

        // Each native replay settles nothing again: every read has its state.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
        note("m-steps", await recoverUntilSettled());
        note("m-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("m-current", await probe({ step: "recover" }));
        note("m-rebuild", await recoverUntilSettled(await probe({ step: "rebuild" })));
        await leased(otherControl, "retry-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("m-events", String((await events(native)).length));
        console.info("m: a replay and an operator's rebuild append nothing again");

        // A connection id no read can have, and a cursor nobody wrote,
        // quarantine their streams. The blocked sales hold the listings back.
        await connected("n");
        await linked("n");
        const held = full("n", "n1");
        await admit("n", held);
        await recorded("n", held);
        await onBoth("INSERT INTO channel_fulfillment_consumer VALUES ('n','not-a-cursor')");
        await sold("", "empty");
        await sold("n");
        await sold("n");
        await listed("n");
        await both("n");
        note(
          "n-blocked",
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.state, b.deferred_event_count])),
        );
        const stream = "inventory.external-channel-sale-sale-n";
        note("n-retry", await probe({ retry: stream, checkpoint: keys[0] }));
        note("n-retry-incumbent", await retryIncumbent(keys[0], stream));
        await parity();
        await onBoth("UPDATE channel_fulfillment_consumer SET cursor=NULL WHERE connection_id='n'");
        note("n-corrected", await probe({ retry: stream, checkpoint: keys[0] }));
        note("n-corrected-incumbent", await retryIncumbent(keys[0], stream));
        await parity();
        note("n-reads", await read("n"));
        note("n-none", await probe({ retry: "channels.channel-listing-link-a", checkpoint: keys[1] }));
        note("n-foreign", await probe({ retry: stream, checkpoint: "other:inventory:v1" }));
        console.info("n: a connection id or cursor the incumbent refuses quarantines the stream until it is corrected");

        // A lost marker with a blocked stream: both reset and replay, and neither completes the rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("o-steps", await recoverUntilSettled());
        note("o-incumbent", await incumbentSync());
        const unfinished = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(unfinished);
        expect(await generation(inc)).toEqual(unfinished);
        await parity();
        console.info("o: a reset with a blocked stream leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// Each member's receipt is checkpoint:processed:blocked, Inventory then Channels, whose positions start at 1001.
const RECEIPTS = [
  "empty=applied 0:0:0 0:0:0",
  "a-waits=applied 0:0:0 1001:1:0",
  "a-waiting=a1:awaiting-sale:sale-not-found",
  "a-accepts=applied 1:1:0 1001:0:0",
  "a-accepted=a1:accepted",
  "a-ships=applied 1:0:0 1002:1:0",
  "a-cancels=applied 1:0:0 1003:1:0",
  "a-reads=a1:accepted a1:accepted a1:accepted a1:accepted",
  'a-outputs={"named":2,"appended":2}',
  'a-incumbent-outputs={"named":0,"appended":2}',
  "b=applied 2:1:0 1003:0:0",
  "b-reads=b1:refused:cancelled-before-acceptance b2:refused:shipped-before-acceptance b2:refused:shipped-before-acceptance b3:refused:accepted-reference-required b4:refused:accepted-reference-required",
  "b-again=applied 3:1:0 1003:0:0",
  "b-again-reads=b1:refused:cancelled-before-acceptance b2:refused:shipped-before-acceptance b2:refused:shipped-before-acceptance b3:refused:accepted-reference-required b4:refused:accepted-reference-required b1:accepted",
  "c-asks=applied 3:0:0 1004:1:0",
  "c-asked=c1:sale-absent:sale-not-found c1:channel-order-sale-absent:1:open",
  "c-same=applied 3:0:0 1005:1:0",
  "c-unchanged=c1:channel-order-sale-absent:1:open",
  "c-settles=applied 4:1:0 1005:0:0",
  "c-settled=c1:accepted c1:channel-order-sale-absent:1:resolved",
  "d-unmapped=applied 5:1:0 1005:0:0",
  "d-asked=d1:awaiting-sale:unmapped d1:channel-order-unmapped:1:open",
  "d-untitled=applied 5:0:0 1006:1:0",
  "d-mapped=applied 5:0:0 1007:1:0",
  "d-settled=d1:accepted d1:channel-order-unmapped:1:resolved",
  "e=applied 6:1:0 1007:0:0",
  "e-reads=e1:refused:sale-facts-mismatch e2:refused:ambiguous-sale e3:awaiting-sale:sale-not-found e4:refused:settled-by-seller e5:accepted e5:refused:accepted-content-changed",
  "e-issues=e4:channel-order-sale-absent:1:resolved e5:tcgplayer-order-recording-refused:1:open",
  "p=applied 7:1:0 1007:0:0",
  "p-reads=p1:accepted p2:refused:sale-facts-mismatch p3:awaiting-sale:unmapped p4:accepted",
  "f-waits=applied 7:0:0 1008:1:0",
  "f-waiting=f1:awaiting-sale:sale-not-found f1:awaiting-sale:sale-not-found f5:awaiting-sale:sale-not-found f5:awaiting-sale:sale-not-found f2:awaiting-sale:sale-not-found f4:sale-absent:sale-not-found",
  "f-settles=applied 8:1:0 1008:0:0",
  "f-settled=f1:accepted f1:refused:accepted-content-changed f5:refused:superseded f5:accepted f2:expired:input-unavailable f4:expired:input-unavailable",
  "f-again=applied 8:0:0 1009:1:0",
  "f-remembered=f1:accepted f1:refused:accepted-content-changed f5:refused:superseded f5:refused:superseded f2:expired:input-unavailable f4:expired:input-unavailable",
  "g=applied 8:0:0 1010:1:0",
  "g-issues=g1:tcgplayer-order-other:1:open g1:tcgplayer-order-unmapped:1:open",
  "g-lines=line_1 line-10 line-2 line-a/z line-B/A line-B/b line-é",
  "h-first=applied 8:0:0 1011:1:0",
  "h-second=applied 8:0:0 1012:1:0",
  "h-third=applied 8:0:0 1013:1:0",
  "h-fourth=applied 8:0:0 1014:1:0",
  "h-swept=within,within,start,within",
  "h-more=applied 8:0:0 1015:1:0",
  "h-miscounted=applied 8:0:0 1016:1:0",
  "h-kept=within",
  "i-incumbent=2",
  "i-native=applied 10:1:0 1018:1:0",
  "i-reads=i1:accepted i1:accepted",
  "j=applied 14:4:0 1019:1:0",
  "k-stall=page refused",
  "k-settles=applied 14:0:0 1020:1:0",
  "l-stall=source refused",
  "l-settles=applied 15:1:0 1020:0:0",
  "m-steps=reset,completed 15:15:0 1020:20:0",
  "m-incumbent=completed",
  "m-current=current",
  "m-rebuild=reset,completed 15:15:0 1020:20:0",
  "m-events=12",
  "n=applied 18:3:2",
  'n-blocked=[["inventory.external-channel-sale-empty","blocked",0],["inventory.external-channel-sale-sale-n","blocked",1]]',
  "n-retry=still blocked",
  "n-retry-incumbent=still-blocked",
  "n-corrected=resolved",
  "n-corrected-incumbent=resolved",
  "n-reads=n1:accepted",
  "n-none=already resolved",
  "n-foreign=retry refused",
  "o-steps=reset,recovery stalled",
  "o-incumbent=Projection group 'channels.channel-fulfillment-observation-retry' cannot complete rebuild with blocked streams.",
];
