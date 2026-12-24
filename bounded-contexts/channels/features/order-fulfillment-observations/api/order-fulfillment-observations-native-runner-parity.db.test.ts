import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as channels } from "../../../index";
import { admitConnectorInbound } from "../../connector-feed/read-model/inbound";
import { hashChannelDesiredState } from "../../listing-composition/domain/canonical";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { tcgplayerSaleKey } from "../../tcgplayer-orders/domain/contracts";
import { composeChannelOrderFulfillmentInbound, type ChannelOrderFulfillmentObservation } from "../domain/contracts";
import { fulfillmentFixture } from "../tests/fixtures";

const name = "channels_order_observations_parity";
const job = "channels-order-fulfillment-observations";
const channel = "platform_event_store_commits";
const intervalMs = 60_000;
const roles = ["order_observations_target_writer", "order_observations_lease_writer"] as const;
const schemas = [
  "order_observations_native",
  "order_observations_control",
  "order_observations_incumbent",
  "incumbent_control",
] as const;
type FullRead = Extract<ChannelOrderFulfillmentObservation, { variant: "full" }>;

function configuration() {
  const url = process.env.CHANNELS_ORDER_OBSERVATIONS_URL,
    marker = process.env.CHANNELS_ORDER_OBSERVATIONS_MARKER,
    binary = process.env.CHANNELS_ORDER_OBSERVATIONS_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_ORDER_OBSERVATIONS_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_order_observations_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_order_observations_parity$/u.test(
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
    throw new Error("invalid channels order observations fixture");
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
          [name, "channels-order-observations-parity:" + marker, roles, major],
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
  const [native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Channels' whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(channels, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT ON channel_connector_inbound_events,channel_connector_inbound_payloads,channel_connections,
          channels_connection_facts,channels_listing_publication_facts,channels_inventory_item_facts,channels_channel_listing_links,
          channel_tcgplayer_row_handovers,channel_order_lines,channel_order_observations,channel_fulfillment_item_facts,
          channels_ebay_order_lines,channel_inventory_snapshots,channel_inventory_snapshot_rows TO order_observations_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channel_fulfillment_consumer,channel_fulfillment_observations,channel_fulfillment_orders,
          channel_order_attention TO order_observations_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO order_observations_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO order_observations_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO order_observations_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO order_observations_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO order_observations_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own scheduled runner of the job, over this target and control plane. */
function incumbent(target: PgTransactionalPool, control: PgTransactionalPool) {
  const runners = channels.workerJobFactories.createChannelsScheduledReconciliationRunners({
    services: {
      channels: channels.createServices(createProjectionAwarePool(target), {
        channelSaleRecorder: async () => {
          throw new Error("Unexpected sale authoring");
        },
      }),
    },
    controlPlane: createPostgresPlatformControlPlane(control),
  });
  const [runner, ...others] = runners.filter((runner) => runner.name === job);
  expect(others).toEqual([]);
  expect(runner).toMatchObject({ kind: "job" });
  expect(runner!.leaseName).toBeUndefined();
  return runner!;
}

async function leased<T>(
  control: PgQueryable,
  leaseName: string,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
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
// The row count of every table: a pass that wrote anywhere else would show.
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
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

type ProbeInput = { interval?: number; passes?: number; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-order-observations-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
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
          if (result.length > 256) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, interval: intervalMs, ...input }));
        if (!(await done)) throw new Error("channels order observations runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 192) throw new Error("invalid runner receipt");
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
  "interprets and accepts every connection's orders natively with the incumbent's reads, orders, issues, facts, round, limits, refusals, wakes and handback",
  async () => {
    if (!config) throw new Error("missing channels order observations fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { payload?: string }) => void) => void;
    };
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);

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
        wakes.push({ ...rest, emitted: typeof emittedAt });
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

      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      /** A TCGplayer connection that packs at one location and lists one item kept at another. */
      const connected = async (connection: string, bound = ["location-1", "location-2"], provider = "tcgplayer") => {
        await onBoth(
          `INSERT INTO channel_connections
            (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,bindings,projection_updated_at,last_stream_version)
            VALUES ($1,'account-1',$2,'sandbox','active','2026-12-01Z','2026-12-01Z',$3::text::jsonb,'2026-12-01Z',1)`,
          [connection, provider, JSON.stringify(bound.map((id) => ({ storageLocationId: id, revision: 1 })))],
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
            VALUES ($1,'account-1','catalog-1','location-2',10,'2026-12-01Z',1)`,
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
      /** The first read of an order of these SKUs that is ready to ship. SKU 101 is the one `linked` lists. */
      const full = (connection: string, reference: string, skus = ["101"], over: Partial<FullRead> = {}): FullRead => {
        const lines = skus.map((skuId, at) => {
          const line = { productId: String(202 + at), skuId, quantity: at + 1, unitPriceAmount: "10.00" };
          const { orderLineIdentity } = tcgplayerSaleKey("account-1", connection, reference, line);
          return { ...line, providerOrderLineIdentity: orderLineIdentity };
        });
        return { ...fulfillmentFixture(reference), lines, ...over };
      };
      let generations = 0;
      /** A read of the seller's TCGplayer inventory, by what it calls each SKU. */
      const exported = async (connection: string, skus: Record<string, JsonObject>, surface = "live") => {
        const id = "snapshot-" + ++generations;
        await onBoth(
          `INSERT INTO channel_inventory_snapshots (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,
              completeness,ingested_at,captured_at,captured_at_source)
            VALUES ($1,$2,$3,'tcgplayer',$4,1,'unverified','2026-12-01Z','2026-12-01Z','ingest')`,
          [id, generations, connection, surface],
        );
        for (const [at, [sku, columns]] of Object.entries(skus).entries())
          await onBoth(
            `INSERT INTO channel_inventory_snapshot_rows (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,
                total_quantity,pending_quantity_delta,price_amount_text,currency,reference_columns,row_number,ingested_at,captured_at,captured_at_source)
              VALUES ($1,$2,$3,'tcgplayer',$4,$5,1,0,'10.00','USD',$6::text::jsonb,$7,'2026-12-01Z','2026-12-01Z','ingest')`,
            [id, generations, connection, surface, "product:" + sku, JSON.stringify(columns), at + 2],
          );
      };
      const card = (name: string, over: JsonObject = {}): JsonObject => ({
        "Product Name": name,
        "Set Name": "Neo Discovery",
        Number: "13/75",
        Condition: "Near Mint Holofoil",
        ...over,
      });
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
      /** Inventory's committed sale of one of an order's lines, as the sale recorder stores it. */
      const recorded = async (connection: string, read: FullRead, at = 0, over: JsonObject = {}) => {
        const line = read.lines[at]!;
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
            }),
            JSON.stringify({
              saleKey,
              accountId: "account-1",
              inventoryItemId: "item-" + connection,
              storageLocationId: "location-2",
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

      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      /** The incumbent's passes in one process, which keeps its place between them. */
      const ts = async (passes = 1, db = inc, c = otherControl) => {
        const runner = incumbent(db, c);
        const said: string[] = [];
        for (let pass = 0; pass < passes; pass++) {
          if (pass > 0) await comeDue();
          try {
            const { processed } = await leased(c, "job:" + job, "order-observations-incumbent", () =>
              runner.runOnce({} as never),
            );
            said.push("processed " + processed);
          } catch {
            said.push("failed");
          }
        }
        return said.join(", ");
      };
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
        expect(await counts(native)).toEqual(await counts(inc));
      }
      type Line = {
        itemTitle: string;
        storageLocationId: string;
        productId: string | null;
        inventoryItemId: string | null;
      } & {
        listing?: { condition: string | null; singleCard: boolean };
      };
      /** What was said of each order since the last look, and of each of its lines. */
      let seen = 0;
      const news = async () => {
        const rows = await events(native);
        const fresh = rows.slice(seen);
        seen = rows.length;
        const said = fresh.map((event) => {
          const { externalOrderReference, status, lines } = JSON.parse(String(event.payload)) as {
            externalOrderReference: string;
            status: string;
            lines?: Line[];
          };
          const packed = (lines ?? []).map((line) => {
            const from = line.inventoryItemId ? "sold" : line.productId ? "stocked" : "unlinked";
            const { condition, singleCard } = line.listing ?? {};
            const listing = line.listing ? ` (${condition}${singleCard ? ", card" : ""})` : "";
            return `${line.itemTitle}${listing} ${from} ${line.storageLocationId}`;
          });
          return `${externalOrderReference} ${status}${packed.length ? ": " + packed.join(" + ") : ""}`;
        });
        return said.length > 20 ? `${said[0]} to ${said.at(-1)}, ${said.length} facts` : said.join("; ");
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);

      await withProbe(config, passwords, async (probe) => {
        // The native pass and the incumbent's over the same rows, each in a new process.
        const both = async (tag: string) => {
          note(tag, [await probe(), await ts(), await news()].join(" | "));
          await parity();
          expect(await schedules(control)).toEqual(await schedules(otherControl));
        };
        const again = async (tag: string) => {
          await comeDue();
          await both(tag);
        };
        // As many passes in one process, at an interval the fixture can wait for.
        const round = async (tag: string, passes: number) => {
          await comeDue();
          const passed = await probe({ interval: 1, passes });
          note(tag, [passed, await ts(passes), await news()].join(" | "));
          await parity();
        };
        /** Moves when an order was first read. */
        const sooner = (order: string, minutes: number) =>
          onBoth(
            "UPDATE channel_fulfillment_observations SET received_at=received_at-make_interval(mins => $2) WHERE order_reference=$1",
            [order, minutes],
          );

        // One worker runs the job at a time, at most once in its interval.
        note("a-contended", await leased(control, "job:" + job, "another-worker", () => probe()));
        await both("a-first");
        await both("a-not-due");
        await connected("a_ebay", ["location-1"], "ebay");
        await again("a-ebay");
        console.info("a: schedule");

        // Cards nobody matched to stock wait half an hour for it, and a day to learn what they are called.
        await connected("b");
        await exported("b", { "301": card("Umbreon"), "302": card("Espeon") });
        await admit("b", full("b", "b1", ["301"]), ago(0.4));
        await admit("b", full("b", "b2", ["301", "302"]), ago(0.6));
        await admit("b", full("b", "b3", ["301", "303"]), ago(23));
        await admit("b", full("b", "b4", ["303"]), ago(25));
        await again("b-waits");
        note("b-reads", (await read("b")) + " " + (await issues("b")));
        await again("b-same");
        await sooner("b1", 10);
        await again("b-half-an-hour");
        await exported("b", { "303": card("Mew") });
        await again("b-named");
        note("b-later", (await read("b")) + " " + (await issues("b")));
        // What is accepted follows its later reads like any other order.
        await admit("b", status("b2", "Canceled"));
        await admit("b", { ...full("b", "b4", ["303"]), shippingAmount: "4.00" });
        await again("b-follows");
        note("b-followed", (await read("b")) + " " + (await issues("b")));
        console.info("b: unlinked cards");

        // A card nobody linked is packed where the rest of its order is, whether
        // its sale was recorded or only its stock is known.
        await connected("c");
        await linked("c");
        await exported("c", { "301": card("Umbreon"), "101": card("Not asked") });
        const beside = full("c", "c1", ["301", "101"]);
        await admit("c", beside, ago(1));
        await recorded("c", beside, 1);
        await admit("c", full("c", "c2", ["301", "101"]), ago(1));
        await admit("c", full("c", "c3"), ago(1));
        await admit("c", full("c", "c4", ["301"]), ago(1));
        await again("c");
        note("c-reads", await read("c"));
        console.info("c: a card beside linked stock");

        // Nothing is accepted while a line is refused or is not the order's own.
        await connected("d");
        await linked("d");
        await exported("d", { "301": card("Umbreon") });
        const mismatched = full("d", "d1", ["301", "101"]);
        await admit("d", mismatched, ago(1));
        await recorded("d", mismatched, 1, { requestedQuantity: 9 });
        const twice = full("d", "d2", ["301", "101"]);
        await admit("d", twice, ago(1));
        await recorded("d", twice, 1);
        await recorded("d", twice, 1, { note: "another" });
        await admit("d", { ...full("d", "d3"), lines: full("d", "other", ["301"]).lines }, ago(1));
        // An item without a title is known by what the export calls it, or not at all.
        await admit("d", full("d", "d4"), ago(1));
        await onBoth("UPDATE channels_listing_publication_facts SET item_title=NULL WHERE listing_id='listing-d'");
        await again("d");
        note("d-reads", (await read("d")) + " " + (await issues("d")));
        await onBoth("UPDATE channels_listing_publication_facts SET item_title='' WHERE listing_id='listing-d'");
        await again("d-nameless");
        await onBoth("UPDATE channels_listing_publication_facts SET item_title='Titled' WHERE listing_id='listing-d'");
        await again("d-titled");
        console.info("d: refused lines");

        // An order whose stock the seller settled by hand does not wait, unless
        // its cards have no name. One that has shipped meanwhile is never packed.
        await connected("e");
        await exported("e", { "301": card("Umbreon") });
        for (const order of ["e1", "e2", "e3"])
          await onBoth(
            `INSERT INTO channel_order_attention (account_id,connection_id,order_reference,reason,generation,affected_lines,opened_at,answer)
              VALUES ('account-1','e',$1,'channel-order-sale-absent',1,'[]','2026-12-01Z','handled')`,
            [order],
          );
        await admit("e", full("e", "e1", ["301"]));
        await admit("e", full("e", "e2", ["304"]));
        await admit("e", full("e", "e3", ["304"]));
        await again("e-settled");
        await admit("e", status("e2", "Shipped - In Transit"));
        await again("e-shipped");
        await exported("e", { "304": card("Celebi") });
        await again("e-named");
        note("e-reads", (await read("e")) + " " + (await issues("e")));
        console.info("e: settled by the seller");

        // The newest whole read says what was sold, and the newest of any kind
        // its status. The earlier ones stop waiting.
        await connected("f");
        await admit("f", full("f", "f1", ["301"]), ago(2));
        await admit("f", full("f", "f1", ["301"], { shippingAmount: "5.00" }), ago(2));
        await admit(
          "f",
          full("f", "f1", ["301"], { shippingAmount: "6.00", providerShippingType: says("Standard") }),
          ago(2),
        );
        await admit("f", status("f1", "Processing", "detail"), ago(1));
        await admit("f", full("f", "f2", ["301"]), ago(2));
        await admit("f", status("f2", "Canceled"), ago(1));
        await again("f-waits");
        await exported("f", { "301": card("Umbreon") });
        await again("f");
        note("f-reads", await read("f"));
        note(
          "f-orders",
          JSON.stringify(
            await all(
              native,
              "SELECT order_reference AS o,status,last_sequence::int AS last,provider_order_status AS says FROM channel_fulfillment_orders WHERE connection_id='f' ORDER BY 1",
            ),
          ),
        );
        console.info("f: several reads of an order");

        // A connection without a location has nowhere to ship from.
        await connected("g", []);
        await exported("g", { "301": card("Umbreon") });
        await admit("g", full("g", "g1", ["301"]), ago(1));
        await again("g-nowhere");
        const bind = (bindings: unknown) =>
          onBoth("UPDATE channel_connections SET bindings=$1::text::jsonb WHERE connection_id='g'", [
            JSON.stringify(bindings),
          ]);
        await bind([{ storageLocationId: "", revision: 1 }]);
        await again("g-empty");
        await bind([{ storageLocationId: "location-9", revision: 1 }]);
        await again("g-bound");
        console.info("g: no location");

        // What a card is called: by the newest of the last twenty Live reads that
        // has it, else by the listing it is linked to, and whether it is one card.
        await connected("h", ["location-1"]);
        await linked("h");
        await exported("h", { "310": card("Too old") });
        await exported("h", { "311": card("Sold out"), "312": card("Older") });
        for (let i = 0; i < 18; i++) await exported("h", { ["9" + i]: card("Other") });
        await exported("h", {
          "312": card(" Newer ", { "Set Name": " ", Number: 7 }),
          "313": card("Booster Box", { Number: "", Condition: "Unopened" }),
          "314": card("Slab", { Title: "PSA 9" }),
          "315": card("Charizard (Oversized)"),
          "316": card("Pikachu", { "Set Name": "Jumbo Cards" }),
          "317": card("Mew", { Condition: null }),
          "318": card("Lugia", { Condition: "lightly played" }),
          "319": card("Ho-Oh", { Condition: "Near Mints" }),
        });
        await exported("h", { "320": card("Staged") }, "staged");
        const named = ["101", "311", "312", "313", "314", "315", "316", "317", "318", "319"];
        await admit("h", full("h", "h1", named), ago(1));
        await admit("h", full("h", "h2", ["310"]), ago(1));
        await admit("h", full("h", "h3", ["320"]), ago(1));
        await again("h-names");
        note("h-reads", await read("h"));
        console.info("h: names");

        // A pass takes a hundred orders of a connection, the first read first.
        await connected("i");
        await exported("i", { "301": card("Umbreon") });
        for (let i = 0; i < 103; i++)
          await admit("i", full("i", "i" + String(i).padStart(3, "0"), ["301"]), ago(3 - (i % 50) / 25));
        await again("i-hundred");
        await again("i-rest");
        console.info("i: limits");

        // An order whose stored status nobody can read waits, and the others go on. A cursor
        // nobody wrote ends the pass at that connection; what was done before it stands.
        await connected("j");
        await admit("j", full("j", "j1", ["301"]), ago(2));
        await admit("j", full("j", "j2", ["301"]), ago(1));
        await again("j-waits");
        const broken = "'{records,0,providerOrderStatus,value}'";
        const second =
          "provider_event_id=(SELECT provider_event_id FROM channel_fulfillment_observations WHERE order_reference='j2')";
        await onBoth(
          `UPDATE channel_connector_inbound_payloads SET payload=jsonb_set(payload,${broken},'"Presale"') WHERE ${second}`,
        );
        await exported("j", { "301": card("Umbreon") });
        await connected("j_next");
        await exported("j_next", { "301": card("Umbreon") });
        await admit("j_next", full("j_next", "jn1", ["301"]), ago(1));
        await again("j-unread");
        note("j-reads", await read("j"));
        await onBoth(
          `UPDATE channel_connector_inbound_payloads SET payload=jsonb_set(payload,${broken},'"Ready to Ship"') WHERE ${second}`,
        );
        await onBoth(
          "INSERT INTO channel_fulfillment_consumer VALUES ('j','not-a-cursor') ON CONFLICT (connection_id) DO UPDATE SET cursor=excluded.cursor",
        );
        await comeDue();
        note("j-refused", [await probe(), await ts(), await news()].join(" | "));
        await parity();
        await onBoth("UPDATE channel_fulfillment_consumer SET cursor=NULL WHERE connection_id='j'");
        await again("j-mended");
        console.info("j: refusals");

        // The incumbent notifies nobody, since the wake registry has not enabled
        // Channels; a host given it as a wake context names each commit.
        await admit("i", full("i", "k1", ["301"]), ago(1));
        await comeDue();
        await drainWakes();
        note("k-woke", await probe({ wakes: true }));
        const [last] = await all(native, "SELECT max(global_position)::text AS n FROM event_store_events");
        expect(await drainWakes()).toEqual([
          {
            schemaVersion: 1,
            payloadVersion: 1,
            source: "event-core-postgres",
            kind: "event-store.commit",
            correlationId: expect.any(String),
            emitted: "string",
            payload: {
              sourceContextName: "channels",
              streamCategory: "channels.order-fulfillment",
              eventTypes: ["channels.order-fulfillment-observation.accepted"],
              eventCount: 1,
              firstGlobalPosition: last!.n,
              lastGlobalPosition: last!.n,
            },
          },
        ]);
        await ts();
        expect(await drainWakes()).toEqual([]);
        await news();
        await parity();
        console.info("k: commit wakes");

        // Both workers know the job during a handover, and one runs each interval.
        await admit("i", full("i", "l1", ["301"]), ago(1));
        await admit("i", full("i", "l2", ["305"]), ago(1));
        await comeDue();
        note("l-native", await probe());
        note("l-incumbent-waits", await ts(1, native, control));
        await ts();
        await parity();
        await exported("i", { "305": card("Entei") });
        await comeDue();
        note("l-incumbent", await ts(1, native, control));
        note("l-native-waits", await probe());
        await ts();
        await parity();
        await admit("i", status("l2", "Canceled"), ago(0));
        await again("l-handback");
        console.info("l: handover and handback");

        // Twenty connections a pass, one page after another while the process
        // lives. A new process begins with the first. The pass after one that
        // fails goes on after it, and meets it again when the round comes back.
        const many = Array.from({ length: 34 }, (_, i) => "m" + String(i).padStart(2, "0"));
        for (const id of many) await connected(id);
        for (const id of ["m00", "m20", "m33"]) {
          await exported(id, { "301": card("Umbreon") });
          await admit(id, full(id, id + "-1", ["301"]), ago(1));
        }
        await again("m-first");
        await round("m-round", 4);
        await onBoth(
          "INSERT INTO channel_fulfillment_consumer VALUES ('b','not-a-cursor') ON CONFLICT (connection_id) DO UPDATE SET cursor=excluded.cursor",
        );
        for (const id of ["a_new", "m01", "m21"]) {
          if (id === "a_new") await connected(id);
          await exported(id, { "301": card("Umbreon") });
          await admit(id, full(id, id + "-2", ["301"]), ago(1));
        }
        await admit("b", full("b", "b-2", ["301"]), ago(1));
        await round("m-failed", 4);
        await onBoth("UPDATE channel_fulfillment_consumer SET cursor=NULL WHERE connection_id='b'");
        await round("m-mended", 1);
        console.info("m: the round");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native pass listed, looked at and changed; what the incumbent counted; the facts the native one appended.
const CARD = " \u00b7 Neo Discovery \u00b7 13/75 (Near Mint Holofoil, card)";
const RECEIPTS = [
  "a-contended=contended",
  "a-first=ran 0 0 0 | processed 0 | ",
  "a-not-due=not due | processed 0 | ",
  "a-ebay=ran 0 0 0 | processed 0 | ",
  `b-waits=ran 2 2 2 | processed 6 | b4 active: TCGplayer 202 (null) unlinked location-1; b2 active: Umbreon${CARD} unlinked location-1 + Espeon${CARD} unlinked location-1`,
  "b-reads=b1:awaiting-sale:unmapped b2:accepted b3:awaiting-sale:unmapped b4:accepted b1:channel-order-unmapped:1:open b2:channel-order-unmapped:1:resolved b3:channel-order-unmapped:1:open b4:channel-order-unmapped:1:resolved",
  "b-same=ran 2 2 0 | processed 0 | ",
  `b-half-an-hour=ran 2 2 1 | processed 1 | b1 active: Umbreon${CARD} unlinked location-1`,
  `b-named=ran 2 2 1 | processed 1 | b3 active: Umbreon${CARD} unlinked location-1 + Mew${CARD} unlinked location-1`,
  "b-later=b1:accepted b2:accepted b3:accepted b4:accepted b1:channel-order-unmapped:1:resolved b2:channel-order-unmapped:1:resolved b3:channel-order-unmapped:1:resolved b4:channel-order-unmapped:1:resolved",
  "b-follows=ran 2 2 1 | processed 2 | b2 cancelled",
  "b-followed=b1:accepted b2:accepted b3:accepted b4:accepted b2:accepted b4:refused:accepted-content-changed b1:channel-order-unmapped:1:resolved b2:channel-order-unmapped:1:resolved b3:channel-order-unmapped:1:resolved b4:channel-order-unmapped:1:resolved b4:tcgplayer-order-recording-refused:1:open",
  `c=ran 4 4 2 | processed 8 | c1 active: Umbreon${CARD} unlinked location-2 + Synthetic \u00e9 item sold location-2; c2 active: Umbreon${CARD} unlinked location-2 + Synthetic \u00e9 item stocked location-2; c3 active: Synthetic \u00e9 item stocked location-2; c4 active: Umbreon${CARD} unlinked location-1`,
  "c-reads=c1:accepted c2:accepted c3:accepted c4:accepted",
  "d=ran 6 6 1 | processed 4 | ",
  "d-reads=d1:awaiting-sale:unmapped d2:awaiting-sale:unmapped d3:awaiting-sale:sale-not-found d4:awaiting-sale:sale-not-found d1:channel-order-unmapped:1:open d2:channel-order-unmapped:1:open",
  "d-nameless=ran 6 6 0 | processed 0 | ",
  "d-titled=ran 6 6 1 | processed 1 | d4 active: Titled stocked location-2",
  `e-settled=ran 8 8 2 | processed 4 | e1 active: Umbreon${CARD} unlinked location-1`,
  "e-shipped=ran 8 8 1 | processed 1 | ",
  `e-named=ran 8 8 1 | processed 1 | e3 active: Celebi${CARD} unlinked location-1`,
  "e-reads=e1:accepted e2:refused:settled-by-seller e3:accepted e2:refused:accepted-reference-required e1:channel-order-sale-absent:1:resolved e2:channel-order-sale-absent:1:resolved e3:channel-order-sale-absent:1:resolved",
  "f-waits=ran 10 10 1 | processed 6 | ",
  `f=ran 10 10 1 | processed 1 | f1 active: Umbreon${CARD} unlinked location-1`,
  "f-reads=f1:refused:superseded f1:refused:superseded f1:accepted f1:refused:accepted-reference-required f2:refused:cancelled-before-acceptance f2:refused:cancelled-before-acceptance",
  'f-orders=[{"o":"f1","status":"active","last":22,"says":{"value":"Processing","surface":"detail"}},{"o":"f2","status":"cancelled","last":24,"says":null}]',
  "g-nowhere=ran 12 12 1 | processed 1 | ",
  "g-empty=ran 12 12 0 | processed 0 | ",
  `g-bound=ran 12 12 1 | processed 1 | g1 active: Umbreon${CARD} unlinked location-9`,
  `h-names=ran 14 14 2 | processed 4 | h1 active: Synthetic \u00e9 item (null) unlinked location-1 + Sold out${CARD} unlinked location-1 + Newer (Near Mint Holofoil) unlinked location-1 + Booster Box \u00b7 Neo Discovery (Unopened) unlinked location-1 + Slab \u00b7 Neo Discovery \u00b7 13/75 (Near Mint Holofoil) unlinked location-1 + Charizard (Oversized) \u00b7 Neo Discovery \u00b7 13/75 (Near Mint Holofoil) unlinked location-1 + Pikachu \u00b7 Jumbo Cards \u00b7 13/75 (Near Mint Holofoil) unlinked location-1 + Mew \u00b7 Neo Discovery \u00b7 13/75 (null) unlinked location-1 + Lugia \u00b7 Neo Discovery \u00b7 13/75 (lightly played, card) unlinked location-1 + Ho-Oh \u00b7 Neo Discovery \u00b7 13/75 (Near Mints) unlinked location-1`,
  "h-reads=h1:accepted h2:awaiting-sale:unmapped h3:awaiting-sale:unmapped",
  `i-hundred=ran 16 16 2 | processed 203 | i000 active: Umbreon${CARD} unlinked location-1 to i048 active: Umbreon${CARD} unlinked location-1, 100 facts`,
  `i-rest=ran 16 16 1 | processed 3 | i098 active: Umbreon${CARD} unlinked location-1; i049 active: Umbreon${CARD} unlinked location-1; i099 active: Umbreon${CARD} unlinked location-1`,
  "j-waits=ran 18 18 1 | processed 2 | ",
  `j-unread=ran 20 20 3 | processed 3 | j1 active: Umbreon${CARD} unlinked location-1; jn1 active: Umbreon${CARD} unlinked location-1`,
  "j-reads=j1:accepted j2:awaiting-sale:unmapped",
  "j-refused=item refused | failed | ",
  `j-mended=ran 20 20 1 | processed 1 | j2 active: Umbreon${CARD} unlinked location-1`,
  "k-woke=ran 20 20 2",
  "l-native=ran 20 20 2",
  "l-incumbent-waits=processed 0",
  "l-incumbent=processed 1",
  "l-native-waits=not due",
  `l-handback=ran 20 20 1 | processed 1 | l1 active: Umbreon${CARD} unlinked location-1; l2 active: Entei${CARD} unlinked location-1; l2 cancelled`,
  `m-first=ran 40 40 2 | processed 2 | m00-1 active: Umbreon${CARD} unlinked location-1`,
  `m-round=ran 40 40 0, ran 40 40 2, ran 8 8 2, ran 40 40 0 | processed 0, processed 2, processed 2, processed 0 | m20-1 active: Umbreon${CARD} unlinked location-1; m33-1 active: Umbreon${CARD} unlinked location-1`,
  `m-failed=item refused, ran 40 40 2, ran 40 40 2, ran 6 6 0 | failed, processed 2, processed 2, processed 0 | a_new-2 active: Umbreon${CARD} unlinked location-1; m01-2 active: Umbreon${CARD} unlinked location-1; m21-2 active: Umbreon${CARD} unlinked location-1`,
  `m-mended=ran 40 40 2 | processed 2 | b-2 active: Umbreon${CARD} unlinked location-1`,
];
