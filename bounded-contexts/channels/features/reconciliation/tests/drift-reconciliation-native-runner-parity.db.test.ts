import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import { channelHealthPolicy } from "../../connection-health/domain/policy";
import { hashChannelDesiredState } from "../../listing-composition/domain/canonical";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import type { ChannelSyncRunMember } from "../../tcgplayer-csv/domain/contracts";
import { digestChannelSyncRunMembers } from "../../tcgplayer-csv/domain/digest";
import { tcgplayerSaleKey } from "../../tcgplayer-orders/domain/contracts";
import { composeTcgplayerOrderObservation } from "../../tcgplayer-orders/domain/detail";
import type { RetainedDriftGeneration } from "../domain/generation";
import {
  CHANNEL_RECONCILIATION_POLICY_FALLBACK,
  channelOutboundKillSwitchPolicy,
  channelReconciliationPolicy,
} from "../domain/policy";
import { channelSaleFingerprint } from "../api/sale-recorder";

const name = "channels_drift_reconciliation_parity";
const job = "channels-drift-reconciliation";
const intervalMs = 60_000;
const roles = ["drift_target_writer", "drift_lease_writer"] as const;
// Each side has both databases of its own.
const schemas = ["drift_native", "drift_control", "incumbent_channels", "incumbent_control"] as const;
type Side = Readonly<Record<"channels" | "control", PgTransactionalPool>>;

function configuration() {
  const url = process.env.CHANNELS_DRIFT_RECONCILIATION_URL,
    marker = process.env.CHANNELS_DRIFT_RECONCILIATION_MARKER,
    binary = process.env.CHANNELS_DRIFT_RECONCILIATION_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_DRIFT_RECONCILIATION_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_drift_reconciliation_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_drift_reconciliation_parity$/u.test(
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
    throw new Error("invalid channels drift reconciliation fixture");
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
          [name, "channels-drift-reconciliation-parity:" + marker, roles, major],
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
  const databases = schemas.map((schema) => schemaPool(raw, schema));
  const side = (from: number): Side => ({ channels: databases[from]!, control: databases[from + 1]! });
  const [native, inc] = [side(0), side(2)];
  for (const { channels: target, control } of [native, inc]) {
    // The context's whole deployed schema, its migrations included.
    await bootstrapContextDatabase(channels, target);
    await control.query(platformControlPlaneSchemaSql);
  }
  // The policy table's lock needs UPDATE; no policy is written.
  await native.channels.query(`GRANT SELECT,UPDATE ON platform_policy_documents TO drift_target_writer;
        GRANT SELECT ON channel_connections,platform_policy_document_history,channels_channel_listing_links,
          channels_listing_publication_facts,channel_inventory_snapshots,channel_inventory_snapshot_rows,channel_sync_runs,channel_sync_run_rows,
          channel_order_observations,channel_order_lines,channel_missed_sale_gaps TO drift_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channel_reconciliation_state,channel_reconciliation_items,channel_reconciliation_findings,
          channel_reconciliation_health_observations,channel_connection_health,channel_connection_attention,
          channel_outbound_lanes,channel_outbound_operations,event_store_streams,event_store_aggregate_snapshots TO drift_target_writer;
        GRANT SELECT,INSERT ON channel_reconciliation_attention_resolutions,channel_health_observations,event_store_events TO drift_target_writer;
        GRANT SELECT,UPDATE ON channel_drift_decisions TO drift_target_writer;
        GRANT INSERT ON channel_reconciliation_metrics TO drift_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO drift_target_writer`);
  await native.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO drift_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO drift_lease_writer`);
  return { native, inc, passwords };
}

/** The worker's own services over one side's database. No sale is recorded here. */
const composed = ({ channels: target }: Side) =>
  channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: async () => {
      throw new Error("no sale is recorded in this fixture");
    },
  });

/** The worker's own scheduled runner of the job. */
function incumbent(side: Side) {
  const runners = channels.workerJobFactories.createChannelsScheduledReconciliationRunners({
    services: { channels: composed(side) },
    controlPlane: createPostgresPlatformControlPlane(side.control),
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

/** The milliseconds before and after the run within which a time is one of its own. */
const [before, after] = [400_000, 2_400_000];
/** How far apart two times of one row are, where the later one is the run's own. */
const apart: Readonly<Record<string, string>> = {
  event_store_events: `'at once',occurred_at=recorded_at,
      'leased',(payload->>'leaseExpiresAt')::timestamptz-(payload->>'startedAt')::timestamptz,
      'as it began',(SELECT begun.payload->>'startedAt'=t.payload->>'completedAt' FROM event_store_events AS begun
        WHERE begun.stream_id=t.stream_id AND begun.stream_version=t.stream_version-1 AND t.payload ? 'completedAt')`,
  channel_reconciliation_state: `'due after',CASE WHEN next_due_at>updated_at THEN next_due_at-updated_at END,
      'leased',lease_expires_at-updated_at`,
};
/**
 * Everything a side holds, by its table, so a pass that wrote anywhere else would show. An event is
 * named by its place in its stream, because each runtime mints its own ids, and a time of this run only
 * as one. The fixture's own times are older or later than the run's. What is told of `without` is left out.
 */
async function kept({ channels: db }: Side, since: number, without: readonly string[]) {
  const found = new Map<string, string[]>();
  const named = new Map<string, string>();
  for (const { id, name } of await all(
    db,
    "SELECT event_id AS id,stream_id||'@'||stream_version AS name FROM event_store_events",
  ))
    named.set(String(id), String(name));
  const plain = (row: string) =>
    row
      .replace(/\bevt_[0-9A-HJKMNP-TV-Z]{26}\b/gu, (id) => named.get(id) ?? id)
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)/gu, (at) => {
        const time = Date.parse(at);
        return time >= since - before && time <= Date.now() + after ? "recent" : at;
      });
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  // A position is the store's own, and a rolled back append spends some.
  const rows = await all(
    db,
    tables
      .map(({ name }) => {
        const timed = apart[String(name)];
        const row = `(to_jsonb(t)-$1::text[])${timed ? `||jsonb_build_object(${timed})` : ""}`;
        return `SELECT '${String(name)}' AS name,(${row})::text AS row FROM "${String(name)}" t`;
      })
      .join(" UNION ALL "),
    [["global_position", "source_global_position"]],
  );
  const theirs = without.length > 0 && new RegExp(`\\b(?:acc_)?(?:${without.join("|")})\\b`, "u");
  for (const { name } of tables) found.set(String(name), []);
  for (const { name, row } of rows)
    if (!theirs || !theirs.test(String(row))) found.get(String(name))!.push(plain(String(row)));
  for (const rows of found.values()) rows.sort();
  // An operation names its event's position too. What was in place already comes from a case here, without an event.
  expect(
    await all(
      db,
      `SELECT operation_id FROM channel_outbound_operations o LEFT JOIN event_store_events e ON e.event_id=o.source_event_id
          WHERE e.global_position IS DISTINCT FROM o.source_global_position AND o.in_place_at IS NULL`,
    ),
  ).toEqual([]);
  return found;
}
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

type ProbeInput = { interval?: number; wakes?: true };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-drift-reconciliation-"));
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
      const given = { target, control, marker: config.marker, interval: intervalMs };
      const probe = async (input: ProbeInput = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          // Longer than the pass, which ends itself.
          timeout: 90_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 4_096) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ ...given, ...input }));
        if (!(await done)) throw new Error("channels drift reconciliation runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string") throw new Error("invalid runner receipt");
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
  "compares sellers' Live listings natively with the incumbent's runs, differences, decisions, sends, health, refusals, recovery, limits, wakes and handover",
  async () => {
    if (!config) throw new Error("missing channels drift reconciliation fixture");
    const receipts: string[] = [];
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const listener = (await pools.admin.connect()) as Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
      on: (event: "notification", listener: (message: { channel: string; payload?: string }) => void) => void;
    };
    try {
      const { native, inc, passwords } = await setup(pools.admin, config.marker, config.major);
      const sides = [native, inc];
      const since = Date.now();
      /** A time of the fixture's own, so many hours before the run or, below zero, after it. */
      const ago = (hours: number) => new Date(since - hours * 3_600_000).toISOString();

      // Notifications arrive in commit order, so once a drain's own sentinel
      // does, so has every wake committed before it.
      const wakes: Record<string, unknown>[] = [];
      let drains = 0;
      let pending: { id: string; resolve: () => void } | undefined;
      listener.on("notification", (message) => {
        const { emittedAt, ...rest } = JSON.parse(message.payload ?? "null") as Record<string, unknown>;
        if ("drain" in rest) {
          if (rest.drain === pending?.id) pending?.resolve();
          return;
        }
        wakes.push({ ...rest, emitted: typeof emittedAt, on: message.channel });
      });
      for (const channel of ["platform_event_store_commits", "durable_job_events"])
        await listener.query("LISTEN " + channel);
      const drainWakes = async () => {
        const id = "drain-" + ++drains;
        const seen = new Promise<void>((resolve) => {
          pending = { id, resolve };
        });
        await pools.admin.query("SELECT pg_notify($1, $2)", ["durable_job_events", JSON.stringify({ drain: id })]);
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

      const on =
        (database: keyof Side) =>
        async (sql: string, values: readonly unknown[] = []) => {
          for (const side of sides) await side[database].query(sql, values);
        };
      const inChannels = on("channels");
      // Every connection has a seller of its own, because the job works by store.
      const accountOf = (store: string) => "acc_" + store;

      type Fact = Readonly<{
        stream: string;
        type: string;
        payload: Record<string, unknown>;
        account: string;
        at?: string;
      }>;
      type Query = readonly [sql: string, values: readonly unknown[]];
      let facts = 0;
      /** Adds facts to a side, at most one to a stream, as the seller's own work does. */
      const saying = (said: readonly Fact[]): Query => [
        `WITH said AS (SELECT * FROM jsonb_to_recordset($1::text::jsonb)
                AS f(event text,stream text,type text,payload jsonb,account text,at timestamptz)),
              head AS (INSERT INTO event_store_streams (stream_id,current_version,updated_at) SELECT stream,1,at FROM said
                ON CONFLICT (stream_id) DO UPDATE SET current_version=event_store_streams.current_version+1,updated_at=excluded.updated_at
                RETURNING stream_id,current_version)
            INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,
                occurred_at,recorded_at,performed_by_user_id,for_account_id)
              SELECT event,stream,current_version,'tnt_'||account,'channels',regexp_replace(stream,'-[^-]*$',''),type,payload,at,at,'usr_seller',account
                FROM said JOIN head ON stream_id=stream ORDER BY event`,
        [
          JSON.stringify(
            said.map((fact) => ({
              at: ago(96),
              ...fact,
              event: "evt_seed_" + String(++facts).padStart(6, "0"),
            })),
          ),
        ],
      ];
      const say = (said: readonly Fact[]) => inChannels(...saying(said));

      type Connected = Readonly<{ status?: string; provider?: string; environment?: string; spoken?: boolean }>;
      /** Stores as their connections' own projections and streams keep them. */
      const connected = async (
        stores: string | readonly string[],
        { status = "active", provider = "tcgplayer", environment = "sandbox", spoken = true }: Connected = {},
      ) => {
        const ids = [stores].flat();
        const bindings = [{ storageLocationId: "shelf", revision: 1 }];
        await inChannels(
          `INSERT INTO channel_connections (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,bindings,
              projection_updated_at,last_stream_version)
            SELECT id,'acc_'||id,$2,$3,$4,$5::text,$5::text::timestamptz,$6::text::jsonb,$5::text::timestamptz,2 FROM unnest($1::text[]) AS id`,
          [ids, provider, environment, status, ago(96), JSON.stringify(bindings)],
        );
        await inChannels(
          `INSERT INTO channels_connection_facts (connection_id,account_id,provider_key,environment,status,updated_at,connection_stream_version)
            SELECT id,'acc_'||id,$2,$3,$4,$5,2 FROM unnest($1::text[]) AS id`,
          [ids, provider, environment, status, ago(96)],
        );
        if (!spoken) return;
        const told = (kind: string, of: (id: string) => Record<string, unknown> = () => ({})) =>
          say(
            ids.map((id) => ({
              stream: "channels.connection-" + id,
              type: "channels.connection." + kind,
              payload: { connectionId: id, ...of(id) },
              account: accountOf(id),
            })),
          );
        await told("connected", (id) => ({
          accountId: accountOf(id),
          providerKey: provider,
          environment,
          createdAt: ago(96),
        }));
        if (status === "pending-setup") return;
        await told("activated", () => ({ credentialReference: null, bindings }));
        if (status !== "active") await told(status);
      };
      /** Keeps stores out of every later pass. */
      const retired = (...stores: string[]) =>
        inChannels("UPDATE channel_connections SET status='disconnected' WHERE connection_id=ANY($1::text[])", [
          stores,
        ]);

      const nearMint = "Near Mint";
      const keyOf = (sku: string) => "product:" + sku;
      const external = (sku: string, condition: string | null = nearMint) =>
        tcgplayerExternalListingId(keyOf(sku), condition);

      type Wanted = Readonly<{
        /** The channel's own listing it is linked to, or null for a link that names none. */
        sku: string | null;
        condition?: string | null;
        price?: number;
        quantity?: number;
        intent?: "publish" | "update" | "delist";
        /** How the link says the listing stands on the channel. */
        shown?: string;
        pushed?: number | null;
        currency?: string;
        /** The account the listing's own facts name. */
        owner?: string | null;
      }>;
      const asked = new Map<string, number>();
      /** What Chase Sets now wants of some listings of a store, each its next desired state. */
      const wants = async (store: string, listings: Readonly<Record<string, Wanted>>) => {
        const rows = Object.entries(listings).map(([id, wanted]) => {
          const { sku, condition = nearMint, price = 1_000, quantity = 2, currency = "USD" } = wanted;
          const { intent = "update", shown = "published", owner = accountOf(store) } = wanted;
          const sequence = (asked.get(id) ?? 0) + 1;
          asked.set(id, sequence);
          const listingRevision = 6 + sequence;
          const { pushed = listingRevision - 1 } = wanted;
          const amount = { amountMinor: price, currency };
          const payload = {
            connectionId: store,
            channelListingId: id,
            listingId: "of_" + id,
            listingRevision,
            desiredStateSequence: sequence,
            desiredStateHash: digest(`${id} ${sequence}`),
            intent,
            ...(intent === "delist"
              ? {
                  delist: {
                    channelListingId: id,
                    listingRevision,
                    lastPublishedPrice: amount,
                    lastPublishedQuantity: quantity,
                    delistReasons: ["listing-not-active"],
                  },
                }
              : {
                  draft: {
                    channelListingId: id,
                    listingRevision,
                    title: "Card " + id,
                    description: "A card",
                    categoryKey: "category",
                    conditionKey: "condition",
                    price: amount,
                    quantity,
                    attributes: [],
                  },
                }),
          };
          return {
            id,
            sequence,
            payload,
            owner,
            shown,
            pushed,
            external: sku === null ? null : external(sku, condition),
          };
        });
        await say(
          rows.map(({ id, payload }) => ({
            stream: "channels.channel-listing-" + id,
            type: "channels.channel-listing.desired-state-changed",
            payload,
            account: accountOf(store),
          })),
        );
        const given = JSON.stringify(rows);
        await inChannels(
          `INSERT INTO channels_listing_publication_facts (listing_id,account_id,inventory_item_id,catalog_item_id,price_amount,
              price_currency_code,quantity_cap,selected_options,selected_option_key,listing_status,updated_at,listing_stream_version)
            SELECT payload->>'listingId',owner,'item_'||id,'card_'||id,'10.00','USD',2,'[]','key','active',$2,1
              FROM jsonb_to_recordset($1::text::jsonb) AS w(id text,payload jsonb,owner text) WHERE owner IS NOT NULL
            ON CONFLICT (listing_id) DO UPDATE SET account_id=excluded.account_id`,
          [given, ago(96)],
        );
        await inChannels(
          `INSERT INTO channels_channel_listing_links (connection_id,listing_id,channel_listing_id,external_listing_id,last_desired_state_sequence,
              last_desired_listing_revision,last_desired_state_hash,last_desired_intent,last_desired_payload,last_pushed_listing_revision,
              publish_state,updated_at,last_stream_version)
            SELECT payload->>'connectionId',payload->>'listingId',id,external,sequence,(payload->>'listingRevision')::bigint,
                payload->>'desiredStateHash',payload->>'intent',payload,pushed,shown,$2,sequence
              FROM jsonb_to_recordset($1::text::jsonb) AS w(id text,sequence bigint,payload jsonb,external text,pushed bigint,shown text)
            ON CONFLICT (connection_id,listing_id) DO UPDATE SET external_listing_id=excluded.external_listing_id,
              last_desired_state_sequence=excluded.last_desired_state_sequence,last_desired_listing_revision=excluded.last_desired_listing_revision,
              last_desired_state_hash=excluded.last_desired_state_hash,last_desired_intent=excluded.last_desired_intent,
              last_desired_payload=excluded.last_desired_payload,last_pushed_listing_revision=excluded.last_pushed_listing_revision,
              publish_state=excluded.publish_state,last_stream_version=excluded.last_stream_version`,
          [given, ago(96)],
        );
      };

      type Shown = Readonly<{ sku: string; condition?: string | null; price?: number | null; quantity?: number }>;
      type Export = Readonly<{
        source?: "connector-captured" | "operator-declared" | "ingest";
        surface?: "live" | "staged";
        /** How many rows its file had. */
        of?: number;
        /** When the server took it, as `ago` counts. */
        taken?: number;
      }>;
      const exported = new Map<string, number>();
      /** An export of a store's listings on the channel as its import kept it, with one of the seller's own. */
      const uploaded = async (
        store: string,
        captured: number,
        listings: readonly Shown[],
        { source = "connector-captured", surface = "live", of, taken = captured }: Export = {},
      ) => {
        const generation = (exported.get(store + surface) ?? 0) + 1;
        exported.set(store + surface, generation);
        const id = [store, surface, generation].join("_");
        const rows = [...listings, { sku: "9", price: 125, quantity: 5 }].map((row, at) => {
          const { sku, condition = nearMint, price = 1_000, quantity = 2 }: Shown = row;
          const text = price === null ? "a price" : (price / 100).toFixed(2);
          return { key: keyOf(sku), condition, price, quantity, text, at: at + 2 };
        });
        await inChannels(
          `INSERT INTO channel_inventory_snapshots (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,
              completeness,ingested_at,captured_at,captured_at_source) VALUES ($1,$2,$3,'tcgplayer',$4,$5,'unverified',$6,$7,$8)`,
          [id, generation, store, surface, of ?? rows.length, ago(taken), ago(captured), source],
        );
        await inChannels(
          `INSERT INTO channel_inventory_snapshot_rows (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,
              condition_text,total_quantity,pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,
              ingested_at,captured_at,captured_at_source)
            SELECT snapshot_id,snapshot_generation,connection_id,provider_key,surface,key,condition,quantity,0,text,price,'USD','{}',at,
                ingested_at,captured_at,captured_at_source
              FROM channel_inventory_snapshots CROSS JOIN jsonb_to_recordset($2::text::jsonb)
                AS r(key text,condition text,price bigint,quantity int,text text,at int) WHERE snapshot_id=$1`,
          [id, JSON.stringify(rows)],
        );
      };

      let runs = 0;
      type Imported = Readonly<{ digested?: string; counted?: number; sequence?: number }>;
      /** A file the seller had the channel take, after which its listings are ones Chase Sets applied. */
      const imported = async (store: string, listings: Readonly<Record<string, Shown>>, given: Imported = {}) => {
        const run = `${store}_run_${++runs}`;
        const members = Object.entries(listings).map(
          ([id, { sku, condition = nearMint, price, quantity = 2 }], ordinal): ChannelSyncRunMember => ({
            operationId: "op_" + id,
            attemptId: "try_" + id,
            claimGeneration: 1,
            reservationId: "held_" + run,
            channelListingId: id,
            listingId: "of_" + id,
            desiredStateSequence: 1,
            listingRevision: 7,
            payloadDigest: digest(id),
            ordinal,
            memberKind: "already-satisfied",
            externalKey: keyOf(sku),
            conditionText: condition,
            basisSnapshotId: "basis",
            basisSnapshotGeneration: 1,
            basisTotalQuantity: quantity,
            basisPriceAmountMinor: price ?? 1_000,
            targetQuantity: quantity,
            targetPriceAmountMinor: price ?? 1_000,
            csvRow: null,
            refusalReason: null,
            mappingDimension: null,
            mappingSourceKey: null,
            providerAction: "not-attempted-already-satisfied",
          }),
        );
        const { digested = digestChannelSyncRunMembers(members), counted = members.length, sequence = runs } = given;
        await inChannels(
          `INSERT INTO channel_sync_runs (run_id,revision,sequence,connection_id,provider_key,reservation_id,claimant_kind,claimant_id,
              lease_expires_at,state,basis_snapshot_id,basis_snapshot_generation,csv_header,member_count,member_digest,created_at,updated_at,
              last_stream_version)
            VALUES ($1,1,$2,$3,'tcgplayer','held_'||$1,'connector','pair_1',$4,'applied','basis',1,'[]',$5,$6,$4,$4,1)`,
          [run, sequence, store, ago(90), counted, digested],
        );
        await inChannels(
          `INSERT INTO channel_sync_run_rows (run_id,operation_id,ordinal,reservation_id,attempt_id,claim_generation,channel_listing_id,
              listing_id,desired_state_sequence,listing_revision,payload_digest,member_kind,external_key,condition_text,basis_snapshot_id,
              basis_snapshot_generation,basis_total_quantity,basis_price_amount_minor,target_quantity,target_price_amount_minor,provider_action)
            SELECT $1,"operationId",ordinal,"reservationId","attemptId",1,"channelListingId","listingId",1,7,"payloadDigest",'already-satisfied',
                "externalKey","conditionText",'basis',1,"targetQuantity","targetPriceAmountMinor","targetQuantity","targetPriceAmountMinor",
                'not-attempted-already-satisfied'
              FROM jsonb_to_recordset($2::text::jsonb) AS m("operationId" text,ordinal int,"reservationId" text,"attemptId" text,
                "channelListingId" text,"listingId" text,"payloadDigest" text,"externalKey" text,"conditionText" text,"targetQuantity" int,
                "targetPriceAmountMinor" bigint)`,
          [run, JSON.stringify(members)],
        );
      };
      /** A change the seller's own browser made on the channel, proven there at a time or not yet. */
      const moved = async (
        store: string,
        proven: number | null,
        listings: Readonly<Record<string, Shown>>,
        sequence = runs + 1,
      ) => {
        const run = `${store}_run_${++runs}`;
        const rows = Object.entries(listings).map(([id, shown], ordinal) => {
          const { sku, condition = nearMint, price = 1_000, quantity = 2 } = shown;
          return { id, key: keyOf(sku), condition, price, quantity, payload: digest(id), ordinal };
        });
        const state = proven === null ? "awaiting-live-verification" : "applied";
        await inChannels(
          `INSERT INTO channel_sync_runs (run_id,revision,sequence,connection_id,provider_key,reservation_id,claimant_kind,claimant_id,
              lease_expires_at,state,basis_kind,basis_digest,csv_header,member_count,member_digest,upload_attempted_at,upload_file_name,
              staged_readback,move_attempted_at,live_readback,created_at,updated_at,last_stream_version)
            VALUES ($1,1,$2,$3,'tcgplayer','held_'||$1,'connector','pair_1',$4,$5,'connector-readback',$6,'[]',$7,$6,$4,'upload.csv','{}',$4,
              $8::jsonb,$4,$4,1)`,
          [run, sequence, store, ago(proven ?? 1), state, digest(run), rows.length, proven === null ? null : "{}"],
        );
        await inChannels(
          `INSERT INTO channel_sync_run_rows (run_id,operation_id,ordinal,reservation_id,attempt_id,claim_generation,channel_listing_id,
              listing_id,desired_state_sequence,listing_revision,payload_digest,member_kind,external_key,condition_text,basis_total_quantity,
              basis_price_amount_minor,target_quantity,target_price_amount_minor,csv_row_json)
            SELECT $1,'op_'||id,ordinal,'held_'||$1,'try_'||id,1,id,'of_'||id,1,7,payload,'composed',key,condition,0,1,quantity,price,'{}'
              FROM jsonb_to_recordset($2::text::jsonb)
                AS m(id text,key text,condition text,price bigint,quantity int,payload text,ordinal int)`,
          [run, JSON.stringify(rows)],
        );
      };

      type Placed = Readonly<{ sequence?: number; name?: string }>;
      /** Changes that asked for what an export already showed, so nothing was sent, as a report of them is kept. */
      const placed = async (
        store: string,
        at: number,
        listings: Readonly<Record<string, Shown>>,
        { sequence = 1, name = "in_place" }: Placed = {},
      ) => {
        for (const [id, { sku, condition = nearMint, price = 1_000, quantity = 2 }] of Object.entries(listings)) {
          const amount = { amountMinor: price, currency: "USD" };
          const payload = quantity
            ? { kind: "draft", draft: { price: amount, quantity } }
            : { kind: "delist", delist: { lastPublishedPrice: amount, lastPublishedQuantity: 0 } };
          const operation = [name, id, sequence].join("_");
          await inChannels(
            `INSERT INTO channel_outbound_operations (operation_id,connection_id,channel_listing_id,listing_id,operation_kind,listing_revision,
                source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,link_write_state,source_event_id,
                source_stream_id,source_stream_version,source_global_position,source_desired_state_hash,source_occurred_at,enqueued_at,
                terminal_at,in_place_snapshot_id,in_place_external_listing_id,in_place_at)
              VALUES ($1,$2,$3,'of_'||$3,$4,$5::bigint+6,$5,$6::text::jsonb,$7,'succeeded',2,$8::text::timestamptz,'applied',$1,$1,$5,1,$7,
                $8::text::timestamptz,$8::text::timestamptz,$8::text::timestamptz,$1||'_export',$9,$8::text::timestamptz)`,
            [
              operation,
              store,
              id,
              quantity ? "update" : "delist",
              sequence,
              JSON.stringify(payload),
              digest(operation),
              ago(at),
              external(sku, condition),
            ],
          );
        }
      };
      /** How a store's newest run by the seller's browser stands, and when that wrote something. */
      const wrote = (store: string, at: number, { state = "awaiting-live-verification", live = true } = {}) =>
        inChannels(
          "UPDATE channel_sync_runs SET state=$2,upload_attempted_at=$3::text::timestamptz,move_attempted_at=CASE WHEN $4 THEN $3::text::timestamptz END WHERE run_id=$1",
          [`${store}_run_${runs}`, state, ago(at), live],
        );

      let orders = 0;
      type Ordered = Readonly<{ recorded?: boolean; state?: string; unread?: boolean; restated?: boolean }>;
      /** An order the seller's browser uploaded, whose sale of a card Inventory has recorded or not. */
      const ordered = async (
        store: string,
        soldAt: number,
        { sku, quantity }: Readonly<{ sku: string; quantity: number }>,
        { recorded = true, state = "completed", unread = false, restated = false }: Ordered = {},
      ) => {
        const number = `${store}-${++orders}`;
        const order = composeTcgplayerOrderObservation("pull_1", {
          orderNumber: number,
          createdAt: ago(soldAt),
          status: "ReadyToShip",
          products: [{ productId: 7_000 + Number(sku), skuId: Number(sku), quantity, unitPrice: 10 }],
        });
        await inChannels(
          `INSERT INTO channel_order_observations (provider_event_id,connection_id,account_id,sequence,order_reference,record,state,received_at)
            VALUES ('order_'||$1,$2,$3,$4,$1,$5::text::jsonb,$6,$7)`,
          [
            number,
            store,
            accountOf(store),
            orders,
            JSON.stringify(unread ? { version: 1, kind: "order" } : order),
            state,
            ago(soldAt),
          ],
        );
        const [line] = order.lines;
        if (!recorded || !line) return;
        await inChannels(
          `INSERT INTO channel_order_lines (connection_id,sale_key_fingerprint,facts_fingerprint,committed_sale,backdated) VALUES ($1,$2,$3,'{}',true)`,
          [
            store,
            channelSaleFingerprint(tcgplayerSaleKey(accountOf(store), store, number, line)),
            restated ? digest(number) : hashChannelDesiredState({ ...line, soldAt: ago(soldAt), currencyCode: "USD" }),
          ],
        );
      };

      const contextOf = (store: string) =>
        ({
          tenantId: "tnt_" + accountOf(store),
          audit: { performedByUserId: "usr_seller", forAccountId: accountOf(store) },
        }) as EventStoreContext;
      /** The seller's answer to a store's open differences, or to one of them, as Channels takes it. */
      const answered = async (store: string, decision: "keep" | "restore", listing?: string) => {
        const told: string[] = [];
        for (const side of sides) {
          const { reconciliation } = composed(side);
          const differences = await reconciliation.readListingDifferences({
            accountId: accountOf(store),
            connectionId: store,
          });
          const keys = (differences?.rows ?? [])
            .map(({ key }) => key)
            .filter((key) => listing === undefined || key.endsWith("." + listing));
          const { settled, changed } = await reconciliation.settleListingDifferences(
            { connectionId: store, keys, decision },
            contextOf(store),
          );
          told.push(`${settled} settled ${changed} moved on`);
        }
        expect(told[0]).toBe(told[1]);
        return told[0]!;
      };

      let documents = 0;
      type Document = Readonly<{ from?: number; until?: number | null; status?: string; events?: number }>;
      /** A version of an operator's policy, and how to take it back. */
      const ruled = async (
        key: string,
        value: unknown,
        { from = 90, until = null, status = "active", events = 1 }: Document = {},
      ) => {
        const document = "pol_" + ++documents;
        await inChannels(
          `WITH document AS (INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,
                effective_from,effective_until,created_at,updated_at,stream_version)
              VALUES ($1,$2,'channels','v1',$3,$4::text::jsonb,$5,$6,$5,$5,$7) RETURNING *)
            INSERT INTO platform_policy_document_history (event_id,document_id,policy_key,event_type,actor_user_id,status,value,effective_from,
                effective_until,recorded_at)
              SELECT 'evt_'||$1||'_'||nth,document_id,policy_key,'platform-policy.document.revised','usr_operator',status,value,effective_from,
                  effective_until,updated_at FROM document CROSS JOIN generate_series(1,$8::integer) AS nth`,
          [document, key, status, JSON.stringify(value), ago(from), until === null ? null : ago(until), events, events],
        );
        return async () => {
          for (const table of ["platform_policy_document_history", "platform_policy_documents"])
            await inChannels(`DELETE FROM ${table} WHERE document_id=$1`, [document]);
        };
      };

      /** The nth request to send a listing again, which no run has acted on yet, as Channels keeps it. */
      const asking = (store: string, listing: string, nth = 1): readonly Query[] => {
        const operationId = `again_${listing}_${nth}`;
        const command = {
          connectionId: store,
          channelListingId: listing,
          expectedDecisionRevision: nth - 1,
          operationId,
        };
        return [
          saying([
            {
              stream: `channels.channel-drift-decision-${store}-${listing}`,
              type: "channels.channel-drift.repush-requested",
              payload: command,
              account: accountOf(store),
            },
          ]),
          [
            `WITH asked AS (INSERT INTO channel_drift_decisions (connection_id,channel_listing_id,revision,repush_requested,last_operation_id,
                  updated_at) VALUES ($1,$2,$6,true,$3,$4)
                ON CONFLICT (connection_id,channel_listing_id) DO UPDATE SET revision=excluded.revision,last_operation_id=excluded.last_operation_id
                RETURNING *)
              INSERT INTO channel_drift_decision_operations (operation_id,connection_id,channel_listing_id,command_kind,command_fingerprint,
                  resulting_revision,recorded_at)
                SELECT last_operation_id,connection_id,channel_listing_id,'repush',$5,revision,updated_at FROM asked`,
            [store, listing, operationId, ago(2), digest(JSON.stringify({ kind: "repush", ...command })), nth],
          ],
        ];
      };
      const asks = async (store: string, listing: string) => {
        for (const query of asking(store, listing)) await inChannels(...query);
      };
      /** An operation that already carries one of a listing's desired states to its channel. */
      const carried = (listing: string, sequence: number, status: "pending" | "in-flight" | "succeeded" | "failed") =>
        inChannels(
          `INSERT INTO channel_outbound_operations (operation_id,connection_id,channel_listing_id,listing_id,operation_kind,listing_revision,
              source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,source_event_id,source_stream_id,
              source_stream_version,source_global_position,source_desired_state_hash,source_occurred_at,enqueued_at,attempt_id,claimant_kind,
              claim_owner_id,reservation_id,claimed_until,terminal_at)
            SELECT 'cop_'||$1||'_'||stream_version,payload->>'connectionId',$1,payload->>'listingId','update',(payload->>'listingRevision')::bigint,
                stream_version,'{}',payload->>'desiredStateHash',$3,1,occurred_at,event_id,stream_id,stream_version,global_position,
                payload->>'desiredStateHash',occurred_at,occurred_at,CASE $3 WHEN 'in-flight' THEN 'try_'||$1 END,
                CASE $3 WHEN 'in-flight' THEN 'connector' END,CASE $3 WHEN 'in-flight' THEN 'pair_1' END,
                CASE $3 WHEN 'in-flight' THEN 'held_'||$1 END,CASE $3 WHEN 'in-flight' THEN $4::text::timestamptz END,
                CASE WHEN $3 IN ('succeeded','failed') THEN occurred_at END
              FROM event_store_events WHERE stream_id='channels.channel-listing-'||$1 AND stream_version=$2`,
          [listing, sequence, status, ago(-1)],
        );

      const comeDue = async () => {
        for (const { control } of sides) await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      /** Makes stores due that had a run, as their cadence would. */
      const due = (...stores: string[]) =>
        inChannels("UPDATE channel_reconciliation_state SET next_due_at=$2 WHERE connection_id=ANY($1::text[])", [
          stores,
          ago(1),
        ]);
      /** The incumbent's pass over a side, by its own count or what it threw. */
      const ts = async (side = inc) => {
        try {
          const { processed } = await leased(side.control, "job:" + job, "drift-incumbent", () =>
            incumbent(side).runOnce({} as never),
          );
          return "processed " + processed;
        } catch (error) {
          return "failed: " + (error instanceof Error ? error.message : "without a reason");
        }
      };
      /** Stores whose sides differ for a reason their case gives. */
      const aside: string[] = [];
      const parity = async () => {
        const [ours, theirs] = [await kept(native, since, aside), await kept(inc, since, aside)];
        expect([...ours.keys()]).toEqual([...theirs.keys()]);
        // Only what differs is shown, because a case can leave hundreds of rows.
        const beyond = (rows: string[], others: string[]) => {
          const left = [...others];
          return rows.filter((row) => {
            const at = left.indexOf(row);
            if (at >= 0) left.splice(at, 1);
            return at < 0;
          });
        };
        for (const [what, rows] of theirs) {
          const found = ours.get(what)!;
          if (found.length === rows.length && found.every((row, at) => row === rows[at])) continue;
          const [native, incumbent] = [beyond(found, rows), beyond(rows, found)];
          const only = (rows: string[]) => [rows.length, ...rows.slice(0, 2)];
          expect(only(native), what).toEqual(only(incumbent));
        }
      };
      /** What a side made of a store: its run, what still differs, what it queued and the health it told. */
      const stands = async (store: string, { channels: db }: Side = native) => {
        const read = (sql: string) => all(db, sql, [store]);
        const [run] = await read(
          "SELECT state,generation,counts,drift_generation AS drift FROM channel_reconciliation_state WHERE connection_id=$1",
        );
        if (!run) return store + " has no run";
        const counts = Object.entries(run.counts as Record<string, number>).filter(([, n]) => n > 0);
        const drift = run.drift as RetainedDriftGeneration | null;
        const members = (drift?.members ?? []).map(({ identity, kind, settlement, recoveryRequested }) =>
          [identity.replace(/-[a-f0-9]{64}$/u, ""), kind, settlement, ...(recoveryRequested ? ["asked"] : [])].join(
            " ",
          ),
        );
        const open = await read(
          "SELECT kind,safe_reason FROM channel_reconciliation_findings WHERE connection_id=$1 AND open ORDER BY finding_id",
        );
        const queued = await read(
          "SELECT operation_origin,status FROM channel_outbound_operations WHERE connection_id=$1 ORDER BY 1,2,operation_id",
        );
        const [health] = await read(
          `SELECT payload->>'outcome' AS outcome,payload->>'reasonCode' AS reason,consumed_at IS NOT NULL AS told
              FROM channel_reconciliation_health_observations WHERE payload->>'connectionId'=$1 ORDER BY occurred_at DESC,source_work_id DESC LIMIT 1`,
        );
        return [
          `${store} ${String(run.state)} ${String(run.generation)}: ${counts.map(([what, n]) => what + " " + n).join(", ")}`,
          ...(drift ? [`${drift.generation} ${drift.resolution ?? "open"}: ${members.join(", ")}`] : []),
          ...open.map((finding) => `${String(finding.kind)} ${String(finding.safe_reason)}`),
          ...queued.map((operation) => `${String(operation.operation_origin)} ${String(operation.status)}`),
          ...(health ? [`${String(health.outcome)} ${String(health.reason)}${health.told ? "" : " untold"}`] : []),
        ].join("; ");
      };
      /** A pass while a rival makes it wait for a lock, and what changes before it lets go. */
      const against = async (
        db: PgTransactionalPool,
        locked: (rival: PgQueryable) => Promise<unknown>,
        pass: () => Promise<string>,
        change: () => Promise<unknown>,
      ) => {
        const rival = await db.connect();
        try {
          await rival.query("BEGIN");
          await locked(rival);
          const raced = pass();
          // A busy machine takes a while to start one.
          const until = Date.now() + 30_000;
          while ((await all(pools.admin, "SELECT FROM pg_locks WHERE NOT granted")).length === 0) {
            if (Date.now() > until) throw new Error("the pass never waited for the rival");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          await change();
          await rival.query("COMMIT");
          return await raced;
        } catch (error) {
          await rival.query("ROLLBACK");
          throw error;
        } finally {
          rival.release();
        }
      };
      /** Refuses a write in one side's database until it is dropped. */
      const refusing = async (db: PgQueryable, table: string, event: "INSERT" | "UPDATE", when: string) => {
        const refuse = "refuse_" + table;
        await db.query(`CREATE FUNCTION ${refuse}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the fixture'; END $$;
          CREATE TRIGGER refuse BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION ${refuse}()`);
        return () => db.query(`DROP TRIGGER refuse ON ${table}; DROP FUNCTION ${refuse}()`);
      };
      /** Both runtimes' work while a write of theirs is refused. */
      const halted = async (
        [database, table, event, when]: readonly [keyof Side, string, "INSERT" | "UPDATE", string],
        work: () => Promise<unknown>,
      ) => {
        const undo = [];
        for (const side of sides) undo.push(await refusing(side[database], table, event, when));
        await work();
        for (const allow of undo) await allow();
      };

      const note = (tag: string, ...receipt: string[]) => receipts.push(tag + "=" + receipt.join(" | "));

      await withProbe(config, passwords, async (probe) => {
        // The native pass and the incumbent's over the same rows, each in a new process.
        const both = async (tag: string, ...stores: string[]) => {
          const [ours, theirs] = [await probe(), await ts()];
          const made: string[] = [];
          for (const store of stores) made.push(await stands(store));
          note(tag, ours, theirs, ...made);
          await parity();
          // The native pass is kept as completed whatever it could not do, and names it.
          const failed = theirs.startsWith("failed");
          const [mine, its] = [await schedules(native.control), await schedules(inc.control)];
          expect(mine).toEqual(its.map((runner) => ({ ...runner, completed: failed || runner.completed })));
          if (failed) expect(its).toMatchObject([{ completed: false }]);
        };
        /** The next pass, in which only these stores are due beside those that never had a run. */
        const again = async (tag: string, ...stores: string[]) => {
          await due(...stores);
          await comeDue();
          await both(tag, ...stores);
        };

        // One worker runs the job at a time, at most once in its interval, whichever runtime it has.
        note("a-contended", await leased(native.control, "job:" + job, "another-worker", () => probe()));
        await both("a-first");
        await both("a-not-due");
        note("a-incumbent-waits", await ts(native));
        console.info("a: schedule");

        // A store's newest Live export against what Chase Sets wants of the listings it applied there.
        await connected("b");
        await wants("b", { b_same: { sku: "101" }, b_price: { sku: "102" }, b_more: { sku: "103" } });
        await imported("b", { b_same: { sku: "101" }, b_price: { sku: "102" }, b_more: { sku: "103" } });
        const [same, price, more] = [{ sku: "101" }, { sku: "102", price: 1_250 }, { sku: "103", quantity: 9 }];
        await uploaded("b", 3, [same, { sku: "102" }, { sku: "103" }]);
        await again("b-same", "b");
        await uploaded("b", 2, [same, price, more]);
        await again("b-edited", "b");
        await again("b-unanswered", "b");
        note("b-kept", await answered("b", "keep", "b_price"));
        await again("b-one-kept", "b");
        note("b-restored", await answered("b", "restore", "b_more"));
        await again("b-one-asked", "b");
        // The channel took what was sent, and the seller edits another listing.
        await uploaded("b", 1, [same, price, { sku: "103" }]);
        await again("b-settled", "b");
        await uploaded("b", 0.9, [{ sku: "101", price: 900 }, price, { sku: "103" }]);
        await again("b-edited-again", "b");
        // What was kept is an answer to those values only.
        await wants("b", { b_price: { sku: "102", price: 1_100 } });
        await again("b-wanted-anew", "b");
        await uploaded("b", 0.8, [same, { sku: "102", price: 1_100 }, { sku: "103" }]);
        await again("b-even", "b");
        await retired("b");
        console.info("b: differences and decisions");

        // Once every difference is kept, the seller handles them there, until Chase Sets wants something
        // else or the channel shows something else.
        const two = { c_one: { sku: "201" }, c_two: { sku: "202" } };
        await connected("c");
        await wants("c", two);
        await imported("c", two);
        await uploaded("c", 3, [
          { sku: "201", price: 1_300 },
          { sku: "202", quantity: 1 },
        ]);
        await again("c-edited", "c");
        note("c-answer", await answered("c", "keep"));
        await again("c-handled", "c");
        await again("c-still-handled", "c");
        await wants("c", { c_one: { sku: "201", price: 1_400 } });
        await again("c-wanted", "c");
        await uploaded("c", 2, [
          { sku: "201", price: 1_400 },
          { sku: "202", quantity: 1 },
        ]);
        await again("c-shown", "c");
        await uploaded("c", 1, [{ sku: "201", price: 1_400 }, { sku: "202" }]);
        await again("c-shown-too", "c");
        await uploaded("c", 0.5, [
          { sku: "201", price: 1_400 },
          { sku: "202", quantity: 1 },
        ]);
        await again("c-kept-before", "c");
        await retired("c");
        console.info("c: differences handled on the channel");

        // A request to send a listing again waits until nothing else of the listing is on its way.
        const four = {
          d_free: { sku: "301" },
          d_busy: { sku: "302" },
          d_leaving: { sku: "303" },
          d_sent: { sku: "304" },
        };
        const all4 = Object.values(four).map(({ sku }) => ({ sku, price: 700 }));
        await connected("d");
        await wants("d", four);
        await imported("d", four);
        await uploaded("d", 3, all4);
        await again("d-edited", "d");
        for (const listing of Object.keys(four)) await asks("d", listing);
        await carried("d_busy", 1, "pending");
        await carried("d_leaving", 1, "in-flight");
        await carried("d_sent", 1, "succeeded");
        await again("d-asked", "d");
        await inChannels(
          "UPDATE channel_outbound_operations SET status='failed',terminal_at=$1 WHERE operation_id IN ('cop_d_busy_1','cop_d_leaving_1')",
          [ago(1)],
        );
        await again("d-free", "d");
        await uploaded("d", 1, Object.values(four));
        await again("d-restored", "d");
        // The newest one carries a state the listing is no longer in, so the run ends without a result.
        await connected("d_stale");
        await wants("d_stale", { d_behind: { sku: "305" } });
        await imported("d_stale", { d_behind: { sku: "305" } });
        await uploaded("d_stale", 3, [{ sku: "305", price: 700 }]);
        await again("d-behind", "d_stale");
        await asks("d_stale", "d_behind");
        await carried("d_behind", 1, "succeeded");
        await wants("d_stale", { d_behind: { sku: "305", price: 800 } });
        await again("d-stale", "d_stale");
        await uploaded("d_stale", 1, [{ sku: "305", price: 800 }]);
        await again("d-caught-up", "d_stale");
        await retired("d", "d_stale");
        console.info("d: requests to send again");

        // What the seller's own browser changed for Chase Sets is no difference: not while the export is older
        // than its proof, and not once sales lowered what it sent.
        const browsers = ["e_told", "e_unsure", "e_tied", "e_filed", "e_fell"];
        await connected(browsers);
        for (const store of browsers) {
          const listed = { [store + "_1"]: { sku: "401", quantity: 5 } };
          await wants(store, listed);
          await imported(store, listed);
        }
        const [old, changed] = [
          { sku: "401", price: 800, quantity: 5 },
          { sku: "401", quantity: 5 },
        ];
        for (const store of browsers) await uploaded(store, 4, [store === "e_fell" ? changed : old]);
        await moved("e_told", 2, { e_told_1: changed });
        await moved("e_unsure", null, { e_unsure_1: changed });
        for (let n = 0, sequence = runs + 1; n < 2; n++) await moved("e_tied", 2, { e_tied_1: changed }, sequence);
        // A file the seller had taken since is the newest change again.
        await moved("e_filed", 3, { e_filed_1: changed });
        await imported("e_filed", { e_filed_1: old });
        await moved("e_fell", 2, { e_fell_1: { sku: "401", quantity: 3 } });
        await uploaded("e_fell", 1, [{ sku: "401", quantity: 3 }]);
        await again("e-changed", ...browsers);
        await wants("e_told", { e_told_1: { sku: "401", price: 1_200, quantity: 5 } });
        await again("e-wanted-since", "e_told");
        await wants("e_told", { e_told_1: { sku: "401", price: 1_200, quantity: 9 } });
        await uploaded("e_told", 1, [{ sku: "401", quantity: 4 }]);
        await again("e-sold-since", "e_told");
        await wants("e_told", { e_told_1: { sku: "401", price: 1_200, quantity: 5 } });
        await again("e-fewer-than-sent", "e_told");
        // The export is as old as the proof but for the time the seller's clock may run ahead.
        await uploaded("e_told", 0.9, [{ sku: "401", price: 1_100, quantity: 5 }]);
        await moved("e_told", 0.9 + 4 / 60, { e_told_1: { sku: "401", price: 1_200, quantity: 5 } });
        await again("e-clocks", "e_told");
        await retired(...browsers);
        console.info("e: changes by the seller's browser");

        // A quantity that fell between the two newest exports is asked after, unless a recorded sale or the
        // seller's own answer explains it.
        const falls = ["gap", "sold", "partly", "seen", "unread", "restated", "expired", "twice", "before", "kept"];
        const fell = falls.map((why) => "f_" + why);
        await connected(fell);
        for (const [at, store] of fell.entries()) {
          const sku = String(501 + at);
          const listed = { [store + "_1"]: { sku, quantity: store === "f_kept" ? 5 : 3 } };
          await wants(store, listed);
          await imported(store, listed);
          const other = store === "f_twice" ? [{ sku, condition: "Lightly Played" }] : [];
          await uploaded(store, 6, [{ sku, quantity: 5 }, ...other]);
          await uploaded(store, 3, [{ sku, quantity: 3 }, ...other]);
        }
        const sale = (at: number, quantity = 2) => ({ sku: String(501 + at), quantity });
        await ordered("f_sold", 4, sale(1));
        await ordered("f_partly", 4, sale(2, 1));
        await ordered("f_seen", 4, sale(3), { recorded: false });
        await ordered("f_unread", 4, sale(4), { unread: true });
        await ordered("f_restated", 4, sale(5), { restated: true });
        await ordered("f_expired", 4, sale(6), { recorded: false, state: "expired" });
        await ordered("f_twice", 4, sale(7));
        await ordered("f_before", 6.5, sale(8));
        await again("f-fell", ...fell);
        note("f-answer", await answered("f_kept", "keep"));
        await ordered("f_seen", 4, { sku: "504", quantity: 2 });
        await again("f-explained", "f_kept", "f_seen", "f_gap");
        for (const store of ["f_gap", "f_partly", "f_expired"])
          await uploaded(store, 1, [{ sku: String(501 + fell.indexOf(store)), quantity: 3 }]);
        await again("f-steady", "f_gap", "f_partly", "f_expired");
        await retired(...fell);
        console.info("f: missing quantity");

        // Every listing Chase Sets applied is its own, linked or not; everything else there is the seller's.
        const linking = [
          "left",
          "own",
          "two",
          "none",
          "other",
          "unpriced",
          "never",
          "foreign",
          "delist",
          "euro",
          "gone",
        ];
        const linked = linking.map((why) => "g_" + why);
        await connected(linked);
        const card = { sku: "601" };
        const g = (why: string, given: Wanted = card) => wants("g_" + why, { [`g_${why}_1`]: given });
        for (const store of linked)
          if (!["g_own", "g_never"].includes(store)) await imported(store, { [store + "_1"]: card });
        await g("two");
        await imported("g_two", { g_two_1: card, g_two_2: card });
        await wants("g_two", { g_two_2: card });
        await g("none", { sku: null });
        await g("other", { sku: "602" });
        await g("unpriced");
        await g("never");
        await g("foreign", { sku: "601", owner: "acc_else" });
        await g("delist", { sku: "601", intent: "delist" });
        await g("euro", { sku: "601", currency: "EUR" });
        await g("gone");
        for (const store of linked)
          await uploaded(
            store,
            3,
            store === "g_gone" ? [] : [{ ...card, ...(store === "g_unpriced" ? { price: null } : {}) }],
          );
        await again("g-linked", ...linked);
        // The channel took the withdrawal, one listing left the channel and another was linked again.
        await uploaded("g_delist", 1, [{ sku: "601", quantity: 0 }]);
        await imported("g_own", { g_own_1: card });
        await uploaded("g_own", 1, [{ sku: "601", quantity: 0 }]);
        await g("left");
        await again("g-settled", "g_delist", "g_own", "g_left");
        await wants("g_delist", { g_delist_1: { sku: "601", intent: "delist", shown: "delisted" } });
        await uploaded("g_delist", 0.5, [card]);
        await again("g-withdrawn", "g_delist");
        await wants("g_two", { g_two_2: { sku: "603" } });
        await imported("g_two", { g_two_2: { sku: "603" } });
        await uploaded("g_two", 1, [card, { sku: "603" }]);
        await g("foreign");
        await again("g-apart", "g_two", "g_foreign");
        await retired(...linked);
        console.info("g: links");

        // A run compares only with an export whose time and rows it can trust.
        const trusting = ["none", "stale", "unsaid", "future", "back", "short", "wrong", "staged"];
        const exports = trusting.map((why) => "h_" + why);
        await connected(exports);
        for (const store of exports) {
          await wants(store, { [store + "_1"]: { sku: "701" } });
          await imported(
            store,
            { [store + "_1"]: { sku: "701" } },
            store === "h_wrong" ? { digested: digest("else") } : {},
          );
        }
        const shown = [{ sku: "701", price: 900 }];
        await uploaded("h_stale", 25, shown);
        await uploaded("h_unsaid", 3, shown, { source: "ingest" });
        await uploaded("h_future", -24, shown);
        for (const at of [3, 4]) await uploaded("h_back", at, shown);
        await uploaded("h_short", 3, shown, { of: 5 });
        await uploaded("h_wrong", 3, shown);
        await uploaded("h_staged", 3, shown, { surface: "staged" });
        await again("h-untrusted", ...exports);
        await again("h-still-untrusted", ...exports);
        for (const store of exports)
          for (const at of [1, 0.5]) await uploaded(store, at, [{ sku: "701" }], { source: "operator-declared" });
        await imported("h_wrong", { h_wrong_1: { sku: "701" } });
        await again("h-trusted", ...exports);
        await retired(...exports);
        console.info("h: exports");

        // While nothing may be sent to a channel, a run still compares what the seller uploaded, and is held.
        /** A store with one listing Chase Sets put on its channel, which now shows it so. */
        const listed = async (store: string, sku: string, shown?: Omit<Shown, "sku">, given: Connected = {}) => {
          await connected(store, given);
          await wants(store, { [store + "_1"]: { sku } });
          await imported(store, { [store + "_1"]: { sku } });
          if (shown) await uploaded(store, 3, [{ sku, ...shown }]);
        };
        const holds = ["i_paused", "i_held", "i_failing"];
        await listed("i_paused", "801", { price: 900 }, { status: "paused" });
        await listed("i_held", "802", { price: 900 });
        await listed("i_failing", "803");
        const switched = (heldProviderKeys: readonly string[], heldConnectionIds: readonly string[]) =>
          ruled(channelOutboundKillSwitchPolicy.policyKey, { heldProviderKeys, heldConnectionIds });
        let lifted = await switched([], ["i_held"]);
        await again("i-held", ...holds);
        await asks("i_held", "i_held_1");
        await again("i-asked", ...holds);
        await lifted();
        lifted = await switched(["tcgplayer"], []);
        await again("i-provider", ...holds);
        await lifted();
        // One nobody can read holds every channel.
        lifted = await switched(["tcgplayer", "ebay"], []);
        await again("i-unreadable", ...holds);
        await lifted();
        // A channel whose health failed is held until a run finds an export it can use.
        await again("i-failing", ...holds);
        await uploaded("i_failing", 1, [{ sku: "803" }]);
        await again("i-recovering", "i_failing");
        await again("i-recovered", "i_failing");
        await retired(...holds);
        console.info("i: holds");

        // The operators' policy sets how often a run comes and how much it takes on. A run says which revision it
        // went by.
        const paced = ["j_two", "j_sold", "j_old"];
        await listed("j_two", "811", {});
        await wants("j_two", { j_two_2: { sku: "812" } });
        await imported("j_two", { j_two_2: { sku: "812" } });
        await uploaded("j_two", 1, [{ sku: "811" }, { sku: "812" }]);
        await listed("j_sold", "813", { quantity: 4 });
        await uploaded("j_sold", 1, [{ sku: "813" }]);
        for (const at of [2.5, 2]) await ordered("j_sold", at, { sku: "813", quantity: 1 });
        await listed("j_old", "814", {});
        const reconciling = (value: Record<string, unknown>, given?: Document) =>
          ruled(channelReconciliationPolicy.policyKey, value, given);
        const { snapshotMaxAgeMs, ...older } = CHANNEL_RECONCILIATION_POLICY_FALLBACK;
        const policy = { ...older, snapshotMaxAgeMs };
        const strict = {
          ...policy,
          cadenceMs: 60_000,
          maxListingsPerRun: 1,
          maxSaleLinesPerRun: 1,
          snapshotMaxAgeMs: 7_200_000,
        };
        for (const [tag, value, given] of [
          ["strict", strict, { events: 3 }],
          // Older documents say nothing of how old an export may be.
          ["older", { ...older, cadenceMs: 1_800_000 }, {}],
          // No run begins by one nobody can read.
          ["unreadable", { ...policy, cadenceMs: "900000" }, {}],
          ["unknown", { ...policy, retries: 3 }, {}],
          ["draft", strict, { status: "draft" }],
          ["later", strict, { from: -1 }],
          ["over", strict, { until: 1 }],
        ] as const) {
          const withdrawn = await reconciling(value, given);
          await again("j-" + tag, ...paced);
          await withdrawn();
        }
        await retired(...paced);
        console.info("j: policies");

        // TCGplayer's is the only channel a run can compare, in each of its environments. A run of another says
        // nothing of its health.
        await listed("k_live", "821", { price: 900 }, { environment: "production" });
        for (const [store, given] of [
          ["k_other", {}],
          ["k_paused", { status: "paused" }],
          ["k_foreign", {}],
          ["k_setup", { status: "pending-setup" }],
          ["k_ended", { status: "disconnected" }],
        ] as const) {
          await connected(store, { provider: "inline-provider", ...given });
          await wants(store, {
            [store + "_1"]: { sku: "822", ...(store === "k_foreign" ? { owner: "acc_else" } : {}) },
          });
        }
        await connected("k_ebay", { provider: "ebay" });
        const every = ["k_live", "k_other", "k_paused", "k_foreign", "k_setup", "k_ended", "k_ebay"];
        await again("k-first", ...every);
        await again("k-second", ...every);
        await retired(...every);
        console.info("k: other channels");

        // A run has its connection to itself until it ends or its half hour is over. One whose history nobody can
        // follow gets no other.
        const historyOf = (store: string) => "channels.channel-reconciliation-" + store;
        /** A first run of a store, begun long ago, that holds it until a time. */
        const begun = async (store: string, until: string) => {
          const [at, account, runFingerprint] = [ago(80), accountOf(store), digest([store, 1, 0].join("\0"))];
          const run = { connectionId: store, generation: 1, runFingerprint, cadencePolicyRevision: 0 };
          for (const [kind, times] of [
            ["due", { dueAt: at }],
            ["started", { startedAt: at, leaseExpiresAt: until }],
          ] as const)
            await say([
              {
                stream: historyOf(store),
                type: "channels.channel-reconciliation." + kind,
                payload: { ...run, ...times },
                account,
              },
            ]);
          await inChannels(
            `INSERT INTO channel_reconciliation_state (connection_id,account_id,provider_key,environment,state,generation,revision,
                run_fingerprint,lease_expires_at,cadence_policy_revision,next_due_at,last_clean_run_at,counts,updated_at)
              VALUES ($1,$2,'tcgplayer','sandbox','running',1,2,$3,$4,0,$5,NULL,'{}',$5)`,
            [store, account, runFingerprint, until, at],
          );
        };
        const following = ["l_unkept", "l_older", "l_gap", "l_unlike", "l_longer"];
        const running = ["l_held", "l_over"];
        for (const [at, store] of [...following, ...running].entries())
          await listed(store, String(831 + at), { price: 900 });
        await begun("l_held", ago(-1));
        await begun("l_over", ago(1));
        await again("l-begun", ...following, ...running);
        const kept = (sql: string, store: string) => inChannels(`${sql} WHERE stream_id=$1`, [historyOf(store)]);
        // What the last run kept is only a shorter way to the same.
        await kept("DELETE FROM event_store_aggregate_snapshots", "l_unkept");
        await kept("UPDATE event_store_aggregate_snapshots SET schema_version=schema_version+1", "l_older");
        await kept("DELETE FROM event_store_aggregate_snapshots", "l_gap");
        await inChannels("DELETE FROM event_store_events WHERE stream_id=$1 AND stream_version=2", [
          historyOf("l_gap"),
        ]);
        await inChannels(
          "UPDATE channel_reconciliation_state SET generation=generation+1 WHERE connection_id='l_unlike'",
        );
        await say([
          {
            stream: historyOf("l_longer"),
            type: "channels.channel-reconciliation.paused",
            payload: { connectionId: "l_longer" },
            account: accountOf("l_longer"),
          },
        ]);
        await again("l-followed", ...following, ...running);
        await retired(...following, ...running);
        console.info("l: runs that began before");

        // A write the database refuses ends the run without a result. The next one does the work.
        const refusals = ["m_page", "m_sends", "m_kept", "m_ends"];
        for (const [at, store] of refusals.entries()) await listed(store, String(841 + at), { price: 900 });
        await listed("m_fine", "849", { price: 900 });
        const refusedFor = (store: string, table: string, event: "INSERT" | "UPDATE", when: string, tag: string) =>
          halted(["channels", table, event, when], () => again(tag, store, "m_fine"));
        await refusedFor("m_page", "channel_reconciliation_items", "INSERT", "NEW.connection_id='m_page'", "m-page");
        await again("m-page-next", "m_page");
        await asks("m_sends", "m_sends_1");
        await refusedFor("m_sends", "channel_outbound_operations", "INSERT", "NEW.connection_id='m_sends'", "m-sends");
        await again("m-sends-next", "m_sends");
        await refusedFor(
          "m_kept",
          "event_store_aggregate_snapshots",
          "UPDATE",
          `NEW.stream_id='${historyOf("m_kept")}'`,
          "m-kept",
        );
        await again("m-kept-next", "m_kept");
        // A run whose result is refused ends without one at once.
        await refusedFor(
          "m_ends",
          "channel_reconciliation_metrics",
          "INSERT",
          "NEW.connection_id='m_ends' AND NEW.run_state='completed'",
          "m-ends",
        );
        /** As if the half hour of a side's run was over. */
        const lapsed = async (store: string, ...of: Side[]) => {
          for (const { channels } of of)
            await channels.query(
              `WITH begun AS (UPDATE event_store_events SET payload=payload||jsonb_build_object('leaseExpiresAt',to_char(
                    ((payload->>'startedAt')::timestamptz+interval '1 millisecond') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                  WHERE stream_id=$2 AND stream_version=(SELECT max(stream_version) FROM event_store_events WHERE stream_id=$2)
                    AND event_type='channels.channel-reconciliation.started' RETURNING payload)
                UPDATE channel_reconciliation_state SET lease_expires_at=(payload->>'leaseExpiresAt')::timestamptz FROM begun
                  WHERE connection_id=$1`,
              [store, historyOf(store)],
            );
        };
        await again("m-ends-next", "m_ends");
        await retired(...refusals, "m_fine");
        console.info("m: refused writes");

        // What the seller answers while a run compares the listing stands, and that run ends without a result. The
        // incumbent waits for the answer before it counts the listing, and the native run after.
        aside.push("n_answered");
        const nothing = async () => undefined;
        await listed("n_answered", "851", {});
        await again("n-even", "n_answered");
        await asks("n_answered", "n_answered_1");
        const anew = asking("n_answered", "n_answered_1", 2);
        const answering = async (rival: PgQueryable) => {
          for (const [sql, values] of anew) await rival.query(sql, values);
        };
        await due("n_answered");
        await comeDue();
        note(
          "n-answered",
          await against(native.channels, answering, () => probe(), nothing),
          await against(inc.channels, answering, () => ts(), nothing),
          await stands("n_answered"),
          await stands("n_answered", inc),
        );
        await again("n-answered-next", "n_answered");
        note("n-answered-incumbent", await stands("n_answered", inc));

        // Another run takes the connection while this one reads its exports. This one writes nothing more.
        await listed("n_overtaken", "852", { price: 900 });
        const exporting = (rival: PgQueryable) =>
          rival.query("LOCK TABLE channel_inventory_snapshots IN ACCESS EXCLUSIVE MODE");
        const overtaking = (side: Side) => () =>
          side.channels.query(
            "UPDATE channel_reconciliation_state SET revision=revision+1 WHERE connection_id='n_overtaken'",
          );
        await comeDue();
        note(
          "n-overtaken",
          await against(native.channels, exporting, () => probe(), overtaking(native)),
          await against(inc.channels, exporting, () => ts(), overtaking(inc)),
          await stands("n_overtaken"),
        );
        await parity();
        await again("n-overtaken-held", "n_overtaken");
        await lapsed("n_overtaken", ...sides);
        await again("n-overtaken-over", "n_overtaken");
        await retired("n_answered", "n_overtaken");

        // Another worker takes the whole job while a run writes. The run ends without a result, and no other begins.
        const worked = ["n_stolen", "n_waits"];
        aside.push(...worked, "n_cut");
        for (const [at, store] of [...worked, "n_cut"].entries()) {
          await listed(store, String(853 + at), {});
          await asks(store, store + "_1");
        }
        await retired("n_cut");
        const holding = (store: string) => (rival: PgQueryable) =>
          rival.query("SELECT FROM channel_drift_decisions WHERE connection_id=$1 FOR UPDATE", [store]);
        const lease = "job:" + job;
        const stealing = async () => {
          await native.control.query(
            "UPDATE platform_control_leases SET owner_id='thief',fencing_token=fencing_token+1,expires_at=now()+interval '1 hour' WHERE lease_name=$1",
            [lease],
          );
          // The holder renews every second.
          await new Promise((resolve) => setTimeout(resolve, 2_500));
        };
        await comeDue();
        note(
          "n-stolen",
          await against(native.channels, holding("n_stolen"), () => probe(), stealing),
          await stands("n_stolen"),
          await stands("n_waits"),
        );
        await native.control.query("DELETE FROM platform_control_leases WHERE lease_name=$1", [lease]);
        await again("n-returned", ...worked);
        await retired(...worked);

        // The session is lost while a run writes. Nobody ended that run, so the connection waits until its half hour is
        // over.
        await inChannels("UPDATE channel_connections SET status='active' WHERE connection_id='n_cut'");
        await comeDue();
        const cutting = () => pools.admin.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE NOT granted");
        note("n-cut", await against(native.channels, holding("n_cut"), () => probe(), cutting), await stands("n_cut"));
        await comeDue();
        note("n-cut-held", await probe(), await stands("n_cut"));
        await lapsed("n_cut", native);
        await again("n-cut-over", "n_cut");
        await retired("n_cut");
        await parity();
        console.info("n: races, leases and sessions");

        // A host given its wake context names each commit.
        await listed("o_sent", "861", { price: 900 });
        await listed("o_none", "862");
        await comeDue();
        await both("o-first", "o_sent", "o_none");
        await asks("o_sent", "o_sent_1");
        await due("o_sent", "o_none");
        await comeDue();
        await drainWakes();
        note("o-woke", await probe({ wakes: true }), await stands("o_sent"));
        /** What a wake says, without where in its store the events are. */
        const wakesOf = (wakes: Record<string, unknown>[]) =>
          wakes.map(({ payload }) => {
            const { sourceContextName, streamCategory, eventCount, eventTypes } = payload as Record<string, unknown>;
            const types = (eventTypes as string[]).map((type) => type.split(".").at(-1)).join("+");
            return [sourceContextName, streamCategory, eventCount, types].join(" ");
          });
        note("o-wakes", ...wakesOf(await drainWakes()));
        note("o-incumbent", await ts());
        await parity();
        await retired("o_sent", "o_none");
        console.info("o: commit wakes");

        // Both runtimes at once. Each has a schedule of its own here, so only the runs keep them apart.
        const together = ["p_one", "p_two", "p_three", "p_four", "p_five"];
        for (const [at, store] of together.entries()) {
          await listed(store, String(871 + at), { price: 900 });
          await asks(store, store + "_1");
        }
        aside.push(...together);
        /** Every run of these stores began and ended once, one after the other. */
        const whole = async () => {
          for (const store of together)
            expect(
              await all(
                native.channels,
                `SELECT state,(SELECT count(*)=3*generation AND count(DISTINCT payload->>'generation')=generation FROM event_store_events
                    WHERE stream_id=$2) AS once FROM channel_reconciliation_state WHERE connection_id=$1`,
                [store, historyOf(store)],
              ),
              store,
            ).toEqual([{ state: "completed", once: true }]);
        };
        const incumbentHere = () => ts({ ...native, control: inc.control });
        await comeDue();
        const held = (rival: PgQueryable) => rival.query("LOCK TABLE channel_drift_decisions IN ACCESS EXCLUSIVE MODE");
        /** Until each of them has taken a store and waits to compare it. */
        const bothWait = async () => {
          const until = Date.now() + 30_000;
          while ((await all(pools.admin, "SELECT FROM pg_locks WHERE NOT granted")).length < 2) {
            if (Date.now() > until) throw new Error("the two passes never overlapped");
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        const racing = async () => (await Promise.all([probe(), incumbentHere()])).join(" | ");
        // A store that both reach for at once is one of them's, and the native pass names what it did not get.
        expect(await against(native.channels, held, racing, bothWait)).toMatch(
          /^ran 5 \d \d( connection\.p_[a-z]+:record-refused)* \| processed \d$/u,
        );
        await whole();
        // Each goes on from what the other left. How many runs that took is chance.
        for (const [tag, next] of [
          ["p-native", () => probe()],
          ["p-incumbent", incumbentHere],
        ] as const) {
          await due(...together);
          await comeDue();
          const said = [await next()];
          for (const store of together) said.push((await stands(store)).replace(/ \d+(?=:| open:)/gu, ""));
          note(tag, ...said);
        }
        await whole();
        await retired(...together);
        await parity();
        console.info("p: both runtimes at once");

        // A pass takes a hundred connections. The next one takes the rest.
        const hundred = Array.from({ length: 101 }, (_, at) => "q_" + String(at + 1).padStart(3, "0"));
        await connected(hundred);
        await again("q-most", "q_001", "q_100", "q_101");
        await again("q-last", "q_101");
        await retired(...hundred);
        console.info("q: many connections");

        /** A store with so many listings that Chase Sets put on its channel. */
        const stocked = async (store: string, count: number, quantity = 2) => {
          const listings = Object.fromEntries(
            Array.from({ length: count }, (_, at) => [
              `${store}_${String(at + 1).padStart(4, "0")}`,
              { sku: String(10_001 + at), quantity },
            ]),
          );
          await connected(store);
          await wants(store, listings);
          await imported(store, listings);
          return Object.values(listings);
        };
        // A run reads its listings a thousand at a time.
        const stock = await stocked("r", 1_001);
        await uploaded("r", 3, [...stock.slice(0, 1_000), { sku: "11001", price: 900 }]);
        await again("r-pages", "r");
        // One that cannot be read ends the run without a result, and what differed stays as it was.
        await wants("r", { r_1001: { sku: "11001", owner: "acc_else" } });
        await again("r-unread", "r");
        await wants("r", { r_1001: { sku: "11001" } });
        await uploaded("r", 1, stock);
        await again("r-read", "r");
        await retired("r");
        console.info("r: many listings");

        // A run with more differences than one event holds records what it changed of them.
        const most = await stocked("u", 400);
        const dear = most.map((listing) => ({ ...listing, price: 900 }));
        /** The differences a run left on each side, and the events it left them in. */
        const recorded = async (tag: string) => {
          await due("u");
          await comeDue();
          const made = [await probe(), await ts()];
          for (const { channels } of sides) {
            const [run] = await all(
              channels,
              `SELECT state||' '||run.generation||': '||jsonb_array_length(drift_generation->'members')||' of '||(drift_generation->>'generation')
                  ||' '||COALESCE(drift_generation->>'resolution','open') AS left,
                (SELECT string_agg(substring(event_type FROM '[^.]*$')||CASE WHEN event_type LIKE '%.drift-changed'
                      THEN ' '||jsonb_array_length(payload->'members')||'/'||jsonb_array_length(payload->'removed') ELSE '' END
                    ||CASE WHEN payload ? 'driftSummary' THEN ' summary' WHEN payload ? 'driftGeneration' THEN ' whole' ELSE '' END,
                    ', ' ORDER BY stream_version) FROM event_store_events
                  WHERE stream_id=$2 AND (payload->>'generation')::bigint=run.generation) AS said
                FROM channel_reconciliation_state AS run WHERE connection_id=$1`,
              ["u", historyOf("u")],
            );
            made.push(`${String(run?.left)}; ${String(run?.said)}`);
          }
          expect(made[2]).toBe(made[3]);
          note(tag, ...made.slice(0, 3));
          await parity();
        };
        await uploaded("u", 3, dear);
        await recorded("u-all");
        await recorded("u-same");
        note("u-keeps", await answered("u", "keep", "u_0007"));
        await recorded("u-kept");
        // What the last run kept is only a shorter way to the same.
        await inChannels("DELETE FROM event_store_aggregate_snapshots WHERE stream_id=$1", [historyOf("u")]);
        await recorded("u-replayed");
        await halted(
          [
            "channels",
            "channel_reconciliation_metrics",
            "INSERT",
            "NEW.connection_id='u' AND NEW.run_state='completed'",
          ],
          () => recorded("u-refused"),
        );
        await uploaded("u", 1, [...most.slice(0, 2), ...dear.slice(2)]);
        await recorded("u-fewer");
        await uploaded("u", 0.9, most);
        await recorded("u-even");
        await uploaded("u", 0.8, dear);
        await recorded("u-anew");
        await inChannels("DELETE FROM event_store_aggregate_snapshots WHERE stream_id=$1", [historyOf("u")]);
        await recorded("u-replayed-anew");
        await retired("u");
        console.info("u: many differences");

        // What a run leaves for its connection's health waits there until it is told.
        const nobody = {
          schemaVersion: "ChannelHealthObservation/v1",
          sourceKind: "channel-reconciliation",
          sourceWorkId: digest("s_nobody"),
          sourceAttempt: 1,
          resultOrdinal: 1,
          policyRevision: digest("policy"),
          evaluationGeneration: 1,
          connectionId: "s_nobody",
          reasonCode: "drift",
          fingerprint: digest("fingerprint"),
          outcome: "failure",
          occurredAt: ago(1),
        };
        await inChannels(
          `INSERT INTO channel_reconciliation_health_observations (source_work_id,source_attempt,result_ordinal,payload,occurred_at)
            VALUES ($1,1,1,$2::text::jsonb,$3)`,
          [nobody.sourceWorkId, JSON.stringify(nobody), nobody.occurredAt],
        );
        /** The connections whose health has yet to be told something. */
        const waiting = async () => {
          const left = await all(
            native.channels,
            `SELECT payload->>'connectionId' AS id FROM channel_reconciliation_health_observations WHERE consumed_at IS NULL ORDER BY 1`,
          );
          return "waiting: " + left.map(({ id }) => String(id)).join(", ");
        };
        await listed("s_known", "881", {});
        await again("s-known", "s_known");
        note("s-nobody", await waiting());
        // Nothing is told while its policy cannot be read.
        const readable = await ruled(channelHealthPolicy.policyKey, { windowSeconds: 0 });
        await listed("s_new", "882", {});
        await again("s-unjudged", "s_known", "s_new");
        note("s-unjudged-waits", await waiting());
        await readable();
        await again("s-judged", "s_known", "s_new");
        note("s-judged-waits", await waiting());
        await halted(["channels", "channel_health_observations", "INSERT", "NEW.connection_id='s_known'"], () =>
          again("s-refused", "s_known", "s_new"),
        );
        note("s-refused-waits", await waiting());
        // More than a delivery reads at once wait before them.
        await inChannels(
          `INSERT INTO channel_reconciliation_health_observations (source_work_id,source_attempt,result_ordinal,payload,occurred_at)
            SELECT 's_crowd_'||nth,1,1,$1::text::jsonb||jsonb_build_object('connectionId','s_crowd_'||nth),$2
              FROM generate_series(1,120) AS nth`,
          [JSON.stringify(nobody), ago(2)],
        );
        await again("s-told", "s_known");
        await inChannels(
          "DELETE FROM channel_reconciliation_health_observations WHERE source_work_id LIKE 's_crowd_%'",
        );
        // One that does not fit what its run said before is named, and not told again.
        await inChannels(
          `INSERT INTO channel_reconciliation_health_observations (source_work_id,source_attempt,result_ordinal,payload,occurred_at)
            SELECT source_work_id,source_attempt,2,payload||'{"resultOrdinal":2}',occurred_at
              FROM channel_reconciliation_health_observations WHERE payload->>'connectionId'='s_known'
              ORDER BY occurred_at DESC LIMIT 1`,
        );
        await due("s_known");
        await comeDue();
        note("s-unlike", await probe(), await ts(), await stands("s_known"));
        note("s-unlike-waits", await waiting());
        await again("s-unlike-over", "s_known");
        await parity();
        await retired("s_known", "s_new");
        console.info("s: health");

        // A listing an export showed just as Chase Sets wants it was never sent. It is its own from then on, so a
        // later edit there is asked about, and a drop is looked into.
        const three = { v_one: { sku: "901" }, v_two: { sku: "902" }, v_three: { sku: "903" } };
        const shownOf = (one: Partial<Shown> = {}) => [{ ...three.v_one, ...one }, three.v_two, three.v_three];
        await connected("v");
        await wants("v", three);
        await uploaded("v", 6, shownOf());
        await again("v-unsent", "v");
        await placed("v", 6, three);
        await again("v-in-place", "v");
        await uploaded("v", 5, shownOf({ price: 1_200 }));
        await again("v-edited", "v");
        note("v-restored", await answered("v", "restore"));
        await again("v-asked", "v");
        // A change of our own, which nobody confirmed until a later export showed it.
        await wants("v", { v_one: { sku: "901", price: 1_300 } });
        await moved("v", null, { v_one: { sku: "901", price: 1_300 } });
        await wrote("v", 4);
        await again("v-sent", "v");
        await uploaded("v", 3, shownOf({ price: 1_300 }));
        await again("v-shown", "v");
        await placed("v", 3, { v_one: { sku: "901", price: 1_300 } }, { sequence: 2 });
        await again("v-found", "v");
        // One that was proven counts from then on, and not what was in place before it.
        await wants("v", { v_one: { sku: "901", price: 1_400 } });
        await moved("v", 2, { v_one: { sku: "901", price: 1_400 } });
        await again("v-proven", "v");
        await uploaded("v", 1, shownOf({ price: 1_400 }));
        await again("v-proven-shown", "v");
        await uploaded("v", 0.5, shownOf({ price: 1_300 }));
        await again("v-edited-back", "v");
        await retired("v");

        // An export shows what was written before it only past the time its clock may run ahead.
        const times = { v_close: 4, v_clear: 6 };
        await connected(Object.keys(times));
        for (const [store, minutes] of Object.entries(times)) {
          const listed = { [store + "_1"]: { sku: "904" } };
          await wants(store, listed);
          await moved(store, null, { [store + "_1"]: { sku: "904", price: 900 } });
          await wrote(store, 3);
          await placed(store, 3 - minutes / 60, listed);
          await uploaded(store, 1, [{ sku: "904" }]);
        }
        await again("v-clocks", ...Object.keys(times));
        await retired(...Object.keys(times));

        // A quantity that fell since is asked after, whatever a run had left there before.
        const before = ["v_fell", "v_fell_proven", "v_fell_unsure", "v_fell_staged"];
        await connected(before);
        for (const store of before) {
          const full = { sku: "905", quantity: 5 };
          await wants(store, { [store + "_1"]: { sku: "905", quantity: 3 } });
          if (store !== "v_fell") {
            await moved(store, store === "v_fell_proven" ? 7 : null, { [store + "_1"]: { ...full, price: 1_200 } });
            if (store !== "v_fell_proven")
              await wrote(store, 7, store === "v_fell_staged" ? { state: "application-unknown" } : {});
          }
          if (store === "v_fell_staged") {
            await moved(store, null, { [store + "_1"]: full });
            await wrote(store, 5, { state: "staged-applied", live: false });
          }
          await placed(store, 6, { [store + "_1"]: full });
          await uploaded(store, 6, [full]);
          await uploaded(store, 3, [{ sku: "905", quantity: 3 }]);
        }
        await again("v-fell", ...before);
        await retired(...before);

        // Which listing there it is: the one of its newest change, of a run or of what was in place.
        const linkedAnew = ["v_twice", "v_moved", "v_filed"];
        await connected(linkedAnew);
        const [wrong, right] = [{ sku: "906" }, { sku: "907" }];
        for (const store of linkedAnew) await wants(store, { [store + "_1"]: right });
        await placed("v_twice", 4, { v_twice_1: wrong }, { name: "z" });
        await placed("v_twice", 4, { v_twice_1: right }, { name: "a", sequence: 2 });
        await moved("v_moved", 5, { v_moved_1: wrong });
        await placed("v_moved", 4, { v_moved_1: right });
        await imported("v_filed", { v_filed_1: wrong });
        await placed("v_filed", 4, { v_filed_1: right });
        for (const store of linkedAnew) await uploaded(store, 3, [right]);
        await again("v-linked", ...linkedAnew);
        await retired(...linkedAnew);

        // One that is sold out here and there, and then is in stock again only there.
        await connected("v_empty");
        await wants("v_empty", { v_empty_1: { sku: "908", intent: "delist", shown: "delisted" } });
        await placed("v_empty", 4, { v_empty_1: { sku: "908", quantity: 0 } });
        await uploaded("v_empty", 4, [{ sku: "908", quantity: 0 }]);
        await again("v-sold-out", "v_empty");
        await uploaded("v_empty", 2, [{ sku: "908" }]);
        await again("v-in-stock-there", "v_empty");
        await retired("v_empty");
        console.info("v: listings in place");

        // Only the native pass has a time limit. It begins no other run after 20 seconds, and a run goes on to no other
        // page after 35, so that what it began can still end.
        aside.push("t_large");
        const large = await stocked("t_large", 1_001, 3);
        await uploaded("t_large", 3, [
          ...large.slice(0, 4).map(({ sku }) => ({ sku, quantity: 5 })),
          ...large.slice(4),
        ]);
        await uploaded("t_large", 1, large);
        await listed("t_next", "891", {});
        const slowly = [
          ...["state", "findings", "items"].map((table) => `channel_reconciliation_${table}`),
          `event_store_events FOR EACH ROW WHEN (NEW.event_type='channels.channel-reconciliation.started')`,
        ].map((on) => `CREATE TRIGGER slowly BEFORE INSERT ON ${on} EXECUTE FUNCTION slowly()`);
        await native.channels
          .query(`CREATE FUNCTION slowly() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(9.2); RETURN NEW; END $$;
            ${slowly.join(";")}`);
        await comeDue();
        note("t-slowly", await probe(), await stands("t_large"), await stands("t_next"));
        await native.channels.query("DROP FUNCTION slowly() CASCADE");
        await again("t-over", "t_large", "t_next");
        note("t-incumbent", await stands("t_large", inc));
        await retired("t_large", "t_next");
        await parity();

        // What the database does not give in time says nothing of the exports, so a run ends without telling the
        // connection's health anything.
        aside.push("t_unread");
        await listed("t_unread", "892", {});
        await comeDue();
        note(
          "t-unread",
          await against(
            native.channels,
            (rival) => rival.query("LOCK TABLE channel_sync_run_rows IN ACCESS EXCLUSIVE MODE"),
            () => probe(),
            () => new Promise((resolve) => setTimeout(resolve, 11_000)),
          ),
          await stands("t_unread"),
        );
        await again("t-read", "t_unread");
        await retired("t_unread");
        await parity();
        console.info("t: time limits");
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      console.info("receipts", JSON.stringify(receipts, null, 1));
      listener.release();
      await closeMultiContextTestPools(pools);
    }
  },
  900_000,
);

// What the native pass found due, ran and ended, and what failed in it; what the incumbent counted or threw; what the native side made of each store.
const RECEIPTS: readonly string[] = [
  "a-contended=contended",
  "a-first=ran 0 0 0 | processed 0",
  "a-not-due=not due | processed 0",
  "a-incumbent-waits=processed 0",
  "b-same=ran 1 1 1 | processed 1 | b completed 1: inSync 3, listingsReconciled 3; success drift",
  "b-edited=ran 1 1 1 | processed 1 | b completed 2: inSync 1, foreignEdit 2, listingsReconciled 3; 1 open: listing:b_more foreign-edit open, listing:b_price foreign-edit open; success drift",
  "b-unanswered=ran 1 1 1 | processed 1 | b completed 3: inSync 1, foreignEdit 2, listingsReconciled 3; 1 open: listing:b_more foreign-edit open, listing:b_price foreign-edit open; success drift",
  "b-kept=1 settled 0 moved on",
  "b-one-kept=ran 1 1 1 | processed 1 | b completed 4: inSync 2, foreignEdit 1, listingsReconciled 3; 1 open: listing:b_more foreign-edit open, listing:b_price foreign-edit accepted; success drift",
  "b-restored=1 settled 0 moved on",
  "b-one-asked=ran 1 1 1 | processed 1 | b completed 5: inSync 2, foreignEdit 1, listingsReconciled 3; 1 open: listing:b_more foreign-edit open asked, listing:b_price foreign-edit accepted; repush pending; success drift",
  "b-settled=ran 1 1 1 | processed 1 | b completed 6: inSync 3, missedSaleGaps 1, listingsReconciled 3; 2 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; repush pending; success drift",
  "b-edited-again=ran 1 1 1 | processed 1 | b completed 7: inSync 2, foreignEdit 1, listingsReconciled 3; 3 open: listing:b_same foreign-edit open; repush pending; success drift",
  "b-wanted-anew=ran 1 1 1 | processed 1 | b completed 8: inSync 1, foreignEdit 2, listingsReconciled 3; 4 open: listing:b_price foreign-edit open, listing:b_same foreign-edit open; repush pending; success drift",
  "b-even=ran 1 1 1 | processed 1 | b completed 9: inSync 3, listingsReconciled 3; 4 recovered-automatically: listing:b_price foreign-edit recovered, listing:b_same foreign-edit recovered; repush pending; success drift",
  "c-edited=ran 1 1 1 | processed 1 | c completed 1: foreignEdit 2, listingsReconciled 2; 1 open: listing:c_one foreign-edit open, listing:c_two foreign-edit open; success drift",
  "c-answer=2 settled 0 moved on",
  "c-handled=ran 1 1 1 | processed 1 | c completed 2: inSync 2, listingsReconciled 2; 1 handled-on-channel: listing:c_one foreign-edit accepted, listing:c_two foreign-edit accepted; success drift",
  "c-still-handled=ran 1 1 1 | processed 1 | c completed 3: inSync 2, listingsReconciled 2; 1 handled-on-channel: listing:c_one foreign-edit accepted, listing:c_two foreign-edit accepted; success drift",
  "c-wanted=ran 1 1 1 | processed 1 | c completed 4: inSync 1, foreignEdit 1, listingsReconciled 2; 2 open: listing:c_one foreign-edit open; success drift",
  "c-shown=ran 1 1 1 | processed 1 | c completed 5: inSync 2, listingsReconciled 2; 2 recovered-automatically: listing:c_one foreign-edit recovered; success drift",
  "c-shown-too=ran 1 1 1 | processed 1 | c completed 6: inSync 2, listingsReconciled 2; 2 recovered-automatically: listing:c_one foreign-edit recovered; success drift",
  "c-kept-before=ran 1 1 1 | processed 1 | c completed 7: inSync 2, listingsReconciled 2; 2 recovered-automatically: listing:c_one foreign-edit recovered; success drift",
  "d-edited=ran 1 1 1 | processed 1 | d completed 1: foreignEdit 4, listingsReconciled 4; 1 open: listing:d_busy foreign-edit open, listing:d_free foreign-edit open, listing:d_leaving foreign-edit open, listing:d_sent foreign-edit open; success drift",
  "d-asked=ran 1 1 1 | processed 1 | d completed 2: foreignEdit 4, repairsEnqueued 2, listingsReconciled 4; 1 open: listing:d_busy foreign-edit open asked, listing:d_free foreign-edit open asked, listing:d_leaving foreign-edit open asked, listing:d_sent foreign-edit open asked; desired-state in-flight; desired-state pending; desired-state succeeded; repush pending; repush pending; success drift",
  "d-free=ran 1 1 1 | processed 1 | d completed 3: foreignEdit 4, repairsEnqueued 2, listingsReconciled 4; 1 open: listing:d_busy foreign-edit open asked, listing:d_free foreign-edit open asked, listing:d_leaving foreign-edit open asked, listing:d_sent foreign-edit open asked; desired-state failed; desired-state failed; desired-state succeeded; repush pending; repush pending; repush pending; repush pending; success drift",
  "d-restored=ran 1 1 1 | processed 1 | d completed 4: inSync 4, listingsReconciled 4; 1 recovered-automatically: listing:d_busy foreign-edit recovered asked, listing:d_free foreign-edit recovered asked, listing:d_leaving foreign-edit recovered asked, listing:d_sent foreign-edit recovered asked; desired-state failed; desired-state failed; desired-state succeeded; repush pending; repush pending; repush pending; repush pending; success drift",
  "d-behind=ran 1 1 1 | processed 1 | d_stale completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:d_behind foreign-edit open; success drift",
  "d-stale=ran 1 0 1 connection.d_stale:record-refused | processed 1 | d_stale bounded-unknown 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:d_behind foreign-edit open; desired-state succeeded; success drift",
  "d-caught-up=ran 1 1 1 | processed 1 | d_stale completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: listing:d_behind foreign-edit recovered asked; desired-state succeeded; success drift",
  "e-changed=ran 5 5 5 | processed 5 | e_told completed 1: inSync 1, listingsReconciled 1; success drift | e_unsure bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | e_tied bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | e_filed completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:e_filed_1 foreign-edit open; success drift | e_fell completed 1: inSync 1, listingsReconciled 1; success drift",
  "e-wanted-since=ran 1 1 1 | processed 1 | e_told completed 2: inSync 1, listingsReconciled 1; success drift",
  "e-sold-since=ran 1 1 1 | processed 1 | e_told completed 3: inSync 1, listingsReconciled 1; success drift",
  "e-fewer-than-sent=ran 1 1 1 | processed 1 | e_told completed 4: foreignEdit 1, listingsReconciled 1; 1 open: listing:e_told_1 foreign-edit open; success drift",
  "e-clocks=ran 1 1 1 | processed 1 | e_told completed 5: inSync 1, listingsReconciled 1; 1 recovered-automatically: listing:e_told_1 foreign-edit recovered; success drift",
  "f-fell=ran 10 10 10 | processed 10 | f_gap completed 1: inSync 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift | f_sold completed 1: inSync 1, listingsReconciled 1; success drift | f_partly completed 1: inSync 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift | f_seen completed 1: inSync 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift | f_unread bounded-unknown 1: inSync 1, sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | f_restated bounded-unknown 1: inSync 1, sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | f_expired bounded-unknown 1: inSync 1, sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | f_twice bounded-unknown 1: inSync 1, sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | f_before completed 1: inSync 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift | f_kept completed 1: foreignEdit 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open, listing:f_kept_1 foreign-edit open; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift",
  "f-answer=1 settled 0 moved on",
  "f-explained=ran 3 3 3 | processed 3 | f_kept completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: finding:pair structural recovered, listing:f_kept_1 foreign-edit accepted; success drift | f_seen completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: finding:pair structural recovered; success drift | f_gap completed 2: inSync 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift",
  "f-steady=ran 3 3 3 | processed 3 | f_gap completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: finding:pair structural recovered; success drift | f_partly completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: finding:pair structural recovered; success drift | f_expired completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "g-linked=ran 11 11 11 | processed 11 | g_left completed 1: structural 1, listingsReconciled 1; 1 open: finding:state structural open; unmapped-channel-state channel-state-link-not-found; success drift | g_own completed 1: ; success drift | g_two bounded-unknown 1: sourceUnavailable 2, listingsReconciled 2; 1 open: source:state source-unavailable open; success drift | g_none bounded-unknown 1: structural 1, sourceUnavailable 1, listingsReconciled 2; 1 open: finding:state structural open, source:state source-unavailable open; unmapped-channel-state channel-state-link-not-found; success drift | g_other bounded-unknown 1: structural 1, sourceUnavailable 1, listingsReconciled 2; 1 open: finding:state structural open, source:state source-unavailable open; unmapped-channel-state channel-state-link-not-found; success drift | g_unpriced bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | g_never bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | g_foreign bounded-unknown 1: sourceUnavailable 1; 1 open: source:state source-unavailable open; failure drift | g_delist completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:g_delist_1 foreign-edit open; success drift | g_euro bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | g_gone bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift",
  "g-settled=ran 3 3 3 | processed 3 | g_delist completed 2: inSync 1, missedSaleGaps 1, listingsReconciled 1; 2 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift | g_own completed 2: listingsReconciled 1; success drift | g_left completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: finding:state structural recovered; success drift",
  "g-withdrawn=ran 1 1 1 | processed 1 | g_delist completed 3: structural 1, listingsReconciled 1; 3 open: finding:state structural open; unmapped-channel-state channel-state-link-not-found; success drift",
  "g-apart=ran 2 2 2 | processed 2 | g_two completed 2: inSync 2, listingsReconciled 2; 1 recovered-automatically: source:state source-unavailable recovered; success drift | g_foreign completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "h-untrusted=ran 8 8 8 | processed 8 | h_none bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift | h_stale bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-capture-stale; failure drift | h_unsaid bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-capture-unattributed; failure drift | h_future bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-capture-future; failure drift | h_back bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-capture-not-increasing; failure drift | h_short bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; failure drift | h_wrong bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | h_staged bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift",
  "h-still-untrusted=ran 8 8 8 | processed 8 | h_none bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift | h_stale bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-capture-stale; failure drift | h_unsaid bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-capture-unattributed; failure drift | h_future bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-capture-future; failure drift | h_back bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-capture-not-increasing; failure drift | h_short bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; failure drift | h_wrong bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | h_staged bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift",
  "h-trusted=ran 8 8 8 | processed 8 | h_none completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | h_stale completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | h_unsaid completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | h_future completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | h_back completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | h_short completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | h_wrong completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | h_staged completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "i-held=ran 3 3 3 | processed 3 | i_paused held 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:i_paused_1 foreign-edit open; success drift | i_held held 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:i_held_1 foreign-edit open; success drift | i_failing bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift",
  "i-asked=ran 3 3 3 | processed 3 | i_paused held 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:i_paused_1 foreign-edit open; success drift | i_held held 2: foreignEdit 1, repairsEnqueued 1, listingsReconciled 1; 1 open: listing:i_held_1 foreign-edit open asked; repush pending; success drift | i_failing bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift",
  "i-provider=ran 3 3 3 | processed 3 | i_paused held 3: foreignEdit 1, listingsReconciled 1; 1 open: listing:i_paused_1 foreign-edit open; success drift | i_held held 3: foreignEdit 1, listingsReconciled 1; 1 open: listing:i_held_1 foreign-edit open asked; repush pending; success drift | i_failing held 3: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift",
  "i-unreadable=ran 3 3 3 | processed 3 | i_paused held 4: foreignEdit 1, listingsReconciled 1; 1 open: listing:i_paused_1 foreign-edit open; success drift | i_held held 4: foreignEdit 1, listingsReconciled 1; 1 open: listing:i_held_1 foreign-edit open asked; repush pending; success drift | i_failing held 4: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift",
  "i-failing=ran 3 3 3 | processed 3 | i_paused held 5: foreignEdit 1, listingsReconciled 1; 1 open: listing:i_paused_1 foreign-edit open; success drift | i_held completed 5: foreignEdit 1, listingsReconciled 1; 1 open: listing:i_held_1 foreign-edit open asked; repush pending; success drift | i_failing held 5: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift",
  "i-recovering=ran 1 1 1 | processed 1 | i_failing held 6: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "i-recovered=ran 1 1 1 | processed 1 | i_failing completed 7: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "j-strict=ran 3 3 3 | processed 3 | j_two bounded-unknown 1: sourceUnavailable 1; 1 open: source:state source-unavailable open; success drift | j_sold bounded-unknown 1: inSync 1, sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; success drift | j_old bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-capture-stale; failure drift",
  "j-older=ran 3 3 3 | processed 3 | j_two completed 2: inSync 2, listingsReconciled 2; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_sold completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_old completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "j-unreadable=ran 3 0 0 connection.j_old:record-refused connection.j_sold:record-refused connection.j_two:record-refused | processed 0 | j_two completed 2: inSync 2, listingsReconciled 2; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_sold completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_old completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "j-unknown=ran 3 0 0 connection.j_old:record-refused connection.j_sold:record-refused connection.j_two:record-refused | processed 0 | j_two completed 2: inSync 2, listingsReconciled 2; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_sold completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_old completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "j-draft=ran 3 3 3 | processed 3 | j_two completed 3: inSync 2, listingsReconciled 2; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_sold completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_old completed 3: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "j-later=ran 3 3 3 | processed 3 | j_two completed 4: inSync 2, listingsReconciled 2; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_sold completed 4: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_old completed 4: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "j-over=ran 3 3 3 | processed 3 | j_two completed 5: inSync 2, listingsReconciled 2; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_sold completed 5: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift | j_old completed 5: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
  "k-first=ran 4 4 4 | processed 4 | k_live completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:k_live_1 foreign-edit open; success drift | k_other bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1 | k_paused held 1:  | k_foreign bounded-unknown 1: sourceUnavailable 1 | k_setup has no run | k_ended has no run | k_ebay has no run",
  "k-second=ran 4 4 4 | processed 4 | k_live completed 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:k_live_1 foreign-edit open; success drift | k_other bounded-unknown 2: sourceUnavailable 1, listingsReconciled 1 | k_paused held 2:  | k_foreign bounded-unknown 2: sourceUnavailable 1 | k_setup has no run | k_ended has no run | k_ebay has no run",
  "l-begun=ran 7 7 6 | processed 6 | l_unkept completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_unkept_1 foreign-edit open; success drift | l_older completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_older_1 foreign-edit open; success drift | l_gap completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_gap_1 foreign-edit open; success drift | l_unlike completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_unlike_1 foreign-edit open; success drift | l_longer completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_longer_1 foreign-edit open; success drift | l_held running 1:  | l_over completed 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_over_1 foreign-edit open; success drift",
  "l-followed=ran 7 4 3 connection.l_gap:record-refused connection.l_longer:record-refused connection.l_unlike:record-refused | processed 3 | l_unkept completed 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_unkept_1 foreign-edit open; success drift | l_older completed 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_older_1 foreign-edit open; success drift | l_gap completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_gap_1 foreign-edit open; success drift | l_unlike completed 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_unlike_1 foreign-edit open; success drift | l_longer completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_longer_1 foreign-edit open; success drift | l_held running 1:  | l_over completed 3: foreignEdit 1, listingsReconciled 1; 1 open: listing:l_over_1 foreign-edit open; success drift",
  "m-page=ran 5 4 5 connection.m_page:record-refused | processed 5 | m_page bounded-unknown 1: foreignEdit 1, listingsReconciled 1 | m_fine completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_fine_1 foreign-edit open; success drift",
  "m-page-next=ran 1 1 1 | processed 1 | m_page completed 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_page_1 foreign-edit open; success drift",
  "m-sends=ran 2 1 2 connection.m_sends:record-refused | processed 2 | m_sends bounded-unknown 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_sends_1 foreign-edit open; success drift | m_fine completed 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_fine_1 foreign-edit open; success drift",
  "m-sends-next=ran 1 1 1 | processed 1 | m_sends completed 3: foreignEdit 1, repairsEnqueued 1, listingsReconciled 1; 1 open: listing:m_sends_1 foreign-edit open asked; repush pending; success drift",
  "m-kept=ran 2 2 2 | processed 2 | m_kept completed 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_kept_1 foreign-edit open; success drift | m_fine completed 3: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_fine_1 foreign-edit open; success drift",
  "m-kept-next=ran 1 1 1 | processed 1 | m_kept completed 3: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_kept_1 foreign-edit open; success drift",
  "m-ends=ran 2 1 2 connection.m_ends:record-refused | processed 2 | m_ends bounded-unknown 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_ends_1 foreign-edit open; success drift | m_fine completed 4: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_fine_1 foreign-edit open; success drift",
  "m-ends-next=ran 1 1 1 | processed 1 | m_ends completed 3: foreignEdit 1, listingsReconciled 1; 1 open: listing:m_ends_1 foreign-edit open; success drift",

  "n-even=ran 1 1 1 | processed 1 | n_answered completed 1: inSync 1, listingsReconciled 1; success drift",
  "n-answered=ran 1 0 1 connection.n_answered:record-unavailable | processed 1 | n_answered bounded-unknown 2: inSync 1, listingsReconciled 1; success drift | n_answered bounded-unknown 2: ; success drift",
  "n-answered-next=ran 1 1 1 | processed 1 | n_answered completed 3: inSync 1, listingsReconciled 1; success drift",
  "n-answered-incumbent=n_answered completed 3: inSync 1, listingsReconciled 1; success drift",
  "n-overtaken=ran 1 0 0 connection.n_overtaken:record-unavailable | processed 0 | n_overtaken running 1: ",
  "n-overtaken-held=ran 1 1 0 | processed 0 | n_overtaken running 1: ",
  "n-overtaken-over=ran 1 1 1 | processed 1 | n_overtaken completed 2: foreignEdit 1, listingsReconciled 1; 1 open: listing:n_overtaken_1 foreign-edit open; success drift",
  "n-stolen=lease lost | n_stolen bounded-unknown 1: inSync 1, listingsReconciled 1 | n_waits has no run",
  "n-returned=ran 2 2 2 | processed 2 | n_stolen completed 2: inSync 1, listingsReconciled 1; success drift | n_waits completed 1: inSync 1, listingsReconciled 1; success drift",
  "n-cut=drain unconfirmed | n_cut running 1: ",
  "n-cut-held=ran 1 1 0 | n_cut running 1: ",
  "n-cut-over=ran 1 1 1 | processed 1 | n_cut completed 2: inSync 1, listingsReconciled 1; success drift",
  "o-first=ran 2 2 2 | processed 2 | o_sent completed 1: foreignEdit 1, listingsReconciled 1; 1 open: listing:o_sent_1 foreign-edit open; success drift | o_none bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift",
  "o-woke=ran 2 2 2 | o_sent completed 2: foreignEdit 1, repairsEnqueued 1, listingsReconciled 1; 1 open: listing:o_sent_1 foreign-edit open asked; repush pending; success drift",
  "o-wakes=channels channels.channel-reconciliation 2 due+started | channels channels.channel-reconciliation 1 finished | channels channels.channel-reconciliation 2 due+started | channels channels.channel-drift-decision-o_sent 1 repush-enqueued | channels channels.channel-reconciliation 1 finished",
  "o-incumbent=processed 2",
  "p-native=ran 5 5 5 | p_one completed: foreignEdit 1, listingsReconciled 1; open: listing:p_one_1 foreign-edit open asked; repush pending; success drift | p_two completed: foreignEdit 1, listingsReconciled 1; open: listing:p_two_1 foreign-edit open asked; repush pending; success drift | p_three completed: foreignEdit 1, listingsReconciled 1; open: listing:p_three_1 foreign-edit open asked; repush pending; success drift | p_four completed: foreignEdit 1, listingsReconciled 1; open: listing:p_four_1 foreign-edit open asked; repush pending; success drift | p_five completed: foreignEdit 1, listingsReconciled 1; open: listing:p_five_1 foreign-edit open asked; repush pending; success drift",
  "p-incumbent=processed 5 | p_one completed: foreignEdit 1, listingsReconciled 1; open: listing:p_one_1 foreign-edit open asked; repush pending; success drift | p_two completed: foreignEdit 1, listingsReconciled 1; open: listing:p_two_1 foreign-edit open asked; repush pending; success drift | p_three completed: foreignEdit 1, listingsReconciled 1; open: listing:p_three_1 foreign-edit open asked; repush pending; success drift | p_four completed: foreignEdit 1, listingsReconciled 1; open: listing:p_four_1 foreign-edit open asked; repush pending; success drift | p_five completed: foreignEdit 1, listingsReconciled 1; open: listing:p_five_1 foreign-edit open asked; repush pending; success drift",
  "q-most=ran 100 100 100 | processed 100 | q_001 bounded-unknown 1: ; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift | q_100 bounded-unknown 1: ; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift | q_101 has no run",
  "q-last=ran 1 1 1 | processed 1 | q_101 bounded-unknown 1: ; 1 open: finding:snapshot-age structural open, source:state source-unavailable open; stale-snapshot snapshot-missing; failure drift",
  "r-pages=ran 1 1 1 | processed 1 | r completed 1: inSync 1000, foreignEdit 1, listingsReconciled 1001; 1 open: listing:r_1001 foreign-edit open; success drift",
  "r-unread=ran 1 1 1 | processed 1 | r bounded-unknown 2: inSync 1000, sourceUnavailable 1, listingsReconciled 1000; 2 open: listing:r_1001 foreign-edit open, source:state source-unavailable open; failure drift",
  "r-read=ran 1 1 1 | processed 1 | r completed 3: inSync 1001, listingsReconciled 1001; 2 recovered-automatically: listing:r_1001 foreign-edit recovered, source:state source-unavailable recovered; success drift",
  "u-all=ran 1 1 1 | processed 1 | completed 1: 400 of 1 open; due, started, drift-changed 217/0, drift-changed 183/0, finished summary",
  "u-same=ran 1 1 1 | processed 1 | completed 2: 400 of 1 open; due, started, finished",
  "u-keeps=1 settled 0 moved on",
  "u-kept=ran 1 1 1 | processed 1 | completed 3: 400 of 1 open; due, started, drift-changed 1/0, finished summary",
  "u-replayed=ran 1 1 1 | processed 1 | completed 4: 400 of 1 open; due, started, finished",
  "u-refused=ran 1 0 1 connection.u:record-refused | processed 1 | bounded-unknown 5: 400 of 1 open; due, started, finished",
  "u-fewer=ran 1 1 1 | processed 1 | completed 6: 400 of 1 open; due, started, drift-changed 2/0, finished summary",
  "u-even=ran 1 1 1 | processed 1 | completed 7: 400 of 1 recovered-automatically; due, started, drift-changed 213/0, drift-changed 185/0, finished summary",
  "u-anew=ran 1 1 1 | processed 1 | completed 8: 399 of 2 open; due, started, drift-changed 217/1, drift-changed 182/0, finished summary",
  "u-replayed-anew=ran 1 1 1 | processed 1 | completed 9: 399 of 2 open; due, started, finished",
  "s-known=ran 1 1 1 | processed 1 | s_known completed 1: inSync 1, listingsReconciled 1; success drift",
  "s-nobody=waiting: s_nobody",
  "s-unjudged=ran 2 2 2 | processed 2 | s_known completed 2: inSync 1, listingsReconciled 1; success drift untold | s_new completed 1: inSync 1, listingsReconciled 1; success drift untold",
  "s-unjudged-waits=waiting: s_known, s_new, s_nobody",
  "s-judged=ran 2 2 2 | processed 2 | s_known completed 3: inSync 1, listingsReconciled 1; success drift | s_new completed 2: inSync 1, listingsReconciled 1; success drift",
  "s-judged-waits=waiting: s_nobody",
  "s-refused=ran 2 2 2 health.b2fef7ae3a8194eedf7d022b6b7270cf3d33b3a7489d8067b9f1b676916676bc:record-refused | failed: refused by the fixture | s_known completed 4: inSync 1, listingsReconciled 1; success drift untold | s_new completed 3: inSync 1, listingsReconciled 1; success drift",
  "s-refused-waits=waiting: s_known, s_nobody",
  "s-told=ran 1 1 1 | processed 1 | s_known completed 5: inSync 1, listingsReconciled 1; success drift",
  "s-unlike=ran 1 1 1 health.1cba1f197acc612eb3c14a7a5f49b16e91dcb1400d8d414c7dc2a14df03fe62b:record-refused | failed: Conflicting reconciliation health delivery. Connection s_known, work 1cba1f197acc612eb3c14a7a5f49b16e91dcb1400d8d414c7dc2a14df03fe62b. | s_known completed 6: inSync 1, listingsReconciled 1; success drift",
  "s-unlike-waits=waiting: s_nobody",
  "s-unlike-over=ran 1 1 1 | processed 1 | s_known completed 7: inSync 1, listingsReconciled 1; success drift",
  "v-unsent=ran 1 1 1 | processed 1 | v bounded-unknown 1: sourceUnavailable 3, listingsReconciled 3; 1 open: source:state source-unavailable open; success drift",
  "v-in-place=ran 1 1 1 | processed 1 | v completed 2: inSync 3, listingsReconciled 3; 1 recovered-automatically: source:state source-unavailable recovered; desired-state succeeded; desired-state succeeded; desired-state succeeded; success drift",
  "v-edited=ran 1 1 1 | processed 1 | v completed 3: inSync 2, foreignEdit 1, listingsReconciled 3; 2 open: listing:v_one foreign-edit open; desired-state succeeded; desired-state succeeded; desired-state succeeded; success drift",
  "v-restored=1 settled 0 moved on",
  "v-asked=ran 1 1 1 | processed 1 | v completed 4: inSync 2, foreignEdit 1, listingsReconciled 3; 2 open: listing:v_one foreign-edit open asked; desired-state succeeded; desired-state succeeded; desired-state succeeded; repush pending; success drift",
  "v-sent=ran 1 1 1 | processed 1 | v bounded-unknown 5: inSync 2, sourceUnavailable 1, listingsReconciled 3; 3 open: listing:v_one foreign-edit open asked, source:state source-unavailable open; desired-state succeeded; desired-state succeeded; desired-state succeeded; repush pending; success drift",
  "v-shown=ran 1 1 1 | processed 1 | v bounded-unknown 6: inSync 2, sourceUnavailable 1, listingsReconciled 3; 3 open: listing:v_one foreign-edit open asked, source:state source-unavailable open; desired-state succeeded; desired-state succeeded; desired-state succeeded; repush pending; success drift",
  "v-found=ran 1 1 1 | processed 1 | v completed 7: inSync 3, listingsReconciled 3; 3 recovered-automatically: listing:v_one foreign-edit recovered asked, source:state source-unavailable recovered; desired-state succeeded; desired-state succeeded; desired-state succeeded; desired-state succeeded; repush pending; success drift",
  "v-proven=ran 1 1 1 | processed 1 | v completed 8: inSync 3, listingsReconciled 3; 3 recovered-automatically: listing:v_one foreign-edit recovered asked, source:state source-unavailable recovered; desired-state succeeded; desired-state succeeded; desired-state succeeded; desired-state succeeded; repush pending; success drift",
  "v-proven-shown=ran 1 1 1 | processed 1 | v completed 9: inSync 3, listingsReconciled 3; 3 recovered-automatically: listing:v_one foreign-edit recovered asked, source:state source-unavailable recovered; desired-state succeeded; desired-state succeeded; desired-state succeeded; desired-state succeeded; repush pending; success drift",
  "v-edited-back=ran 1 1 1 | processed 1 | v completed 10: inSync 2, foreignEdit 1, listingsReconciled 3; 4 open: listing:v_one foreign-edit open asked; desired-state succeeded; desired-state succeeded; desired-state succeeded; desired-state succeeded; repush pending; success drift",
  "v-clocks=ran 2 2 2 | processed 2 | v_close bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open; desired-state succeeded; success drift | v_clear completed 1: inSync 1, listingsReconciled 1; desired-state succeeded; success drift",
  "v-fell=ran 4 4 4 | processed 4 | v_fell completed 1: inSync 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; desired-state succeeded; success drift | v_fell_proven completed 1: inSync 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; desired-state succeeded; success drift | v_fell_unsure completed 1: inSync 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; desired-state succeeded; success drift | v_fell_staged completed 1: inSync 1, missedSaleGaps 1, listingsReconciled 1; 1 open: finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; desired-state succeeded; success drift",
  "v-linked=ran 3 3 3 | processed 3 | v_twice completed 1: inSync 1, listingsReconciled 1; desired-state succeeded; desired-state succeeded; success drift | v_moved completed 1: inSync 1, listingsReconciled 1; desired-state succeeded; success drift | v_filed completed 1: inSync 1, listingsReconciled 1; desired-state succeeded; success drift",
  "v-sold-out=ran 1 1 1 | processed 1 | v_empty completed 1: listingsReconciled 1; desired-state succeeded; success drift",
  "v-in-stock-there=ran 1 1 1 | processed 1 | v_empty completed 2: structural 1, listingsReconciled 1; 1 open: finding:state structural open; unmapped-channel-state channel-state-link-not-found; desired-state succeeded; success drift",
  "t-slowly=ran 2 1 1 | t_large bounded-unknown 1: inSync 1000, missedSaleGaps 4, sourceUnavailable 1, listingsReconciled 1000; 1 open: finding:pair structural open, finding:pair structural open, finding:pair structural open, finding:pair structural open, source:state source-unavailable open; persistent-sale-gap snapshot-quantity-drop-unaccounted; persistent-sale-gap snapshot-quantity-drop-unaccounted; persistent-sale-gap snapshot-quantity-drop-unaccounted; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift untold | t_next has no run",
  "t-over=ran 2 2 2 | processed 2 | t_large completed 2: inSync 1001, missedSaleGaps 4, listingsReconciled 1001; 1 open: finding:pair structural open, finding:pair structural open, finding:pair structural open, finding:pair structural open, source:state source-unavailable recovered; persistent-sale-gap snapshot-quantity-drop-unaccounted; persistent-sale-gap snapshot-quantity-drop-unaccounted; persistent-sale-gap snapshot-quantity-drop-unaccounted; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift | t_next completed 1: inSync 1, listingsReconciled 1; success drift",
  "t-incumbent=t_large completed 1: inSync 1001, missedSaleGaps 4, listingsReconciled 1001; 1 open: finding:pair structural open, finding:pair structural open, finding:pair structural open, finding:pair structural open; persistent-sale-gap snapshot-quantity-drop-unaccounted; persistent-sale-gap snapshot-quantity-drop-unaccounted; persistent-sale-gap snapshot-quantity-drop-unaccounted; persistent-sale-gap snapshot-quantity-drop-unaccounted; success drift",
  "t-unread=ran 1 1 1 | t_unread bounded-unknown 1: sourceUnavailable 1, listingsReconciled 1; 1 open: source:state source-unavailable open",
  "t-read=ran 1 1 1 | processed 1 | t_unread completed 2: inSync 1, listingsReconciled 1; 1 recovered-automatically: source:state source-unavailable recovered; success drift",
];
