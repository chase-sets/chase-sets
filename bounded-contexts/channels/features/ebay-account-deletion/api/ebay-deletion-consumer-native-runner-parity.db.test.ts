import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { module as auth } from "@chase-sets/auth";
import { createMountedConnectorPairingRevocation } from "@chase-sets/auth/server";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  initializeConfigurationConsumer,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import { createConnectionEpochs } from "../../connections/api/owner-epochs";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import { parseEbayOAuthConfiguration } from "../../ebay-connection/domain/configuration";
import { startEbayStandIn } from "../../ebay-connection/tests/ebay-stand-in";
import { ebayReceiptRetention } from "../domain/policy";
import { ebaySubjectRootKeyId } from "../domain/subject";

const name = "channels_ebay_deletion_consumer_runner_parity";
const job = "channels.ebay-account-deletion-consumer";
const intervalMs = ebayReceiptRetention.sweepSeconds * 1000;
const roles = [
  "ebay_deletion_target_writer",
  "ebay_deletion_lease_writer",
  "ebay_deletion_marketplace_writer",
  "ebay_deletion_auth_writer",
] as const;
/** Each role's own schema, then the incumbent's four. */
const schemas = [
  "ebay_deletion_native",
  "ebay_deletion_control",
  "ebay_deletion_marketplace",
  "ebay_deletion_auth",
  "incumbent_channels",
  "incumbent_control",
  "incumbent_marketplace",
  "incumbent_auth",
] as const;
// Made for this run and thrown away with it.
const application = { id: "throwaway-app", secret: randomBytes(24).toString("hex"), ruName: "throwaway-runame" };
const keys = new Map([
  ["sealed", randomBytes(32)],
  [ebaySubjectRootKeyId, randomBytes(32)],
]);
const store = { storeId: "marketplace", incarnation: randomUUID() };

function configuration() {
  const url = process.env.CHANNELS_EBAY_DELETION_CONSUMER_RUNNER_URL,
    marker = process.env.CHANNELS_EBAY_DELETION_CONSUMER_RUNNER_MARKER,
    binary = process.env.CHANNELS_EBAY_DELETION_CONSUMER_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_EBAY_DELETION_CONSUMER_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_ebay_deletion_consumer_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_ebay_deletion_consumer_runner_parity$/u.test(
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
    throw new Error("invalid channels ebay deletion consumer runner fixture");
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

/** One runtime's own copy of everything. */
type Side = Readonly<Record<"db" | "control" | "marketplace" | "auth", PgTransactionalPool>>;

async function setup(raw: PgTransactionalPool, authRaw: PgTransactionalPool, marker: string, major: number) {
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
          [name, "ebay-deletion-consumer-runner-parity:" + marker, roles, major],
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
  const pool = (schema: (typeof schemas)[number]) => schemaPool(raw, schema);
  const ours: Side = {
    db: pool("ebay_deletion_native"),
    control: pool("ebay_deletion_control"),
    marketplace: pool("ebay_deletion_marketplace"),
    auth: schemaPool(authRaw, "ebay_deletion_auth"),
  };
  const theirs: Side = {
    db: pool("incumbent_channels"),
    control: pool("incumbent_control"),
    marketplace: pool("incumbent_marketplace"),
    auth: schemaPool(authRaw, "incumbent_auth"),
  };
  for (const { db, control, marketplace, ...side } of [ours, theirs]) {
    // Channels' and Auth's whole deployed schemas, their migrations included.
    await bootstrapContextDatabase(channels, db);
    await bootstrapContextDatabase(auth, side.auth);
    await control.query(platformControlPlaneSchemaSql);
    await marketplace.query(eventCorePostgresSchemaSql);
    await initializeConfigurationConsumer(marketplace, store);
  }
  // A row lock needs UPDATE, and so does the lock on the attempts, which DELETE gives as well.
  await ours.db
    .query(`GRANT SELECT,UPDATE ON channels_ebay_account_deletion_receipts,channels_ebay_seller_bindings,channel_connections,
          channel_connector_pairings,channel_fulfillment_orders,channel_outbound_operations,channel_order_history_scans TO ebay_deletion_target_writer;
        GRANT SELECT,INSERT ON channels_ebay_account_deletion_completions,channels_ebay_disconnect_records,event_store_events,
          event_configuration_store_identity,event_configuration_guard_history,channel_seller_market_evidence_pending_withdrawals TO ebay_deletion_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_configuration_journal_heads,channel_tcgplayer_seller_binding_accounts,
          channel_connector_liveness_authority,channels_ebay_card_origins TO ebay_deletion_target_writer;
        GRANT SELECT ON channels_ebay_listing_stock TO ebay_deletion_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON channels_ebay_account_deletion_leases TO ebay_deletion_target_writer;
        GRANT SELECT,DELETE ON channels_connection_credentials,channels_ebay_oauth_attempts,channels_ebay_credential_refresh,channels_ebay_order_reads,
          channels_ebay_order_lines,channels_ebay_sale_links,channel_order_attention,channels_ebay_new_listings,channels_ebay_listing_checks,
          channel_seller_market_evidence_requests,channel_seller_market_evidence_subjects,channel_tcgplayer_seller_bindings TO ebay_deletion_target_writer;
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ebay_deletion_target_writer`);
  await ours.control
    .query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO ebay_deletion_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO ebay_deletion_lease_writer`);
  await ours.marketplace.query(`GRANT SELECT ON event_configuration_store_identity TO ebay_deletion_marketplace_writer;
        GRANT SELECT,INSERT ON event_configuration_guard_history TO ebay_deletion_marketplace_writer;
        GRANT SELECT,INSERT,UPDATE ON event_configuration_journal_heads TO ebay_deletion_marketplace_writer`);
  await ours.auth.query("GRANT SELECT,UPDATE ON auth_connector_grants TO ebay_deletion_auth_writer");
  return { ours, theirs, passwords };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** Makes the native job's databases exact copies of the incumbent's. */
async function mirror(raw: PgTransactionalPool) {
  for (const [from, to] of [
    ["incumbent_channels", "ebay_deletion_native"],
    ["incumbent_marketplace", "ebay_deletion_marketplace"],
    ["incumbent_auth", "ebay_deletion_auth"],
  ])
    await withPgTransaction(raw, async (db) => {
      // A copy needs no triggers, and no order among tables that refer to each other.
      await db.query("SET LOCAL session_replication_role = replica");
      const tables = await all(
        db,
        `SELECT c.relname AS name,string_agg(quote_ident(a.attname),',' ORDER BY a.attnum) AS columns
          FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''
          WHERE c.relnamespace=$1::text::regnamespace AND c.relkind='r' GROUP BY c.relname`,
        [from],
      );
      await db.query("TRUNCATE " + tables.map(({ name }) => `${to}."${String(name)}"`).join(","));
      for (const { name, columns } of tables)
        await db.query(
          `INSERT INTO ${to}."${String(name)}" (${String(columns)}) OVERRIDING SYSTEM VALUE SELECT ${String(columns)} FROM ${from}."${String(name)}"`,
        );
      const sequences = await all(
        db,
        "SELECT relname AS name FROM pg_class WHERE relnamespace=$1::text::regnamespace AND relkind='S'",
        [from],
      );
      for (const { name } of sequences)
        await db.query(`SELECT setval('${to}."${String(name)}"',last_value,is_called) FROM ${from}."${String(name)}"`);
    });
}

/** eBay as these jobs know it: it takes grants back, each asked for by its refresh token. */
const startEbay = () =>
  startEbayStandIn(({ url, body }) =>
    url.pathname === "/identity/v1/oauth2/token/revoke"
      ? [new URLSearchParams(body).get("token") ?? "", {}]
      : undefined,
  );
type Ebay = Awaited<ReturnType<typeof startEbay>>;

/** What the deployment lacks. */
type Without = Readonly<{ application?: false; keyring?: false }>;

function services(side: Side, without: Without = {}, environment: ChannelEnvironment = "sandbox") {
  const { id, secret, ruName } = application;
  return channels.createServices(createProjectionAwarePool(side.db), {
    channelSaleRecorder: async () => {
      throw new Error("Unexpected sale authoring");
    },
    connectionConsumers: [{ identity: store, pool: side.marketplace }],
    connectorPairingRevocation: createMountedConnectorPairingRevocation(() => ({ db: side.auth })),
    ebayOAuthConfiguration:
      without.application === false ? null : parseEbayOAuthConfiguration(environment, id, secret, ruName, true),
    channelCredentialKeyring: without.keyring === false ? null : { activeKeyId: "sealed", keys },
  });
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

/** A worker that just started, and runs the job for as long as it asks to go on. */
async function incumbent(side: Side, without: Without = {}) {
  const runners = channels.workerJobFactories.createChannelsEbayAccountDeletionConsumerRunners({
    services: { channels: services(side, without) },
    controlPlane: createPostgresPlatformControlPlane(side.control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  const runner = runners[0]!;
  try {
    return await leased(side.control, "job:" + job, "deletion-incumbent", async () => {
      let processed = 0;
      let result;
      do {
        result = await runner.runOnce({} as never);
        processed += result.processed;
      } while (runner.rescheduleOnCompletion?.(result));
      return `processed ${processed}`;
    });
  } catch {
    return "failed";
  }
}

// What a store or its clock decides. Every other column of every table is compared.
const decided: Readonly<Record<string, readonly string[]>> = {
  event_store_events: ["event_id", "global_position", "occurred_at", "recorded_at"],
  event_store_streams: ["updated_at"],
  channels_ebay_disconnect_records: ["disconnected_at"],
  channels_ebay_account_deletion_completions: ["acted_at"],
  channels_ebay_account_deletion_leases: ["holder_id", "expires_at"],
  channel_outbound_operations: ["terminal_at"],
  channel_connector_pairings: ["closed_at"],
  channels_ebay_card_origins: ["managed_at", "retry_at"],
  auth_connector_grants: ["revoked_at"],
};
/** A statement over each table of the schema, as one. */
async function eachTable(db: PgQueryable, sql: (table: string) => string) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(db, tables.map(({ name }) => sql(String(name))).join(" UNION ALL ") + " ORDER BY 1,2");
}
const rows = (db: PgQueryable) =>
  eachTable(db, (table) => {
    const left = (decided[table] ?? []).map((column) => `'${column}'`).join();
    // A pairing's event names its time as well.
    const within = table === "event_store_events" ? "#-'{payload,occurredAt}'" : "";
    return `SELECT '${table}' AS name,to_jsonb(t)-ARRAY[${left}]::text[]${within} AS kept FROM "${table}" t`;
  });
const counts = (db: PgQueryable) =>
  eachTable(db, (table) => `SELECT '${table}' AS name,count(*)::int AS count FROM "${table}"`);
/** When the job runs again: an interval or at most a minute after its last start, and whether that run completed. */
const schedule = async (db: PgQueryable) => {
  const found = await all(
    db,
    `SELECT CASE next_run_at-last_started_at WHEN interval_ms*interval '1 millisecond' THEN 'interval'
          WHEN interval '1 minute' THEN 'minute' ELSE 'other' END AS next,
        coalesce(last_completed_at>=last_started_at,false) AS completed FROM platform_scheduled_runners WHERE runner_name=$1`,
    [job],
  );
  return found.map((row) => `${String(row.next)} ${row.completed ? "completed" : "unfinished"}`).join();
};

type Probe = (without?: Without, interval?: number) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  ebay: Ebay,
  work: (probe: Probe, kill: () => void) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channels-ebay-deletion-consumer-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control, marketplace, auth] = roles.map((role, i) => {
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
      const keyring = JSON.stringify({
        activeKeyId: "sealed",
        keys: [...keys].map(([keyId, bytes]) => ({ keyId, keyBase64: bytes.toString("base64") })),
      });
      let running: ChildProcess | undefined;
      const probe: Probe = async (without = {}, interval = intervalMs) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 65_000,
          windowsHide: true,
        });
        running = proc;
        let result = "";
        let complained = false;
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 1024) proc.kill();
        });
        proc.stderr.on("data", () => {
          complained = true;
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            target,
            control,
            marketplace,
            auth,
            marker: config.marker,
            interval,
            owner: "deletion-native",
            base: ebay.base,
            ...(without.application === false
              ? {}
              : { client: application.id, secret: application.secret, ruName: application.ruName }),
            ...(without.keyring === false ? {} : { keyring }),
          }),
        );
        if (!(await done)) throw new Error("channels ebay deletion consumer runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        // Ids and fixed codes only: a token or a subject of these sellers has a word that is neither.
        if (
          complained ||
          typeof receipt !== "string" ||
          !/^[\w :-]+$/u.test(receipt) ||
          /refresh-|subject-/u.test(receipt)
        )
          throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe, () => running?.kill("SIGKILL"));
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Whoever connected the sellers before either job ran. */
const context = (account: string) =>
  ({
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: account },
  }) as unknown as EventStoreContext;

const config = configuration();
it.skipIf(!config)(
  "removes the Connections of deleted eBay accounts natively with the incumbent's rows, facts, revocations, closures and handback",
  async () => {
    if (!config) throw new Error("missing channels ebay deletion consumer fixture");
    // Auth is a database of its own when deployed, and is written while a Channels transaction is open.
    const pools = createMultiContextTestPools({ admin: config.url.href, auth: config.url.href });
    const ebay = await startEbay();
    vi.stubGlobal("fetch", ebay.fetch);
    try {
      const { ours, theirs, passwords } = await setup(pools.admin, pools.auth, config.marker, config.major);
      const sides = [ours, theirs] as const;

      /** Each Connection by its seller, whom a receipt names it by. */
      const sellers = new Map<string, string>();
      type Seller = Readonly<{ subject: string; lasts: number; environment: ChannelEnvironment }>;
      /** The seller signs in at eBay. Without a side, before either job runs. */
      const connect = async (
        seller: string,
        more: Partial<Seller> = {},
        side = theirs,
        connection: string | null = null,
      ) => {
        const { subject = "subject-" + seller, lasts = 47_304_000, environment } = more;
        ebay.grants({
          subject,
          refresh: "refresh-" + seller + (connection ? "-again" : ""),
          refreshSeconds: lasts,
        });
        const { ebayConnection } = services(side, {}, environment);
        const account = "acc_" + seller;
        const { authorizationUrl } = await ebayConnection!.start(account, false, connection);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection!.callback(account, state, "code", context(account));
        sellers.set(connectionId, seller);
        return connectionId;
      };
      const disconnect = (seller: string, connectionId: string, side = theirs) =>
        services(side).connections.disconnectChannelConnection(
          { accountId: "acc_" + seller, connectionId },
          context("acc_" + seller),
        );
      /** eBay's notice that this person's account is deleted. */
      const notice = async (id: string, subject = "subject-" + id) => {
        const { ebayAccountDeletionReceipts } = services(theirs);
        expect(
          await ebayAccountDeletionReceipts.recordEbayAccountDeletionReceipt(theirs.db, {
            notificationId: id,
            topic: "MARKETPLACE_ACCOUNT_DELETION",
            eventDate: "2026-11-01T00:00:00.000Z",
            publishDate: "2026-11-01T00:00:01.000Z",
            publishAttemptCount: 1,
            userId: subject,
          }),
        ).toBe("recorded");
      };
      const connected = async (...ids: string[]) => {
        for (const id of ids) {
          await connect(id);
          await notice(id);
        }
      };
      /** Something in every table that a disconnect clears, and in some that it leaves. */
      const fill = async (connection: string, account: string) => {
        const at = "2026-12-01T00:00:00.000Z";
        const put = (sql: string, ...values: unknown[]) => theirs.db.query(sql, [connection, account, ...values]);
        await put("INSERT INTO channels_ebay_order_reads (connection_id,account_id) VALUES ($1,$2)");
        await put(
          `INSERT INTO channels_ebay_order_lines (connection_id,order_id,line_item_id,account_id,external_listing_id,sold_at,state)
            VALUES ($1,'order-1','line-1',$2,'listing-1',$3,'pending'),($1,'order-2','line-1',$2,'listing-1',$3,'recorded')`,
          at,
        );
        await put(
          `INSERT INTO channels_ebay_sale_links (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from)
            VALUES ($1,'listing-1','',$2,'lst_1','inv_1',$3,$3),($1,'listing-3','',$2,'lst_3','inv_3',$3,$3),
              ($1,'listing-4','added',$2,'lst_4','inv_4',$3,$3)`,
          at,
        );
        // Cards that were added from their listings. Where the last two came from was noted before.
        await put(
          `INSERT INTO channels_ebay_listing_stock
              (connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,storage_location_id,status,item_id,draft_id,asked_at,position,updated_at)
            SELECT $1,'listing-'||n,$2,'{}','cat_1','grade','storage-1',CASE WHEN n=5 THEN 'waiting' ELSE 'added' END,
              CASE WHEN n<5 THEN 'inv_'||n END,CASE WHEN n<5 THEN 'lst_'||n END,$3,n,$3 FROM generate_series(1,5) n`,
          at,
        );
        await put(
          `INSERT INTO channels_ebay_card_origins (account_id,item_id,binding_id,external_listing_id,added_at)
            SELECT $2,'inv_'||n,binding_id,'listing-'||n,$3 FROM channels_ebay_seller_bindings,generate_series(3,4) n
            WHERE current_connection_id=$1 AND account_id=$2`,
          at,
        );
        await put(
          `INSERT INTO channel_order_attention (account_id,connection_id,order_reference,reason,generation,affected_lines,opened_at)
            VALUES ($2,$1,'order-1','sale-refused',1,'[]',$3)`,
          at,
        );
        await put(
          `INSERT INTO channel_fulfillment_orders (connection_id,order_reference,account_id,status,last_sequence,provider_order_status)
            VALUES ($1,'open',$2,'accepted',1,'{"surface":"ebay","value":"open"}'),($1,'closed',$2,'accepted',1,'{"surface":"ebay","value":"closed"}'),
              ($1,'elsewhere',$2,'accepted',1,'{"surface":"tcgplayer","value":"open"}'),($1,'unknown',$2,'accepted',1,NULL)`,
        );
        await put(
          "INSERT INTO channels_ebay_new_listings (connection_id,listing_id,account_id,photos,context,due_at) VALUES ($1,'lst_2',$2,'[]','{}',$3)",
          at,
        );
        await put(
          `INSERT INTO channels_ebay_shipments (operation_id,tenant_id,account_id,connection_id,package_id,record_id,order_id,label_reference,attempt_key,carrier,tracking_number,lines,shipped_at)
            VALUES ('shipment-'||$1,'tnt_test',$2,$1,'pkg_1','rec_1','order-2','lab_1','attempt','USPS','9400','[]',$3)`,
          at,
        );
        await put(
          `INSERT INTO channels_ebay_listing_checks (binding_id,account_id,connection_id,fence,state)
            SELECT binding_id,account_id,current_connection_id,'fence','complete' FROM channels_ebay_seller_bindings
            WHERE current_connection_id=$1 AND account_id=$2`,
        );
        for (const status of ["pending", "in-flight", "succeeded", "failed"])
          await theirs.db.query(
            `INSERT INTO channel_outbound_operations (operation_id,connection_id,channel_listing_id,listing_id,operation_kind,listing_revision,source_desired_state_sequence,
                payload,payload_digest,status,revision,attempt_id,claimant_kind,claim_owner_id,claimed_until,next_attempt_at,source_event_id,source_stream_id,source_stream_version,
                source_global_position,source_desired_state_hash,source_occurred_at,enqueued_at,terminal_at)
              SELECT $1||status,$1,'channel_'||$1||status,'lst_'||status,'publish',1,1,'{}',repeat('a',64),status,1,held.id,held.kind,held.id,held.until,at,'evt_'||$1||status,'stream',1,1,repeat('b',64),at,at,
                CASE WHEN status IN ('succeeded','failed') THEN at END
              FROM (SELECT $2::text AS status,$3::timestamptz AS at) o,
                LATERAL (SELECT CASE WHEN status='in-flight' THEN 'one' END AS id,CASE WHEN status='in-flight' THEN 'inline' END AS kind,CASE WHEN status='in-flight' THEN at END AS until) held`,
            [connection, status, at],
          );
        const subject = randomUUID();
        await put(
          `INSERT INTO channel_seller_market_evidence_requests (request_id,connection_id,account_id,pairing_id,grant_id,request,catalog_items,currency_code,issued_at,expires_at)
            VALUES ($3::uuid,$1,$2,'pair','grant','{}','{}','USD',$4,$4)`,
          subject,
          at,
        );
        await put(
          "INSERT INTO channel_seller_market_evidence_subjects (connection_id,account_id,subject,created_at) VALUES ($1,$2,$3::uuid,$4)",
          subject,
          at,
        );
        await put(
          `INSERT INTO channel_order_history_scans (connection_id,account_id,scan_id,seller,status,due_at,last_attempt)
            VALUES ($1,$2,$3::uuid,repeat('c',64),'sampled',$4,$4)`,
          subject,
          at,
        );
        await put(
          "INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at) VALUES ($1,$2,repeat('c',64),$3)",
          at,
        );
      };
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const { db } of sides) await db.query(sql, values);
      };
      /** Marketplace holds a grant for the Connection from here on. */
      const granted = async (connection: string) => {
        const epochs = createConnectionEpochs(theirs.db, [{ identity: store, pool: theirs.marketplace }]);
        await (await epochs.source()).registerConsumer("connection/" + connection, store);
      };
      const journal = async (side: Side, connection: string) =>
        (
          await all(
            side.db,
            "SELECT record->>'kind' AS kind FROM event_configuration_guard_history WHERE role='source' AND key=$1 ORDER BY sequence",
            ["connection/" + connection],
          )
        )
          .map(({ kind }) => String(kind).toLowerCase())
          .join(" ");
      const copy = () => mirror(pools.admin);

      const parity = async (tag: string) => {
        for (const kept of ["db", "marketplace", "auth"] as const)
          expect(await rows(ours[kept]), tag).toEqual(await rows(theirs[kept]));
        // What is left out above is this store's own, and of now. The incumbent, whose rows a copy brings here, reads the
        // clock for a pairing's row and again for its event.
        expect(
          await all(
            ours.db,
            `SELECT (SELECT count(*)::int FROM event_store_events WHERE tenant_id='tnt_channels_worker'
                  AND NOT (event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AND occurred_at=recorded_at AND recorded_at BETWEEN now()-interval '10 minutes' AND now())) AS facts,
                (SELECT count(*)::int FROM channels_ebay_disconnect_records r
                  WHERE r.disconnected_at NOT BETWEEN now()-interval '10 minutes' AND now()) AS records,
                (SELECT count(*)::int FROM channels_ebay_account_deletion_completions
                  WHERE acted_at NOT BETWEEN now()-interval '10 minutes' AND now()) AS completions,
                (SELECT count(*)::int FROM channel_outbound_operations o JOIN channels_ebay_disconnect_records r USING (connection_id)
                  WHERE o.terminal_reason='connection-disconnected'
                    AND o.terminal_at NOT BETWEEN r.disconnected_at-interval '1 minute' AND r.disconnected_at) AS operations,
                (SELECT count(*)::int FROM channel_connector_pairings p JOIN event_store_events e
                  ON e.stream_id='channels.connector-pairing-'||p.pairing_id AND e.event_type='channels.connector-pairing.closed'
                  WHERE NOT (e.payload->>'occurredAt' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$' AND (e.payload->>'occurredAt')::timestamptz BETWEEN p.closed_at AND p.closed_at+interval '10 seconds'
                    AND p.closed_at BETWEEN now()-interval '10 minutes' AND now())) AS pairings`,
          ),
          tag,
        ).toEqual([{ facts: 0, records: 0, completions: 0, operations: 0, pairings: 0 }]);
        expect(
          await all(
            ours.auth,
            "SELECT pairing_id FROM auth_connector_grants WHERE revoked_at NOT BETWEEN now()-interval '10 minutes' AND now()",
          ),
          tag,
        ).toEqual([]);
      };
      const comeDue = async () => {
        for (const { control } of sides)
          await control.query(
            `UPDATE platform_scheduled_runners SET last_started_at=last_started_at-(next_run_at-now()),next_run_at=now()
              WHERE runner_name=$1 AND next_run_at>now()`,
            [job],
          );
      };
      const said: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        const named = receipt.join(" | ").replaceAll(/chn_\w+/gu, (id) => sellers.get(id) ?? id);
        said.push(tag + "=" + named);
        console.info(said.at(-1));
      };
      const tokens = (asked: ReturnType<Ebay["asked"]>) =>
        asked.map(({ body }) => new URLSearchParams(body).get("token")!.replace("refresh-", "")).join(", ");
      /** Holds a transaction open on both databases while the work runs. */
      const during = async (sql: string, work: () => Promise<void>) => {
        const held = [await ours.db.connect(), await theirs.db.connect()];
        try {
          for (const client of held) {
            await client.query("BEGIN");
            await client.query(sql);
          }
          await work();
        } finally {
          for (const client of held) {
            await client.query("ROLLBACK");
            client.release();
          }
        }
      };

      await withProbe(config, passwords, ebay, async (probe, kill) => {
        // An endpoint it could not trust kept it from asking anything.
        expect(ebay.asked()).toEqual([]);
        let running: Side = ours;
        /** The native job and the incumbent's over the same notices, each asking eBay the same. */
        const apart = async (tag: string, without: Without = {}) => {
          await comeDue();
          running = ours;
          const ran = await probe(without);
          const asked = ebay.asked();
          running = theirs;
          const processed = await incumbent(theirs, without);
          expect(ebay.asked(), tag).toEqual(asked);
          note(tag, ran, await schedule(ours.control), processed, await schedule(theirs.control), tokens(asked));
          return asked;
        };
        const both = async (tag: string, without: Without = {}) => {
          const asked = await apart(tag, without);
          await parity(tag);
          return asked;
        };

        // The job's one lease, and an interval claimed once.
        await copy();
        await leased(ours.control, "job:" + job, "another-worker", async () => note("a-contended", await probe()));
        await both("a-empty");
        note("a-again", await probe());
        note("a-shorter", await probe({}, 1000));

        // Only the seller a live notice is about loses their Connection, and all that was kept for it.
        const full = await connect("full");
        await fill(full, "acc_full");
        await fill(await connect("bystander"), "acc_bystander");
        await connected("lapsed");
        await theirs.db.query(
          "UPDATE channels_ebay_account_deletion_receipts SET received_at=received_at-interval '31 days',expires_at=expires_at-interval '31 days'",
        );
        await notice("full");
        await notice("nobody");
        // An unfinished sign-in of anyone may be this person's.
        await services(theirs).ebayConnection!.start("acc_bystander", true);
        await copy();
        const body = "token=refresh-full&token_type_hint=refresh_token";
        expect(await both("b-matched")).toEqual([
          {
            about: "POST /identity/v1/oauth2/token/revoke",
            headers: {
              authorization: "Basic " + Buffer.from(application.id + ":" + application.secret).toString("base64"),
              "content-type": "application/x-www-form-urlencoded",
              "content-length": String(body.length),
            },
            body,
          },
        ]);
        expect(
          await all(
            ours.db,
            `SELECT (SELECT string_agg(event_type||' '||performed_by_user_id||' '||for_account_id,',') FROM event_store_events
                  WHERE tenant_id='tnt_channels_worker') AS facts,
                (SELECT count(*)::int FROM channels_connection_credentials) AS credentials,
                (SELECT count(*)::int FROM channels_ebay_seller_bindings WHERE subject_fingerprint IS NULL AND ciphertext IS NULL) AS forgotten,
                (SELECT count(*)::int FROM channels_ebay_oauth_attempts) AS attempts,
                (SELECT string_agg(DISTINCT connection_id,',') FROM channels_ebay_order_lines)=(SELECT connection_id FROM channel_seller_market_evidence_subjects) AS others,
                (SELECT count(*)::int FROM channel_seller_market_evidence_pending_withdrawals) AS withdrawals`,
          ),
        ).toEqual([
          {
            facts: "channels.connection.disconnected usr_channels_worker acc_full",
            credentials: 2,
            forgotten: 1,
            attempts: 0,
            others: true,
            withdrawals: 1,
          },
        ]);
        // Which cards came from there stays known, and which of them were managed.
        expect(
          (
            await all(
              ours.db,
              `SELECT account_id||' '||string_agg(item_id||CASE WHEN managed_at IS NULL THEN '' ELSE ' managed' END,', ' ORDER BY item_id) AS cards,
                  bool_and(coalesce(managed_at,now()) BETWEEN now()-interval '10 minutes' AND now()) AS lately
                FROM channels_ebay_card_origins GROUP BY account_id ORDER BY account_id`,
            )
          ).map(({ cards, lately }) => [cards, lately]),
        ).toEqual([
          ["acc_bystander inv_3, inv_4", true],
          ["acc_full inv_1 managed, inv_2, inv_3 managed, inv_4", true],
        ]);
        await both("b-settled");
        // The notice stays settled when the same person sells here again; a new one does not.
        await connect("full");
        await copy();
        await both("b-back");
        await notice("full-again", "subject-full");
        await copy();
        await both("b-again");
        console.info("b: matching");

        // One the seller disconnected themselves has only the identity left.
        await connected("ended");
        await disconnect("ended", [...sellers].find(([, seller]) => seller === "ended")![0]);
        expect(tokens(ebay.asked())).toBe("ended");
        await copy();
        await both("c-disconnected");
        // One person may have sold in both of eBay's worlds. A grant is only named to the one that gave it.
        await connected("twin");
        await connect("elsewhere", { subject: "subject-twin", environment: "production" });
        await copy();
        await both("c-both-worlds");

        // Whatever eBay answers, the Connection is removed here.
        await connected("ok", "refused", "busy", "failing", "cut", "moved");
        await copy();
        ebay.says({
          "refresh-refused": [{ status: 400 }],
          "refresh-busy": [{ status: 429 }, { status: 200 }],
          "refresh-failing": [{ status: 500 }, { status: 503 }, { status: 500 }],
          "refresh-cut": [{ hangsUp: true }],
          "refresh-moved": [{ status: 302, headers: { location: ebay.base + "/elsewhere" } }],
        });
        await both("d-answers");
        await connected("silent");
        await copy();
        ebay.says({ "refresh-silent": [{ first: () => new Promise(() => {}) }] });
        await both("d-silence");

        // Without an application, a keyring or a grant that can be read or is still good, nothing is asked.
        await connected("no-application");
        await copy();
        await both("e-no-application", { application: false });
        await connected("no-keyring");
        await copy();
        await both("e-no-keyring", { keyring: false });
        await connect("overdue", { lasts: 1 });
        await notice("overdue");
        await connected("lost-key", "spoiled");
        await theirs.db.query(
          "UPDATE channels_connection_credentials SET key_id='lost' WHERE account_id='acc_lost-key'",
        );
        await theirs.db.query(
          "UPDATE channels_connection_credentials SET ciphertext=ciphertext||decode('00','hex') WHERE account_id='acc_spoiled'",
        );
        await copy();
        await new Promise((resolve) => setTimeout(resolve, 1100));
        await both("e-unusable");
        console.info("e: what eBay is asked");

        // A grant Marketplace holds is ended before the Connection is changed, and kept from it while it is not.
        await connected("granted");
        const held = [...sellers.keys()].at(-1)!;
        await granted(held);
        await copy();
        await both("f-granted");
        note("f-journal", await journal(ours, held));
        await connected("closing");
        const closing = [...sellers.keys()].at(-1)!;
        await granted(closing);
        await copy();
        const marketplaceGoes = async (from: string, to: string) => {
          for (const { marketplace } of sides) await marketplace.query(`ALTER TABLE ${from} RENAME TO ${to}`);
        };
        await marketplaceGoes("event_configuration_journal_heads", "away");
        await both("f-marketplace-away");
        note("f-journal-closing", await journal(ours, closing));
        // Each says once that it waits, however often it tries.
        await both("f-still-away");
        note("f-journal-still", await journal(ours, closing));
        await marketplaceGoes("away", "event_configuration_journal_heads");
        await both("f-marketplace-back");
        note("f-journal-closed", await journal(ours, closing));
        expect(await counts(ours.marketplace)).toEqual(await counts(theirs.marketplace));
        console.info("f: grants");

        // The native job leaves what cannot be removed as it stands alone, with its grant at eBay.
        await connected("renamed", "stripped");
        const stands = async (seller: string) => [...sellers].filter(([, name]) => name === seller).at(-1)![0];
        await createPostgresEventStore({ pool: theirs.db }).appendToStream({
          streamId: "channels.connection-" + (await stands("renamed")),
          expectedVersion: "any",
          context: context("acc_renamed"),
          events: [{ eventType: "channels.connection.renamed", payload: { connectionId: await stands("renamed") } }],
        });
        await theirs.db.query("DELETE FROM channels_connection_credentials WHERE account_id='acc_stripped'");
        await copy();
        await comeDue();
        const before = await rows(ours.db);
        note("g-refused", await probe(), await schedule(ours.control), tokens(ebay.asked()));
        expect(await rows(ours.db)).toEqual(before);
        await connected("served");
        await copy();
        await comeDue();
        note("g-served", await probe(), await schedule(ours.control), tokens(ebay.asked()));

        await theirs.db.query(
          `WITH gone AS (DELETE FROM event_store_events WHERE event_type='channels.connection.renamed' RETURNING stream_id)
            UPDATE event_store_streams s SET current_version=current_version-1 FROM gone WHERE s.stream_id=gone.stream_id`,
        );
        await theirs.db.query("DELETE FROM channels_ebay_account_deletion_receipts WHERE notification_id='stripped'");
        await copy();
        await both("g-mended");
        console.info("g: refusals");

        // A notice another consumer has is left to it.
        await connected("taken");
        await copy();
        await onBoth(
          "INSERT INTO channels_ebay_account_deletion_leases VALUES ('taken','another',now()+interval '1 minute')",
        );
        await both("h-taken");
        await onBoth("UPDATE channels_ebay_account_deletion_leases SET expires_at=now()");
        await both("h-expired");
        await connected("earlier");
        await copy();
        const old = await pools.admin.connect();
        await old.query("SELECT pg_advisory_lock(hashtextextended('ebay-deletion:earlier',0))");
        await both("h-earlier-release");
        await old.query("SELECT pg_advisory_unlock_all()");
        old.release();
        await both("h-released");

        // What happens while eBay is asked.
        await connected("overtaken");
        await copy();
        const overtake = () =>
          running.db.query(
            "UPDATE channels_ebay_account_deletion_leases SET holder_id='another' WHERE lease_key='overtaken'",
          );
        ebay.says({ "refresh-overtaken": [{ first: overtake }] });
        await both("i-overtaken");
        await onBoth("DELETE FROM channels_ebay_account_deletion_leases");
        ebay.says({});
        await both("i-then");
        await connected("renewing");
        const renewing = await stands("renewing");
        await copy();
        ebay.says({ "refresh-renewing": [{ first: () => connect("renewing", {}, running, renewing) }] });
        await apart("i-reauthorised");
        for (const { db } of sides)
          expect(
            await all(db, "SELECT 1 FROM channels_connection_credentials WHERE account_id='acc_renewing'"),
          ).toEqual([]);
        expect(await counts(ours.db)).toEqual(await counts(theirs.db));
        await connected("returning");
        const returning = await stands("returning");
        await copy();
        const comesBack = async () => {
          await disconnect("returning", returning, running);
          // Consent given in the millisecond of a disconnect counts as older than it.
          await new Promise((resolve) => setTimeout(resolve, 20));
          await connect("returning", {}, running);
        };
        ebay.says({ "refresh-returning": [{ first: comesBack }] });
        await apart("i-reconnected");
        expect(await counts(ours.db)).toEqual(await counts(theirs.db));
        ebay.says({});
        await apart("i-reconnected-then");
        expect(await counts(ours.db)).toEqual(await counts(theirs.db));

        // A process that dies while it asks leaves the notice its own for a minute at most, and nothing else.
        await connected("orphan");
        await copy();
        const whole = await rows(ours.db);
        await comeDue();
        ebay.says({ "refresh-orphan": [{ first: async () => kill() }] });
        await expect(probe()).rejects.toThrow("exited without receipt");
        note("i-killed", tokens(ebay.asked()));
        expect((await rows(ours.db)).filter(({ name }) => name !== "channels_ebay_account_deletion_leases")).toEqual(
          whole,
        );
        await ours.control.query("UPDATE platform_control_leases SET expires_at=now()");
        ebay.says({});
        await comeDue();
        note("i-killed-held", await probe(), await schedule(ours.control), tokens(ebay.asked()));
        await ours.db.query("UPDATE channels_ebay_account_deletion_leases SET expires_at=now()");
        await both("i-killed-then");
        // A pass that lost the job to another worker while it asked changes nothing, and leaves the notice free.
        await connected("stolen");
        await copy();
        const untouched = await rows(ours.db);
        await comeDue();
        const steal = async () => {
          await ours.control.query(
            "UPDATE platform_control_leases SET owner_id='another',expires_at=now()+interval '1 minute' WHERE lease_name=$1",
            ["job:" + job],
          );
          // The pass renews its lease each second, and learns then that it is gone.
          await new Promise((resolve) => setTimeout(resolve, 2500));
        };
        ebay.says({ "refresh-stolen": [{ first: steal }] });
        note("i-stolen", await probe(), await schedule(ours.control), tokens(ebay.asked()));
        expect(await rows(ours.db)).toEqual(untouched);
        await ours.control.query("UPDATE platform_control_leases SET expires_at=now()");
        ebay.says({});
        await both("i-stolen-then");
        console.info("i: what happens meanwhile");

        // A removal is kept whole or not at all.
        await connected("unkept");
        await copy();
        await onBoth(
          `CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
            CREATE TRIGGER refuse_completion BEFORE INSERT ON channels_ebay_account_deletion_completions FOR EACH ROW EXECUTE FUNCTION refuse_completion()`,
        );
        await both("j-unkept");
        await onBoth("DROP FUNCTION refuse_completion CASCADE");
        await during("LOCK TABLE channels_ebay_oauth_attempts IN ROW EXCLUSIVE MODE", async () => {
          await both("j-locked");
        });
        await both("j-kept");

        // Both runtimes over one database settle each notice once.
        await connected("one", "two", "three", "four");
        await copy();
        await comeDue();
        await Promise.all([probe(), incumbent({ ...ours, control: theirs.control })]);
        for (let i = 0; i < 3; i++) {
          await comeDue();
          await probe();
        }
        await incumbent(theirs);
        ebay.asked();
        await parity("k-together");

        // Both workers know the job during a handover. The incumbent sweeps when it starts,
        // whatever the schedule says.
        await connected("first");
        await copy();
        await comeDue();
        note("l-incumbent", await incumbent(ours), await schedule(ours.control));
        note("l-native-waits", await probe());
        await incumbent(theirs);
        await parity("l-incumbent");
        ebay.asked();
        await connected("second");
        await copy();
        await both("l-handback");

        // More notices than a page holds.
        await connected("many-0000", "next");
        await theirs.db.query(
          `INSERT INTO channels_ebay_account_deletion_receipts
            SELECT (jsonb_populate_record(r,jsonb_build_object('notification_id','many-'||to_char(n,'FM0000')))).*
            FROM channels_ebay_account_deletion_receipts r,generate_series(1,499) n WHERE notification_id='many-0000'`,
        );
        await copy();
        await both("m-pages");

        /** The seller asked for a pairing code, or paired a connector with it, which Auth then has a grant for. */
        const pair = async (seller: string, state: "code" | "paired", side = theirs) => {
          const connection = await stands(seller);
          const [pairing, account, at] = ["pair_" + seller, "acc_" + seller, "2026-12-01T00:00:00.000Z"];
          const grant = state === "paired" ? "grant_" + seller : null;
          const steps = grant ? ["code-created", "paired"] : ["code-created"];
          await side.db.query(
            `INSERT INTO channel_connector_pairings (pairing_id,connection_id,account_id,user_id,state,revision,code_hash,code_expires_at,grant_id,created_at)
              VALUES ($1,$2,$3,'usr_test',$4,$5,$6,$7,$8,$7)`,
            [pairing, connection, account, state, steps.length, grant ? null : "code-" + seller, at, grant],
          );
          await createPostgresEventStore({ pool: side.db }).appendToStream({
            streamId: "channels.connector-pairing-" + pairing,
            expectedVersion: "no_stream",
            context: context(account),
            events: steps.map((step) => ({
              eventType: "channels.connector-pairing." + step,
              payload: { pairingId: pairing },
            })),
          });
          if (!grant) return;
          await side.db.query(
            `INSERT INTO channel_connector_liveness_authority
                (connection_id,authority_generation,live_pairing_id,heartbeat_revision,last_seen_at,served_poll_window_seconds,served_policy_identity,heartbeat_due_at)
              VALUES ($1,3,$2,1,$3::timestamptz,60,repeat('a',64),$3::timestamptz+interval '1 minute')`,
            [connection, pairing, at],
          );
          await side.auth.query(
            "INSERT INTO auth_connector_clients VALUES ('connector','https://connector.invalid',$1) ON CONFLICT DO NOTHING",
            [at],
          );
          await side.auth.query(
            `INSERT INTO auth_connector_grants (grant_id,connection_id,account_id,pairing_id,user_id,client_id,revision,expires_at,code_challenge,code_expires_at,
                access_hash,access_expires_at,refresh_hash,created_at)
              VALUES ($1,$2,$3,$4,'usr_test','connector',2,$5,'challenge',$5,'access-'||$4,$5,'refresh-'||$4,$5)`,
            [grant, connection, account, pairing, at],
          );
        };
        const pairings = async (...of: string[]) => {
          const found = await all(
            ours.db,
            `SELECT p.pairing_id||' '||p.state||' '||coalesce(l.authority_generation||' '||coalesce(l.live_pairing_id,'none'),'unseen') AS pairing
              FROM channel_connector_pairings p LEFT JOIN channel_connector_liveness_authority l USING (connection_id) WHERE p.pairing_id=ANY($1) ORDER BY 1`,
            [of.map((seller) => "pair_" + seller)],
          );
          const grants = await all(
            ours.auth,
            `SELECT pairing_id||' '||revision||' '||(revoked_at IS NOT NULL)||' '||num_nonnulls(access_hash,refresh_hash) AS held
              FROM auth_connector_grants WHERE pairing_id=ANY($1) ORDER BY 1`,
            [of.map((seller) => "pair_" + seller)],
          );
          return [...found.map((row) => row.pairing), ...grants.map((row) => row.held)];
        };

        // A connector's pairing with a Connection ends with it, and nobody else's.
        await connected("coded", "paired", "parted");
        await disconnect("parted", await stands("parted"));
        ebay.asked();
        await connect("unnoticed");
        await pair("coded", "code");
        await pair("paired", "paired");
        await pair("parted", "paired");
        await pair("unnoticed", "paired");
        await copy();
        await both("n-paired");
        expect(await pairings("coded", "paired", "parted", "unnoticed")).toEqual([
          "pair_coded closed 1 none",
          "pair_paired closed 4 none",
          "pair_parted closed 4 none",
          "pair_unnoticed paired 3 pair_unnoticed",
          "pair_paired 3 true 0",
          "pair_parted 3 true 0",
          "pair_unnoticed 2 false 2",
        ]);

        // The incumbent holds the Connection while it asks Auth. The native job looks again: the
        // grant has ended by then, and the pairing ends with the next pass.
        await connected("late");
        await pair("late", "code");
        await copy();
        const pairs = async () => {
          await running.db.query("DELETE FROM channel_connector_pairings WHERE pairing_id='pair_late'");
          await running.db.query(
            "DELETE FROM event_store_streams WHERE stream_id='channels.connector-pairing-pair_late'",
          );
          await pair("late", "paired", running);
        };
        ebay.says({ "refresh-late": [{ first: pairs }] });
        running = ours;
        await comeDue();
        note("n-late", await probe(), await schedule(ours.control), tokens(ebay.asked()));
        expect(await pairings("late")).toEqual(["pair_late paired 3 pair_late", "pair_late 3 true 0"]);
        ebay.says({});
        await comeDue();
        note("n-late-then", await probe(), await schedule(ours.control), tokens(ebay.asked()));
        ebay.says({ "refresh-late": [{ first: pairs }] });
        running = theirs;
        await incumbent(theirs);
        ebay.asked();
        ebay.says({});
        await parity("n-late");

        // Neither closes a pairing whose grant it could not end.
        await connected("stranded");
        await pair("stranded", "paired");
        await copy();
        const authGoes = async (login: string, from: string, to: string) => {
          await pools.admin.query("ALTER ROLE ebay_deletion_auth_writer " + login);
          await theirs.auth.query(`ALTER TABLE ${from} RENAME TO ${to}`);
        };
        await authGoes("NOLOGIN", "auth_connector_grants", "away");
        await apart("n-auth-away");
        await authGoes("LOGIN", "away", "auth_connector_grants");
        expect(await pairings("stranded")).toEqual(["pair_stranded paired 3 pair_stranded", "pair_stranded 2 false 2"]);
        await both("n-auth-back");
        console.info("n: pairings");
      });
      expect(said).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      await ebay.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native pass counted, whom it could not remove and when it is next due; what the incumbent
// removed and when it is; and whose grants each asked eBay to revoke.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-empty=ran 0 0 0 | interval completed | processed 0 | interval completed | ",
  "a-again=not due",
  "a-shorter=not due",
  "b-matched=ran 1 1 1 | interval completed | processed 1 | interval completed | full",
  "b-settled=ran 0 0 0 | interval completed | processed 0 | interval completed | ",
  "b-back=ran 0 0 0 | interval completed | processed 0 | interval completed | ",
  "b-again=ran 1 1 1 | interval completed | processed 1 | interval completed | full",
  "c-disconnected=ran 1 1 1 | interval completed | processed 1 | interval completed | ",
  "c-both-worlds=ran 1 1 2 | interval completed | processed 2 | interval completed | twin",
  "d-answers=ran 6 6 6 | interval completed | processed 6 | interval completed | busy, busy, cut, failing, failing, failing, moved, ok, refused",
  "d-silence=ran 1 1 1 | interval completed | processed 1 | interval completed | silent",
  "e-no-application=ran 1 1 1 | interval completed | processed 1 | interval completed | ",
  "e-no-keyring=ran 1 1 1 | interval completed | processed 1 | interval completed | ",
  "e-unusable=ran 3 3 3 | interval completed | processed 3 | interval completed | ",
  "f-granted=ran 1 1 1 | interval completed | processed 1 | interval completed | granted",
  "f-journal=registered closing receipt applied",
  "f-marketplace-away=ran 1 0 0 closing:closure-pending | minute unfinished | failed | interval unfinished | closing",
  "f-journal-closing=registered closing blocked",
  "f-still-away=ran 1 0 0 closing:closure-pending | minute unfinished | failed | interval unfinished | closing",
  "f-journal-still=registered closing blocked",
  "f-marketplace-back=ran 1 1 1 | interval completed | processed 1 | interval completed | closing",
  "f-journal-closed=registered closing blocked receipt applied",
  "g-refused=ran 2 0 0 renamed:history-refused stripped:credential-mismatch | interval completed | ",
  "g-served=ran 3 1 1 renamed:history-refused stripped:credential-mismatch | interval completed | served",
  "g-mended=ran 2 2 2 | interval completed | processed 2 | interval completed | renamed, served",
  "h-taken=ran 1 0 0 | minute unfinished | processed 0 | interval completed | ",
  "h-expired=ran 1 1 1 | interval completed | processed 1 | interval completed | taken",
  "h-earlier-release=ran 1 0 0 | minute unfinished | processed 0 | interval completed | ",
  "h-released=ran 1 1 1 | interval completed | processed 1 | interval completed | earlier",
  "i-overtaken=ran 1 0 0 | minute unfinished | processed 0 | interval completed | overtaken",
  "i-then=ran 1 1 1 | interval completed | processed 1 | interval completed | overtaken",
  "i-reauthorised=ran 1 1 1 | interval completed | processed 1 | interval completed | renewing",
  "i-reconnected=ran 1 0 0 | minute unfinished | processed 0 | interval completed | returning, returning",
  "i-reconnected-then=ran 1 1 1 | interval completed | processed 1 | interval completed | returning",
  "i-killed=orphan",
  "i-killed-held=ran 1 0 0 | minute unfinished | ",
  "i-killed-then=ran 1 1 1 | interval completed | processed 1 | interval completed | orphan",
  "i-stolen=lease lost | minute unfinished | stolen",
  "i-stolen-then=ran 1 1 1 | interval completed | processed 1 | interval completed | stolen",
  "j-unkept=ran 1 0 0 unkept:record-refused | interval completed | failed | interval unfinished | unkept",
  "j-locked=ran 1 0 0 unkept:record-unavailable | minute unfinished | failed | interval unfinished | unkept",
  "j-kept=ran 1 1 1 | interval completed | processed 1 | interval completed | unkept",
  "l-incumbent=processed 1 | interval completed",
  "l-native-waits=not due",
  "l-handback=ran 1 1 1 | interval completed | processed 1 | interval completed | second",
  "m-pages=ran 501 501 2 | interval completed | processed 2 | interval completed | many-0000, next",
  "n-paired=ran 3 3 3 | interval completed | processed 3 | interval completed | coded, paired",
  "n-late=ran 1 0 0 | minute unfinished | late",
  "n-late-then=ran 1 1 1 | interval completed | late",
  "n-auth-away=ran 1 0 0 stranded:record-unavailable | minute unfinished | failed | interval unfinished | stranded",
  "n-auth-back=ran 1 1 1 | interval completed | processed 1 | interval completed | stranded",
];
