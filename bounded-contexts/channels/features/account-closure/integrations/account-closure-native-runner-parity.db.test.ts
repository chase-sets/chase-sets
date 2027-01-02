import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
import { module as auth } from "@chase-sets/auth";
import { createMountedConnectorPairingRevocation } from "@chase-sets/auth/server";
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
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import { createConnectionEpochs } from "../../connections/api/owner-epochs";
import { ebaySubjectRootKeyId } from "../../ebay-account-deletion/domain/subject";
import { parseEbayOAuthConfiguration } from "../../ebay-connection/domain/configuration";
import { startEbayStandIn } from "../../ebay-connection/tests/ebay-stand-in";

const name = "channel_account_closure_runner_parity";
const projection = "channel-account-closure";
const key = projection + ":identity:v1";
const leaseName = "projection-group:channels." + projection;
const eventTypes = ["identity.account.closed"];
const roles = [
  "channel_account_closure_source_reader",
  "channel_account_closure_target_writer",
  "channel_account_closure_lease_writer",
  "channel_account_closure_marketplace_writer",
  "channel_account_closure_auth_writer",
] as const;
/** Each role's own schema, then the incumbent's four. */
const schemas = [
  "channel_account_closure_events",
  "channel_account_closure_native",
  "channel_account_closure_control",
  "channel_account_closure_marketplace",
  "channel_account_closure_auth",
  "incumbent_channels",
  "incumbent_control",
  "incumbent_marketplace",
  "incumbent_auth",
] as const;
/** What the closure of a TCGplayer seller's account empties. */
const emptied = [
  "channel_connector_inbound_payloads",
  "channel_inventory_snapshot_rows",
  "channel_inventory_snapshots",
  "channel_export_schema_pins",
  "channel_order_history_revisions",
  "channel_order_history",
  "channel_order_history_files",
  "channel_order_history_members",
  "channel_order_history_scans",
  "channel_connector_sku_read_claims",
  "channel_connector_dispatch_windows",
  "channel_order_pull_chunks",
  "channel_order_pull_operations",
  "channel_order_pull_schedules",
  "channel_live_export_operations",
  "channel_live_export_schedules",
  "channel_ready_to_ship_canaries",
];
// Made for this run and thrown away with it.
const application = { id: "throwaway-app", secret: randomBytes(24).toString("hex"), ruName: "throwaway-runame" };
const keys = new Map([
  ["sealed", randomBytes(32)],
  [ebaySubjectRootKeyId, randomBytes(32)],
]);
const store = { storeId: "marketplace", incarnation: randomUUID() };

function configuration() {
  const url = process.env.CHANNEL_ACCOUNT_CLOSURE_RUNNER_URL,
    marker = process.env.CHANNEL_ACCOUNT_CLOSURE_RUNNER_MARKER,
    binary = process.env.CHANNEL_ACCOUNT_CLOSURE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNEL_ACCOUNT_CLOSURE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channel_account_closure_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channel_account_closure_runner_parity$/u.test(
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
    throw new Error("invalid channel account closure runner fixture");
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

/** One runtime's own copy of everything but Identity's events. */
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
          [name, "channel-account-closure-runner-parity:" + marker, roles, major],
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
  const source = pool("channel_account_closure_events");
  const ours: Side = {
    db: pool("channel_account_closure_native"),
    control: pool("channel_account_closure_control"),
    marketplace: pool("channel_account_closure_marketplace"),
    auth: schemaPool(authRaw, "channel_account_closure_auth"),
  };
  const theirs: Side = {
    db: pool("incumbent_channels"),
    control: pool("incumbent_control"),
    marketplace: pool("incumbent_marketplace"),
    auth: schemaPool(authRaw, "incumbent_auth"),
  };
  await source.query(composeModuleSchemaSql({ schemaSql: "" }));
  for (const { db, control, marketplace, ...side } of [ours, theirs]) {
    // Channels' and Auth's whole deployed schemas, their migrations included.
    await bootstrapContextDatabase(channels, db);
    await bootstrapContextDatabase(auth, side.auth);
    await control.query(platformControlPlaneSchemaSql);
    await marketplace.query(eventCorePostgresSchemaSql);
    await initializeConfigurationConsumer(marketplace, store);
  }
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO channel_account_closure_source_reader",
  );
  // What a closure needs and no more. A row lock needs UPDATE, and the lock on the attempts is given by DELETE too.
  // Replay-only recovery truncates nothing; the reset clears the subscription's ledger, checkpoint and marker.
  const writer = "TO channel_account_closure_target_writer";
  await ours.db
    .query(`GRANT SELECT,UPDATE ON channels_ebay_seller_bindings,channels_ebay_setup_cycles,channel_connections,channel_connector_pairings,
          channel_fulfillment_orders,channel_outbound_operations ${writer};
        GRANT SELECT,INSERT ON channels_ebay_closed_accounts,channels_ebay_disconnect_records,event_store_events,
          event_configuration_store_identity,event_configuration_guard_history,channel_seller_market_evidence_pending_withdrawals ${writer};
        GRANT SELECT,INSERT,UPDATE ON event_store_streams,event_configuration_journal_heads,channel_tcgplayer_seller_binding_accounts,
          channel_connector_liveness_authority,channels_ebay_card_origins ${writer};
        GRANT SELECT,DELETE ON channels_connection_credentials,channels_ebay_oauth_attempts,channels_ebay_seller_setup,
          channels_ebay_credential_refresh,channels_ebay_order_reads,channels_ebay_order_lines,channels_ebay_sale_links,
          channel_order_attention,channels_ebay_new_listings,channels_ebay_listing_checks,channel_seller_market_evidence_requests,
          channel_seller_market_evidence_subjects,channel_tcgplayer_seller_bindings,${emptied.join()} ${writer};
        GRANT UPDATE ON channel_order_history_scans ${writer};
        GRANT SELECT ON channel_connector_inbound_events,channel_order_observations,channels_ebay_listing_stock ${writer};
        GRANT USAGE ON SEQUENCE event_store_events_global_position_seq ${writer};
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,
          event_projection_recovery_markers,event_projection_cascade_progress ${writer};
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams,
          event_projection_group_generations,event_projection_group_revisions ${writer}`);
  await ours.control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO channel_account_closure_lease_writer",
  );
  await ours.marketplace
    .query(`GRANT SELECT ON event_configuration_store_identity TO channel_account_closure_marketplace_writer;
        GRANT SELECT,INSERT ON event_configuration_guard_history TO channel_account_closure_marketplace_writer;
        GRANT SELECT,INSERT,UPDATE ON event_configuration_journal_heads TO channel_account_closure_marketplace_writer`);
  await ours.auth.query("GRANT SELECT,UPDATE ON auth_connector_grants TO channel_account_closure_auth_writer");
  return { source, ours, theirs, passwords };
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;

/** Which facts were applied is each runtime's own, and compared by itself. When a schema was made is nobody's. */
const kept =
  "relkind='r' AND relname !~ '^event_(subscription|projection)_' AND relname<>'bounded_context_schema_migrations'";

/** Makes the native group's databases exact copies of the incumbent's. */
async function mirror(raw: PgTransactionalPool) {
  for (const [from, to] of [
    ["incumbent_channels", "channel_account_closure_native"],
    ["incumbent_marketplace", "channel_account_closure_marketplace"],
    ["incumbent_auth", "channel_account_closure_auth"],
  ])
    await withPgTransaction(raw, async (db) => {
      // A copy needs no triggers, and no order among tables that refer to each other.
      await db.query("SET LOCAL session_replication_role = replica");
      const tables = await all(
        db,
        `SELECT c.relname AS name,string_agg(quote_ident(a.attname),',' ORDER BY a.attnum) AS columns
          FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''
          WHERE c.relnamespace=$1::text::regnamespace AND ${kept} GROUP BY c.relname`,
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

const refused = async (): Promise<never> => {
  throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
};
/** A database that cannot be reached. */
const nobody: PgTransactionalPool = { query: refused, connect: refused };

function services(side: Side) {
  const { id, secret, ruName } = application;
  return channels.createServices(createProjectionAwarePool(side.db), {
    channelSaleRecorder: async () => {
      throw new Error("Unexpected sale authoring");
    },
    setupResolver: {
      resolve: async ({ providerKey, environment }) => ({
        providerKey,
        environment,
        requirements: { credential: "not-required", requiredPolicyKeys: [], binding: "one-or-more-current" },
      }),
    },
    connectionConsumers: [{ identity: store, pool: side.marketplace }],
    connectorPairingRevocation: createMountedConnectorPairingRevocation(() => ({ db: side.auth })),
    ebayOAuthConfiguration: parseEbayOAuthConfiguration("sandbox", id, secret, ruName, true),
    channelCredentialKeyring: { activeKeyId: "sealed", keys },
  });
}

/** The worker builds the reaction from Channels' manifest, over its own source here. */
function incumbent(side: Side, source: PgTransactionalPool) {
  const built = services(side);
  const matches = channels.buildSubscriptions!(built).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "channels." + projection,
    handlerKind: "reaction",
    sourceContextName: "identity",
    subscriptionVersion: 1,
    eventTypes,
  });
  const runner = createSubscriptionRunner("channels", side.db, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  const groups = (channels.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "channels",
        pool: side.db,
        services: built,
        projectionHandlerSets: [],
        module: {
          ...channels,
          eventSubscriptions: [],
          eventReactions: channels.eventReactions?.filter((r) => r.reactionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", handlerKind: "reaction" });
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire its lease");
  return result.result;
}

// What a store or its clock decides. Every other column of every table is compared.
const decided: Readonly<Record<string, readonly string[]>> = {
  event_store_events: ["event_id", "global_position", "occurred_at", "recorded_at"],
  event_store_streams: ["updated_at"],
  channels_ebay_disconnect_records: ["disconnected_at"],
  channel_outbound_operations: ["terminal_at"],
  channel_connector_pairings: ["closed_at"],
  channels_ebay_card_origins: ["managed_at", "retry_at"],
  auth_connector_grants: ["revoked_at"],
};
async function rows(db: PgQueryable) {
  const tables = await all(
    db,
    `SELECT relname AS name FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND ${kept}`,
  );
  const each = tables.map(({ name }) => {
    const table = String(name);
    const left = (decided[table] ?? []).map((column) => `'${column}'`).join();
    // A pairing's event names its time as well.
    const within = table === "event_store_events" ? "#-'{payload,occurredAt}'" : "";
    return `SELECT '${table}' AS name,to_jsonb(t)-ARRAY[${left}]::text[]${within} AS kept FROM "${table}" t`;
  });
  return all(db, each.join(" UNION ALL ") + " ORDER BY 1,2");
}
/** Every deterministic column of what each runtime recorded about the facts. */
const applied = async (db: PgQueryable) => ({
  ledger: await all(
    db,
    "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY global_position",
  ),
  checkpoint: await all(db, "SELECT last_global_position FROM event_subscription_checkpoints WHERE checkpoint_key=$1", [
    key,
  ]),
  blocked: await all(
    db,
    "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
    [key],
  ),
  poison: await all(
    db,
    "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
    [key],
  ),
});

type ProbeInput = Readonly<{ step?: "recover" | "rebuild"; retry?: string; batchRows?: number; batches?: number }>;
type Probe = (input?: ProbeInput) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

/** `warned` takes what the native passes wrote to their log since it was last asked. */
async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe, warned: () => string[]) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channel-account-closure-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const urls = roles.map((role, i) => {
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
      const [source, target, control, marketplace, authority] = urls;
      const warnings: string[] = [];
      const probe: Probe = async ({ batchRows = 5_000, batches = 200, ...input } = {}) => {
        const proc = spawn(config.binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 65_000,
          windowsHide: true,
        });
        let result = "";
        let log = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          result += chunk;
          if (result.length > 128) proc.kill();
        });
        proc.stderr.setEncoding("utf8");
        proc.stderr.on("data", (chunk: string) => {
          log += chunk;
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        const logins = { source, target, control, marketplace, auth: authority };
        proc.stdin.end(JSON.stringify({ ...logins, marker: config.marker, batchRows, batches, ...input }));
        if (!(await done)) throw new Error("channel account closure runner exited without receipt");
        warnings.push(...log.split("\n").filter(Boolean));
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      expect(await probe()).toBe("pass refused");
      await copyFile(cert.caA, fixtureCaPath(dir));
      await work(probe, () => warnings.splice(0));
    } finally {
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Whoever had the account before it closed. */
const context = (account: string) =>
  ({
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: account },
  }) as unknown as EventStoreContext;
const at = "2026-12-01T00:00:00.000Z";

const put = (db: PgQueryable, table: string, row: Record<string, unknown>) => {
  const columns = Object.keys(row).join();
  return db.query(
    `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM jsonb_populate_record(NULL::${table},$1::jsonb)`,
    [JSON.stringify(row)],
  );
};

/** Something in every table that the closure of a TCGplayer seller's account empties, and in some it leaves. */
async function fillShop(db: PgQueryable, connection: string, account: string) {
  const [digest, uuid] = [createHash("sha256").update(connection).digest("hex"), randomUUID()];
  const id = digest.slice(0, 40);
  for (const [kind, reference, record] of [
    ["order", "order.v1:unread", "order"],
    ["order", "order.v1:read", "order"],
    ["order", "order.v1:other", "status"],
    ["export", "export.v1:one", "order"],
  ]) {
    const received = { provider_event_id: JSON.stringify([connection, kind, reference]), received_at: at };
    await put(db, "channel_connector_inbound_events", {
      ...received,
      provider_name: "tcgplayer",
      event_kind: kind,
      provider_object_reference: reference,
    });
    await put(db, "channel_connector_inbound_payloads", {
      ...received,
      inbound_kind: kind,
      payload: { version: 1, records: [{ kind: record }] },
    });
  }
  await put(db, "channel_order_observations", {
    provider_event_id: JSON.stringify([connection, "order", "order.v1:read"]),
    connection_id: connection,
    account_id: account,
    sequence: 1,
    state: "completed",
    received_at: at,
  });
  const surface = { connection_id: connection, provider_key: "tcgplayer", surface: "staged" };
  const snapshot = {
    ...surface,
    snapshot_id: "snapshot-" + connection,
    snapshot_generation: 1,
    ingested_at: at,
    captured_at: at,
    captured_at_source: "ingest",
  };
  await put(db, "channel_inventory_snapshots", { ...snapshot, parsed_row_count: 2, completeness: "unverified" });
  for (const row of [2, 3])
    await put(db, "channel_inventory_snapshot_rows", {
      ...snapshot,
      external_key: "sku-" + row,
      condition_text: "Near Mint",
      total_quantity: 1,
      pending_quantity_delta: 0,
      price_amount_text: "0.26",
      currency: "USD",
      reference_columns: {},
      row_number: row,
    });
  await put(db, "channel_export_schema_pins", {
    ...surface,
    header: ["TCGplayer Id"],
    condition_column: "present",
    pinned_from_snapshot_id: snapshot.snapshot_id,
    pinned_at: at,
  });
  const sold = { account_id: account, order_number: "ORDER-" + connection, revision: 1, source: "file", facts: {} };
  await put(db, "channel_order_history_revisions", { ...sold, observed_at: at });
  await put(db, "channel_order_history", { ...sold, sold_at: at });
  await put(db, "channel_order_history_files", { account_id: account, attempt: uuid, digest });
  await put(db, "channel_order_history_members", { connection_id: connection, order_number: "ORDER-1", scan_id: uuid });
  await put(db, "channel_order_history_scans", {
    connection_id: connection,
    account_id: account,
    scan_id: uuid,
    seller: digest,
    status: "sampled",
    due_at: at,
    last_attempt: at,
  });
  await put(db, "channel_connector_sku_read_claims", {
    connection_id: connection,
    sku_id: "sku",
    pairing_id: "pair",
    grant_id: "grant",
    account_id: account,
    product_id: "product",
    evidence_digest: digest,
    claim: 1,
    lease: uuid,
    lease_until: at,
  });
  await put(db, "channel_connector_dispatch_windows", {
    connection_id: connection,
    pairing_id: "pair",
    reservation_id: "reservation",
    nonce: uuid,
    cooldown_ms: 10_000,
    not_before: at,
    completed: false,
  });
  await put(db, "channel_order_pull_chunks", {
    connection_id: connection,
    burst_id: "burst",
    chunk_id: 1,
    cursor: "cursor",
    original_references: [],
    remaining_references: [],
    posted_references: [],
    revision: 1,
  });
  const operation = {
    connection_id: connection,
    schedule_generation: 1,
    payload: {},
    payload_digest: digest,
    status: "pending",
    revision: 1,
    enqueued_at: at,
  };
  await put(db, "channel_order_pull_operations", {
    ...operation,
    operation_id: "cop_" + id,
    operation_kind: "tcgplayer-order-pull",
    pull_id: "copl_" + id,
  });
  await put(db, "channel_live_export_operations", {
    ...operation,
    operation_id: "cxp_" + id,
    operation_kind: "tcgplayer-live-export",
    export_id: "cxpl_" + id,
  });
  for (const table of ["channel_order_pull_schedules", "channel_live_export_schedules"])
    await put(db, table, {
      connection_id: connection,
      generation: 1,
      next_due_at: "2026-12-02T00:00:00.000Z",
      last_scheduled_at: at,
      revision: 1,
      updated_at: at,
    });
  await put(db, "channel_ready_to_ship_canaries", {
    page_claim: "page-" + connection,
    seal_digest: digest,
    connection_id: connection,
    pairing_id: "pair",
    grant_id: "grant",
    state: "posted",
    expires_at: at,
    members: ["one"],
  });
  await put(db, "channel_tcgplayer_seller_bindings", {
    connection_id: connection,
    account_id: account,
    seller_digest: digest,
    bound_at: at,
  });
}

const config = configuration();
it.skipIf(!config)(
  "closes an account's channel connections natively with the incumbent's rows, facts, ledger, quarantine and handback",
  async () => {
    if (!config) throw new Error("missing channel account closure fixture");
    // Auth is a database of its own when deployed, and is written while a Channels transaction is open.
    const pools = createMultiContextTestPools({ admin: config.url.href, auth: config.url.href });
    // A closure asks eBay nothing: the stand-in is here for the sellers to sign in.
    const ebay = await startEbayStandIn(() => undefined);
    vi.stubGlobal("fetch", ebay.fetch);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { source, ours, theirs, passwords } = await setup(pools.admin, pools.auth, config.marker, config.major);
      const sides = [ours, theirs] as const;
      const identity = createPostgresEventStore({ pool: source });
      const said = (streamId: string, eventType: string, payload = {}) =>
        identity.appendToStream({
          streamId,
          expectedVersion: "any",
          context: context("acc_identity"),
          events: [{ eventType, payload }],
        });
      const stream = (id: string) => "identity.account-acc_" + id;
      const closed = async (...ids: string[]) => {
        for (const id of ids)
          await said(stream(id), "identity.account.closed", { reason: "seller-requested", reference: null });
      };
      /** The seller signs in at eBay, and chooses how they sell there. */
      const signedIn = async (id: string) => {
        ebay.grants({ subject: "subject-" + id, refresh: "refresh-" + id, refreshSeconds: 47_304_000 });
        const { ebayConnection } = services(theirs);
        const account = "acc_" + id;
        const { authorizationUrl } = await ebayConnection!.start(account, false, null);
        const state = new URL(authorizationUrl).searchParams.get("state")!;
        const { connectionId } = await ebayConnection!.callback(account, state, "code", context(account));
        ebay.asked();
        await theirs.db.query(
          `INSERT INTO channels_ebay_listing_checks (binding_id,account_id,connection_id,fence,state)
            SELECT binding_id,account_id,current_connection_id,'fence','complete' FROM channels_ebay_seller_bindings WHERE current_connection_id=$1`,
          [connectionId],
        );
        await put(theirs.db, "channels_ebay_seller_setup", {
          connection_id: connectionId,
          account_id: account,
          setup_generation: 1,
          selection: { connectionId, setupGeneration: 1 },
          selected_at: at,
        });
        // Two cards were added from their listings, and one of those is managed.
        for (const n of [1, 2])
          await put(theirs.db, "channels_ebay_listing_stock", {
            connection_id: connectionId,
            listing_id: "listing-" + n,
            account_id: account,
            listing: {},
            catalog_item_id: "cat_1",
            grade_id: "grade",
            storage_location_id: "storage-1",
            status: "added",
            item_id: "inv_" + n,
            draft_id: "lst_" + n,
            asked_at: at,
            position: n,
            updated_at: at,
          });
        await put(theirs.db, "channels_ebay_sale_links", {
          connection_id: connectionId,
          external_listing_id: "listing-1",
          variation: "",
          account_id: account,
          listing_id: "lst_1",
          inventory_item_id: "inv_1",
          counted_from: at,
          sales_from: at,
        });
        await put(theirs.db, "channels_ebay_setup_lifecycle", { connection_id: connectionId, first_activated_at: at });
        await put(theirs.db, "channels_ebay_setup_cycles", {
          connection_id: connectionId,
          setup_generation: 1,
          account_id: account,
          selected_at: at,
          policy_revision: "fallback",
          due_at: at,
          eligibility: { problems: [{ item: "return", key: "return-1", reason: "missing" }] },
        });
        return connectionId;
      };
      const shop = async (id: string, connectionId = "shop_" + id) => {
        const account = "acc_" + id;
        await services(theirs).connections.connectChannel(
          { accountId: account, connectionId, providerKey: "tcgplayer" },
          { deploymentEnvironment: "test" },
          context(account),
        );
        await fillShop(theirs.db, connectionId, account);
        return connectionId;
      };
      /** The seller paired the extension with a Connection, and Auth has a grant for it. */
      const pair = async (id: string, connection: string) => {
        const [pairing, account, grant] = ["pair_" + connection, "acc_" + id, "grant_" + connection];
        await theirs.db.query(
          `INSERT INTO channel_connector_pairings (pairing_id,connection_id,account_id,user_id,state,revision,code_expires_at,grant_id,created_at)
            VALUES ($1,$2,$3,'usr_test','paired',2,$4,$5,$4)`,
          [pairing, connection, account, at, grant],
        );
        await createPostgresEventStore({ pool: theirs.db }).appendToStream({
          streamId: "channels.connector-pairing-" + pairing,
          expectedVersion: "no_stream",
          context: context(account),
          events: ["code-created", "paired"].map((step) => ({
            eventType: "channels.connector-pairing." + step,
            payload: { pairingId: pairing },
          })),
        });
        await theirs.db.query(
          `INSERT INTO channel_connector_liveness_authority
              (connection_id,authority_generation,live_pairing_id,heartbeat_revision,last_seen_at,served_poll_window_seconds,served_policy_identity,heartbeat_due_at)
            VALUES ($1,3,$2,1,$3::timestamptz,60,repeat('a',64),$3::timestamptz+interval '1 minute')`,
          [connection, pairing, at],
        );
        await theirs.auth.query(
          "INSERT INTO auth_connector_clients VALUES ('connector','https://connector.invalid',$1) ON CONFLICT DO NOTHING",
          [at],
        );
        await theirs.auth.query(
          `INSERT INTO auth_connector_grants (grant_id,connection_id,account_id,pairing_id,user_id,client_id,revision,expires_at,code_challenge,code_expires_at,
              access_hash,access_expires_at,refresh_hash,created_at)
            VALUES ($1,$2,$3,$4,'usr_test','connector',2,$5,'challenge',$5,'access-'||$4,$5,'refresh-'||$4,$5)`,
          [grant, connection, account, pairing, at],
        );
      };
      /** Marketplace holds a grant for the Connection from here on. */
      const granted = async (connection: string) => {
        const epochs = createConnectionEpochs(theirs.db, [{ identity: store, pool: theirs.marketplace }]);
        await (await epochs.source()).registerConsumer("connection/" + connection, store);
      };
      const journal = async (connection: string) =>
        (
          await all(
            ours.db,
            "SELECT record->>'kind' AS kind FROM event_configuration_guard_history WHERE role='source' AND key=$1 ORDER BY sequence",
            ["connection/" + connection],
          )
        )
          .map(({ kind }) => String(kind).toLowerCase())
          .join(" ");
      const copy = () => mirror(pools.admin);
      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const { db } of sides) await db.query(sql, values);
      };
      const parity = async (tag: string) => {
        for (const kept of ["db", "marketplace", "auth"] as const)
          expect(await rows(ours[kept]), tag).toEqual(await rows(theirs[kept]));
        expect(await applied(ours.db), tag).toEqual(await applied(theirs.db));
        // What is left out above is this store's own, and of now.
        expect(
          await all(
            ours.db,
            `SELECT (SELECT count(*)::int FROM event_store_events WHERE tenant_id='tnt_channels_worker'
                  AND NOT (event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AND occurred_at=recorded_at AND recorded_at BETWEEN now()-interval '10 minutes' AND now())) AS facts,
                (SELECT count(*)::int FROM channels_ebay_disconnect_records WHERE disconnected_at NOT BETWEEN now()-interval '10 minutes' AND now()) AS records,
                (SELECT count(*)::int FROM channel_connector_pairings WHERE closed_at NOT BETWEEN now()-interval '10 minutes' AND now()) AS pairings`,
          ),
          tag,
        ).toEqual([{ facts: 0, records: 0, pairings: 0 }]);
      };
      const receipts: string[] = [];
      const note = (tag: string, ...receipt: string[]) => {
        receipts.push(tag + "=" + receipt.join(" | "));
        console.info(receipts.at(-1));
      };
      /** One pass of the incumbent over a side's databases, or what stopped it. */
      const pass = async (side = theirs) => {
        const run = (ctx: ProjectionRunContext) =>
          incumbent(side, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true });
        try {
          return "applied " + (await leased(side.control, "closure-incumbent", run)).processed;
        } catch (error) {
          return error instanceof Error ? error.message : "rejected";
        }
      };
      const retry = async (tag: string, id: string) => {
        const again = (ctx: ProjectionRunContext) =>
          incumbent(theirs, source).runner.retryBlockedStream(stream(id), ctx);
        const native = await probe({ retry: stream(id) });
        note(tag, native, String((await leased(theirs.control, "closure-incumbent", again)).state));
        await parity(tag);
      };
      const blocked = async () =>
        (await applied(ours.db)).blocked.map((row) => `${String(row.stream_id)} ${String(row.state)}`).join();
      /** The tables that a closure empties and that still have a row of the account. */
      const left = async (account: string, ...connections: string[]) => {
        const names = [...emptied, "channels_ebay_oauth_attempts", "channels_ebay_seller_setup"];
        const of = [account, ...connections];
        const found = (await rows(ours.db)).filter(
          ({ name, kept }) => names.includes(String(name)) && of.some((id) => JSON.stringify(kept).includes(id)),
        );
        return [...new Set(found.map(({ name }) => String(name)))];
      };

      for (const side of sides)
        await leased(side.control, "closure-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(side, source).group, ctx),
        );

      let probe: Probe = async () => "";
      await withProbe(config, passwords, async (native, warned) => {
        probe = native;
        const both = async (tag: string) => {
          note(tag, await probe(), await pass());
          await parity(tag);
        };
        await both("a-empty");

        // One seller with every kind of Connection, one like them who stays, one who only began to sign in at eBay, and
        // one who never had a channel.
        const full = await signedIn("full");
        await pair("full", await shop("full"));
        await shop("full", "gone_full");
        await services(theirs).connections.disconnectChannelConnection(
          { accountId: "acc_full", connectionId: "gone_full" },
          context("acc_full"),
        );
        await signedIn("stays");
        await pair("stays", await shop("stays"));
        await services(theirs).ebayConnection!.start("acc_began", true);
        await services(theirs).ebayConnection!.start("acc_stays", true);
        ebay.asked();
        await copy();
        expect(await left("acc_full", "shop_full", "gone_full", full)).toEqual(expect.arrayContaining(emptied));
        const staying = async () =>
          (await rows(ours.db)).filter(({ kept }) => /(acc|shop)_stays/u.test(JSON.stringify(kept)));
        const before = await staying();
        await closed("full", "began", "unseen");
        await said(stream("stays"), "identity.account.suspended", { reason: "payment-risk", reference: null });
        await said("identity.user-usr_a", "identity.user.created", { userId: "usr_a" });
        warned();
        warn.mockClear();
        await both("b-closed");
        const forgotten = warn.mock.calls
          .filter(([text]) => String(text).includes("forgets unread TCGplayer orders"))
          .map(([text, about]) => {
            const { connectionId, orders } = about as { connectionId: string; orders: number };
            return `${String(text)} connection=${connectionId} orders=${orders}`;
          });
        expect(forgotten).toHaveLength(2);
        expect(warned()).toEqual(forgotten);
        expect(await staying()).toEqual(before);
        expect(await left("acc_full", "shop_full", "gone_full", full)).toEqual([]);
        expect(await left("acc_began")).toEqual([]);
        expect(
          await all(
            ours.db,
            "SELECT account_id,item_id,managed_at IS NOT NULL AS managed FROM channels_ebay_card_origins ORDER BY account_id,item_id",
          ),
        ).toEqual([
          { account_id: "acc_full", item_id: "inv_1", managed: true },
          { account_id: "acc_full", item_id: "inv_2", managed: false },
        ]);

        // A closure that comes again finds nothing to do but to forget what a check of the seller's setup has recorded since.
        const whole = await rows(ours.db);
        const checked = "SELECT account_id FROM channels_ebay_setup_cycles WHERE eligibility IS NOT NULL ORDER BY 1";
        expect(await all(ours.db, checked)).toEqual([{ account_id: "acc_stays" }]);
        await onBoth("UPDATE channels_ebay_setup_cycles SET eligibility='{}' WHERE account_id='acc_full'");
        await closed("full", "began");
        await both("c-again");
        expect(await rows(ours.db)).toEqual(whole);

        // Marketplace cannot be asked: both wait with the account refused, and go on once it answers.
        const waiting = await signedIn("waiting");
        await granted(waiting);
        await granted(await shop("waiting"));
        await copy();
        await closed("waiting", "after");
        const goes = (role: string, login: string) =>
          pools.admin.query(`ALTER ROLE channel_account_closure_${role}_writer ${login}`);
        await goes("marketplace", "NOLOGIN");
        note("d-away", await probe(), await pass({ ...theirs, marketplace: nobody }));
        note("d-journal", await journal(waiting), await journal("shop_waiting"));
        await parity("d-away");
        note("d-still-away", await probe(), await pass({ ...theirs, marketplace: nobody }));
        await parity("d-still-away");
        const refusals = "SELECT account_id FROM channels_ebay_closed_accounts WHERE account_id=ANY($1)";
        expect(await all(ours.db, refusals, [["acc_waiting", "acc_after"]])).toEqual([{ account_id: "acc_waiting" }]);
        await goes("marketplace", "LOGIN");
        await both("d-back");
        note("d-journal-back", await journal(waiting), await journal("shop_waiting"));

        // Marketplace's store is another one: that account's stream blocks, with its other data gone, and the next
        // account's closure goes on.
        await granted(await signedIn("moved"));
        await shop("moved");
        await shop("next");
        await copy();
        await closed("moved", "next");
        const incarnation = async (value: string) => {
          for (const { marketplace } of sides)
            await marketplace.query("UPDATE event_configuration_store_identity SET incarnation=$1", [value]);
        };
        await incarnation("restored-elsewhere");
        await both("e-moved");
        note("e-blocked", await blocked());
        expect(await left("acc_moved", "shop_moved")).toEqual(["channels_ebay_seller_setup"]);
        await retry("e-still", "moved");
        await incarnation(store.incarnation);
        await retry("e-repaired", "moved");

        // A Connection whose credential is gone cannot be removed as it stands.
        await signedIn("stripped");
        await shop("stripped");
        const [credential] = await all(
          theirs.db,
          "DELETE FROM channels_connection_credentials c WHERE account_id='acc_stripped' RETURNING to_jsonb(c) AS row",
        );
        await copy();
        await closed("stripped");
        await both("f-stripped");
        note("f-blocked", await blocked());
        expect(await left("acc_stripped", "shop_stripped")).toEqual(["channels_ebay_seller_setup"]);
        await onBoth(
          "INSERT INTO channels_connection_credentials SELECT (jsonb_populate_record(NULL::channels_connection_credentials,$1::jsonb)).*",
          [JSON.stringify(credential!.row)],
        );
        await retry("f-repaired", "stripped");

        // More rows than one closure deletes: the passes after it go on from there. A pass looks at each table once,
        // so it must be allowed more statements than there are tables.
        await shop("large");
        await copy();
        await closed("large");
        const steps = [];
        do steps.push(await probe({ batchRows: 1, batches: 20 }));
        while (steps.at(-1) === "waits" && steps.length < 9);
        note("g-steps", ...steps, await pass());
        await parity("g-large");

        // An import that holds the account's lock is waited for, and what it wrote is deleted.
        await shop("importing");
        await copy();
        await closed("importing");
        let waited = "";
        const importing = withPgTransaction(ours.db, async (db) => {
          await db.query("INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id) VALUES ('acc_importing')");
          await put(db, "channel_order_history_files", {
            account_id: "acc_importing",
            attempt: randomUUID(),
            digest: "late",
          });
          const running = probe();
          for (let i = 0; i < 200 && !waited; i++) {
            const locked = await all(
              pools.auth,
              "SELECT 1 FROM pg_stat_activity WHERE usename='channel_account_closure_target_writer' AND wait_event_type='Lock'",
            );
            if (locked.length) waited = "waited";
            else await new Promise((resolve) => setTimeout(resolve, 25));
          }
          return { running };
        });
        note("h-importing", await (await importing).running, waited, await pass());
        await parity("h-importing");

        // Auth cannot be asked: the pairing stays until its grant has ended.
        await pair("paired", await shop("paired"));
        await copy();
        await closed("paired");
        await goes("auth", "NOLOGIN");
        note("i-away", await probe());
        const pairing = "SELECT state FROM channel_connector_pairings WHERE connection_id='shop_paired'";
        expect(await all(ours.db, pairing)).toEqual([{ state: "paired" }]);
        await goes("auth", "LOGIN");
        await both("i-back");
        expect(await all(ours.db, pairing)).toEqual([{ state: "closed" }]);

        // The incumbent takes the group over on the native side's databases, and gives it back.
        for (const id of ["handed", "back"]) {
          await signedIn(id);
          await shop(id);
        }
        await copy();
        await closed("handed");
        note("j-incumbent", await pass(ours), await pass());
        await parity("j-incumbent");
        await closed("back");
        await both("j-native");

        // Replay in place, and an operator's rebuild, find every closed account clear.
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        const recover = async (first?: string) => {
          const taken = first ? [first] : [];
          for (let i = 0; i < 12 && !settled.includes(taken.at(-1) ?? ""); i++)
            taken.push(await probe({ step: "recover" }));
          return taken.join();
        };
        await onBoth("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const replayed = await rows(ours.db);
        note("k-steps", await recover());
        await leased(theirs.control, "closure-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(theirs, source).group, ctx),
        );
        await parity("k-replayed");
        note("k-rebuild", await recover(await probe({ step: "rebuild" })));
        expect(await rows(ours.db)).toEqual(replayed);
        await both("k-after");

        // A stream of another kind throws, and holds nobody else's closure up.
        for (let i = 0; i < 2; i++) await said("identity.user-usr_z", "identity.account.closed");
        await shop("last");
        await copy();
        await closed("last");
        await both("l-foreign");
        note("l-blocked", await blocked());
        expect(ebay.asked()).toEqual([]);
      });
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      await ebay.close();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native pass answered, then the incumbent.
const RECEIPTS = [
  "a-empty=applied 0 0 | applied 0",
  "b-closed=applied 5 3 | applied 3",
  "c-again=applied 7 2 | applied 2",
  "d-away=waits | Account closure is waiting for a connection change: Channels Connection writer BLOCKED (connect ECONNREFUSED); retry after closure",
  "d-journal=registered closing blocked | registered closing blocked",
  "d-still-away=waits | Account closure is waiting for a connection change: Channels Connection writer BLOCKED (connect ECONNREFUSED); retry after closure",
  "d-back=applied 9 2 | applied 2",
  "d-journal-back=registered closing blocked receipt applied | registered closing blocked receipt applied",
  "e-moved=applied 11 2 | applied 2",
  "e-blocked=identity.account-acc_moved blocked",
  "e-still=still blocked | still-blocked",
  "e-repaired=resolved | resolved",
  "f-stripped=applied 12 1 | applied 1",
  "f-blocked=identity.account-acc_moved resolved,identity.account-acc_stripped blocked",
  "f-repaired=resolved | resolved",
  "g-steps=waits | waits | applied 13 1 | applied 1",
  "h-importing=applied 14 1 | waited | applied 1",
  "i-away=waits",
  "i-back=applied 15 1 | applied 1",
  "j-incumbent=applied 1 | applied 1",
  "j-native=applied 17 1 | applied 1",
  "k-steps=reset,completed",
  "k-rebuild=reset,completed",
  "k-after=applied 17 0 | applied 0",
  "l-foreign=applied 20 3 | applied 3",
  "l-blocked=identity.account-acc_moved resolved,identity.account-acc_stripped resolved,identity.user-usr_z blocked",
];
