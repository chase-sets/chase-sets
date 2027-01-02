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
  localProjectionCheckpointKey,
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
import {
  fixedEventIdentity,
  openRecordedIncumbent,
} from "@chase-sets/event-core-postgres/recorded-incumbent.test-support";
import type { IsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";
import { ebaySellerSetupReconciliationMigrations } from "./setup-reconciliation-schema";

const name = "channels_ebay_setup_runner_parity";
const identity = "ebay-seller-setup-reconciliation";
const key = identity + ":channels:v1";
const leaseName = "projection-group:channels." + identity;
const eventTypes = [
  "channels.connection.activated",
  "channels.connection.disconnected",
  "channels.ebay-seller-setup.selected",
];
const roles = [
  "channel_ebay_setup_source_reader",
  "channel_ebay_setup_target_writer",
  "channel_ebay_setup_lease_writer",
] as const;
const schemas = [
  "channel_ebay_setup_events",
  "channel_ebay_setup_native",
  "channel_ebay_setup_control",
  "channel_ebay_setup_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CHANNELS_EBAY_SETUP_RUNNER_URL,
    marker = process.env.CHANNELS_EBAY_SETUP_RUNNER_MARKER,
    binary = process.env.CHANNELS_EBAY_SETUP_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_EBAY_SETUP_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_ebay_setup_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_ebay_setup_runner_parity$/u.test(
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
    throw new Error("invalid channels ebay setup runner fixture");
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
          [name, "channels-ebay-setup-runner-parity:" + marker, roles, major],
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
  // The handlers join a connection's history from their own target's event
  // store. Here that is the source schema's, so both sides read one history.
  for (const target of [native, inc]) {
    await target.query(composeModuleSchemaSql(channels));
    for (const statement of ebaySellerSetupReconciliationMigrations.flatMap((migration) => migration.statements))
      await target.query(statement);
    await target.query(`DROP TABLE event_store_events, event_store_streams CASCADE;
      CREATE VIEW event_store_events AS SELECT * FROM channel_ebay_setup_events.event_store_events;
      CREATE VIEW event_store_streams AS SELECT * FROM channel_ebay_setup_events.event_store_streams`);
  }
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO channel_ebay_setup_source_reader",
  );
  // A pass locks a connection's stream, which needs UPDATE, and writes the
  // group's tables. The replay-only reset clears only the subscription's
  // ledger, checkpoint and marker.
  await native.query(`GRANT SELECT ON event_store_events TO channel_ebay_setup_target_writer;
        GRANT SELECT,UPDATE ON event_store_streams TO channel_ebay_setup_target_writer;
        GRANT SELECT,INSERT,UPDATE ON channels_ebay_setup_lifecycle,channels_ebay_setup_cycles TO channel_ebay_setup_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO channel_ebay_setup_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO channel_ebay_setup_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO channel_ebay_setup_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO channel_ebay_setup_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Channels' own setup subscription from its handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  // Construction only stores the sale recorder; this projection never calls it.
  const services = channels.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: (() => {
      throw new Error("unused sale recorder");
    }) as never,
  });
  const sets = channels.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("channels", target, source, {
    subscriptionName: "channels." + identity,
    handlerKind: "projection",
    sourceContextName: "channels",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["channels."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("channels", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (channels.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "channels",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...channels, eventSubscriptions: [], buildProjectionGroups: () => groups },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
  return { runner, group: group! };
}
async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the ebay setup lease");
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
    [key, identity],
  );
  return rows[0];
}
// Where the checkpoint and its recovery marker stand, and the group's generation.
async function reached(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription' ORDER BY 1`,
  );
  return { checkpoints: rows, generation: await generation(db) };
}
// Every column as the server's JSON text, so numeric scale, jsonb rendering
// and timestamptz normalization are the stored ones.
async function pages(db: PgQueryable) {
  return (
    await db.query(`SELECT 'lifecycle ' || l.connection_id || ' ' || to_jsonb(l)::text AS page FROM channels_ebay_setup_lifecycle l
        UNION ALL SELECT 'cycle ' || c.connection_id || '@' || c.setup_generation || ' ' || to_jsonb(c)::text FROM channels_ebay_setup_cycles c ORDER BY 1`)
  ).rows.map((row) => String(row.page));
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
      [identity],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "channel-ebay-setup-runner-"));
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
        if (!(await done)) throw new Error("ebay setup runner exited without receipt");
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
  "replays stored eBay setup facts natively with the incumbent's cycles, ledger, quarantine, replay-only reset and handback",
  async () => {
    if (!config) throw new Error("missing ebay setup fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl } = fixture;
      const recorded = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        native,
        incumbent: fixture.inc,
      });
      const inc = recorded.pool;
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const append = async (
        streamId: string,
        eventType: string,
        payload: unknown,
        { occurredAt = "2026-12-01T00:00:00.000Z", account = "acc_1" }: { occurredAt?: string; account?: string } = {},
      ) => {
        await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: {
            tenantId: "tnt_ebay_setup_fixture",
            audit: { performedByUserId: "usr_audit", forAccountId: account },
          } as EventStoreContext,
          events: [{ eventType, payload: payload as JsonObject, occurredAt: occurredAt as IsoUtcTimestamp }],
        });
      };
      type Options = { occurredAt?: string; account?: string };
      const fingerprint = "v1:" + "0a".repeat(32);
      const stream = (id: string) => "channels.connection-" + id;
      const selections = (id: string) => "channels.ebay-seller-setup-" + id;
      const connected = (id: string, data: Record<string, unknown> = {}, options?: Options) =>
        append(
          stream(id),
          "channels.connection.connected",
          {
            connectionId: id,
            accountId: "acc_1",
            providerKey: "ebay",
            environment: "sandbox",
            createdAt: "2026-12-01T00:00:00.000Z",
            ...data,
          },
          options,
        );
      const activated = (id: string, options?: Options, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        append(
          streamId,
          "channels.connection.activated",
          {
            connectionId: id,
            credentialReference: "ref_" + id,
            bindings: [{ storageLocationId: "loc_1", revision: 1 }],
            ...data,
          },
          options,
        );
      const disconnected = (id: string, data: Record<string, unknown> = {}, streamId = stream(id)) =>
        append(streamId, "channels.connection.disconnected", { connectionId: id, ...data });
      const policy = (policyType: string) => ({
        policyType,
        policyId: "pol_" + policyType,
        materialFingerprint: fingerprint,
      });
      const location = (merchantLocationKey: unknown) => ({
        storageLocationId: "loc_1",
        merchantLocationKey,
        materialFingerprint: fingerprint,
      });
      const selected = (
        id: string,
        setupGeneration: unknown,
        options?: Options,
        data: Record<string, unknown> = {},
        streamId = selections(id),
      ) =>
        append(
          streamId,
          "channels.ebay-seller-setup.selected",
          {
            connectionId: id,
            setupGeneration,
            policies: ["fulfillment", "payment", "return"].map(policy),
            locationPairs: [location("key_1")],
            ...data,
          },
          options,
        );
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "ebay-setup-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "ebay-setup-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "ebay-setup-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
      async function parity() {
        expect(await pages(native)).toEqual(await pages(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        expect(await reached(native)).toEqual(await reached(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const page = async (key: string) => {
        const row = (await pages(native)).find((p) => p.startsWith(key + " "));
        return row === undefined ? undefined : (JSON.parse(row.slice(key.length + 1)) as Record<string, unknown>);
      };
      const lifecycle = (id: string) => page("lifecycle " + id);
      const cycle = (id: string, generation: number) => page("cycle " + id + "@" + String(generation));

      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // Selected, then activated: due a day after the later of the two.
        await connected("chn_a");
        await selected("chn_a", 1, { occurredAt: "2026-12-03T00:00:00.000Z" });
        await activated("chn_a", { occurredAt: "2026-12-02T00:00:00.000Z" });
        // Activated, then selected twice: the first cycle is retired.
        await connected("chn_b");
        await activated("chn_b", { occurredAt: "2026-12-02T00:00:00.000Z" });
        await selected("chn_b", 1, { occurredAt: "2026-12-01T12:00:00.000Z" });
        await selected("chn_b", 2, { occurredAt: "2026-12-04T12:00:00.123Z" });
        // Selected twice before activation: only the second is armed.
        await connected("chn_c");
        await selected("chn_c", 1);
        await selected("chn_c", 2);
        await activated("chn_c", { occurredAt: "2026-12-05T00:00:00.000Z" });
        // The first activation anchors, cut to the milliseconds a Date holds.
        await connected("chn_d");
        await activated("chn_d", { occurredAt: "2026-12-06T00:00:00.570999Z" });
        await activated("chn_d", { occurredAt: "2026-12-07T00:00:00.000Z" });
        await selected("chn_d", 1);
        // Each fact reads the connection as it is now, so one that has ended
        // opens nothing but retired cycles.
        await connected("chn_e");
        await activated("chn_e");
        await selected("chn_e", 1);
        await disconnected("chn_e");
        // Still in setup, with nothing due.
        await connected("chn_f");
        await selected("chn_f", 1);
        // Not eBay's, another account's, never connected, and streams whose
        // first fact is another type or another connection's.
        await connected("no_provider", { providerKey: "tcgplayer" });
        await connected("no_account", {}, { account: "acc_2" });
        await append(stream("no_opening"), "channels.connection.renamed", {});
        await append(stream("no_name"), "channels.connection.connected", {
          connectionId: "chn_a",
          accountId: "acc_1",
          providerKey: "ebay",
          environment: "sandbox",
          createdAt: "2026-12-01T00:00:00.000Z",
        });
        for (const id of ["no_provider", "no_account", "no_opening", "no_name"]) await activated(id);
        for (const id of ["no_provider", "no_account", "no_opening", "no_name", "no_stream"]) await selected(id, 1);
        // Facts on a stream they do not name, and a generation that is not its
        // stream's version.
        await connected("chn_g");
        await selected("chn_g", 1, undefined, {}, selections("other"));
        await selected("chn_g", 2);
        await activated("chn_g", undefined, {}, stream("chn_g") + "-other");
        await disconnected("chn_a", {}, stream("chn_a") + "-other");
        // A fact outside the prefix.
        await disconnected("chn_a", {}, "channel.connection-chn_a");
        note("a", await probe());
        await ts("a");
        await parity();
        expect(await cycle("chn_a", 1)).toEqual({
          connection_id: "chn_a",
          setup_generation: 1,
          account_id: "acc_1",
          selected_at: "2026-12-03T00:00:00+00:00",
          policy_revision: "fallback",
          schedule_generation: 1,
          attempt: 0,
          due_at: "2026-12-04T00:00:00+00:00",
          lease_id: null,
          lease_until: null,
          retired: false,
          eligibility: null,
        });
        expect(await cycle("chn_b", 1)).toMatchObject({ retired: true, due_at: null });
        expect(await cycle("chn_b", 2)).toMatchObject({ retired: false, due_at: "2026-12-05T12:00:00.123+00:00" });
        expect(await cycle("chn_c", 1)).toMatchObject({ retired: true, due_at: null });
        expect(await cycle("chn_c", 2)).toMatchObject({ retired: false, due_at: "2026-12-06T00:00:00+00:00" });
        expect(await lifecycle("chn_d")).toMatchObject({ first_activated_at: "2026-12-06T00:00:00.57+00:00" });
        expect(await cycle("chn_d", 1)).toMatchObject({ due_at: "2026-12-07T00:00:00.57+00:00" });
        expect(await lifecycle("chn_e")).toMatchObject({ disconnected: true });
        expect(await cycle("chn_e", 1)).toMatchObject({ retired: true, due_at: null });
        expect(await lifecycle("chn_f")).toMatchObject({ first_activated_at: null, disconnected: false });
        expect(await cycle("chn_f", 1)).toMatchObject({ retired: false, due_at: null });
        for (const id of ["no_provider", "no_account", "no_opening", "no_name", "no_stream", "chn_g"])
          expect(await lifecycle(id)).toBeUndefined();
        console.info("a: selection and activation in either order, reselection, ended and foreign connections");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await activated("chn_f", { occurredAt: "2026-12-08T00:00:00.000Z" });
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "ebay-setup-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await disconnected("chn_c");
        await selected("chn_b", 3, { occurredAt: "2026-12-09T00:00:00.000Z" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "channel-ebay-setup-native" });
        await ts("b");
        await parity();
        expect(await cycle("chn_f", 1)).toMatchObject({ due_at: "2026-12-09T00:00:00+00:00" });
        expect(await cycle("chn_c", 2)).toMatchObject({ retired: true, due_at: null });
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await pages(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await pages(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A claimed cycle, a settled one and one the tables lost, before a lost
        // recovery marker. The replay keeps the claim, arms the settled cycle
        // again and opens the lost generation retired, as the incumbent's does.
        const claims = async () => {
          for (const db of [native, inc]) {
            await db.query(`UPDATE channels_ebay_setup_cycles SET attempt=2,lease_id='00000000-0000-4000-8000-000000000001',
              lease_until='2026-12-20T00:00:00Z',eligibility='{"eligible":true}' WHERE connection_id='chn_b' AND setup_generation=3`);
            await db.query(
              "UPDATE channels_ebay_setup_cycles SET due_at=NULL,schedule_generation=4 WHERE connection_id='chn_a'",
            );
            await db.query("DELETE FROM channels_ebay_setup_cycles WHERE connection_id='chn_b' AND setup_generation=1");
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          }
        };
        await claims();
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await cycle("chn_b", 3)).toMatchObject({
          attempt: 2,
          lease_until: "2026-12-20T00:00:00+00:00",
          eligibility: { eligible: true },
        });
        expect(await cycle("chn_b", 1)).toMatchObject({ retired: true, due_at: null });
        expect(await cycle("chn_a", 1)).toMatchObject({ due_at: "2026-12-04T00:00:00+00:00", schedule_generation: 4 });
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());

        // An operator's rebuild replays even a current group over its rows.
        const kept = await pages(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pages(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("f, g: replay over kept claims, and an operator rebuild");

        // The connection's writer holds its stream: the pass gives up and
        // leaves the fact for the next one.
        await activated("chn_g", { occurredAt: "2026-12-10T00:00:00.000Z" });
        const writer = await source.connect();
        try {
          await writer.query("BEGIN");
          await writer.query("SELECT 1 FROM event_store_streams WHERE stream_id=$1 FOR UPDATE", [stream("chn_g")]);
          note("h-held", await probe());
          await writer.query("ROLLBACK");
        } finally {
          writer.release();
        }
        expect((await quarantineDetail(native)).blocked).toEqual([]);
        expect(await lifecycle("chn_g")).toBeUndefined();
        note("h-free", await probe());
        await ts("h-free");
        await parity();
        expect(await lifecycle("chn_g")).toMatchObject({ first_activated_at: "2026-12-10T00:00:00+00:00" });
        console.info("h: a held connection stream");

        // The incumbent's codecs throw on each of these, which quarantines its
        // stream on both sides. The native plan must refuse exactly the same.
        const refusals: [string, (id: string) => Promise<void>][] = [
          ["s_extra", (id) => selected(id, 1, undefined, { at: null })],
          ["s_missing", (id) => selected(id, 1, undefined, { policies: undefined })],
          ["s_zero", (id) => selected(id, 0)],
          ["s_text", (id) => selected(id, "1")],
          ["s_unsafe", (id) => selected(id, 9007199254740992)],
          ["s_policies", (id) => selected(id, 1, undefined, { policies: ["payment", "return"].map(policy) })],
          ["s_twice", (id) => selected(id, 1, undefined, { policies: ["payment", "return", "return"].map(policy) })],
          ["s_type", (id) => selected(id, 1, undefined, { policies: ["payment", "return", "shipping"].map(policy) })],
          ["s_none", (id) => selected(id, 1, undefined, { locationPairs: [] })],
          ["s_pair", (id) => selected(id, 1, undefined, { locationPairs: [location("a"), location("a")] })],
          ["s_null", (id) => selected(id, 1, undefined, { locationPairs: [location(null)] })],
          ["s_control", (id) => selected(id, 1, undefined, { locationPairs: [location("a\u001f")] })],
          ["s_long", (id) => selected(id, 1, undefined, { locationPairs: [location("a".repeat(257))] })],
          [
            "s_many",
            (id) =>
              selected(id, 1, undefined, {
                locationPairs: Array.from({ length: 201 }, (_, i) => location(String(i))),
              }),
          ],
          [
            "s_print",
            (id) =>
              selected(id, 1, undefined, {
                locationPairs: [{ ...location("a"), materialFingerprint: fingerprint.toUpperCase() }],
              }),
          ],
          ["c_bindings", (id) => activated(id, undefined, { bindings: [] })],
          ["c_reference", (id) => activated(id, undefined, { credentialReference: undefined })],
          ["c_reason", (id) => disconnected(id, { reason: "seller" })],
        ];
        for (const [id, write] of refusals) await write(id);
        const refused = refusals.map(([id]) => (id.startsWith("s_") ? selections(id) : stream(id)));
        // The connection's opening fact is refused while a later fact joins it,
        // which quarantines the later fact's stream and defers the next.
        await connected("q_opening", { environment: "preview" });
        await selected("q_opening", 1);
        await selected("q_opening", 2);
        refused.push(selections("q_opening"));
        // Accepted at the codec's edges, and unlike the refusals above.
        await connected("chn_h");
        await selected("chn_h", 1, undefined, {
          policies: ["return", "fulfillment", "payment"].map((type) => ({
            ...policy(type),
            policyId: "\u{1f600}".repeat(128),
          })),
          locationPairs: Array.from({ length: 200 }, (_, i) => location("\u007f" + String(i))),
        });
        note("d", await probe());
        await ts("d");
        await parity();
        expect(await cycle("chn_h", 1)).toMatchObject({ retired: false });
        expect((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])).toEqual(
          refused.map((id) => [id, id === selections("q_opening") ? 1 : 0]).sort(([a], [b]) => (a! < b! ? -1 : 1)),
        );
        note("d-blocked", String(refused.length));

        // An operator's retry on each side: still refused, then the opening
        // fact is repaired and both facts apply.
        const retry = async (label: string, streamId: string) => {
          note(label, await probe({ retry: streamId }));
          const retried = await recorded.ran(label, () =>
            leased(otherControl, "ebay-setup-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(streamId, ctx)).state),
            ),
          );
          note(label + "-incumbent", retried);
          await parity();
        };
        await retry("d-retry", selections("s_zero"));
        await retry("d-retry-opening", selections("q_opening"));
        await source.query(
          `UPDATE event_store_events SET payload=jsonb_set(payload,'{environment}','"sandbox"') WHERE stream_id=$1`,
          [stream("q_opening")],
        );
        await retry("d-repaired", selections("q_opening"));
        expect(await cycle("q_opening", 1)).toMatchObject({ retired: true });
        expect(await cycle("q_opening", 2)).toMatchObject({ retired: false });
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        console.info("d: codec throws quarantine the same streams; retries and a repair match");

        // A lost recovery marker with blocked streams: both replay every other
        // stream over the kept rows and complete no rebuild.
        await claims();
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        await parity();
        console.info("e: replay with blocked streams");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      // Without TypeScript nothing is handed to it.
      const expected = RECEIPTS.filter((receipt) => !(recorded.alone && receipt.startsWith("b-incumbent=")));
      expect(receipts).toEqual(expected);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS: string[] = [
  "empty=applied 0 0",
  "a=applied 40 28",
  "b-incumbent=1",
  "b-native=applied 43 2",
  "r=applied 43 31",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 43 0",
  "g-steps=reset,completed",
  "g-after=applied 43 0",
  "h-held=page refused",
  "h-free=applied 44 1",
  "d=applied 67 21",
  "d-blocked=19",
  "d-retry=still blocked",
  "d-retry-incumbent=still-blocked",
  "d-retry-opening=still blocked",
  "d-retry-opening-incumbent=still-blocked",
  "d-repaired=resolved",
  "d-repaired-incumbent=resolved",
  "d-retry-none=already resolved",
  "e-steps=reset,recovery stalled",
  "e-incumbent=Projection group 'channels.ebay-seller-setup-reconciliation' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
];
