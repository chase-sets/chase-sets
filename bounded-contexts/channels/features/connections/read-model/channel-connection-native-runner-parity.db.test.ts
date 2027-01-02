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
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as channels } from "../../../index";

const name = "channels_connection_runner_parity";
const identity = "channel-connection-projection";
const key = identity + ":channels:v1";
const leaseName = "projection-group:channels." + identity;
const eventTypes = ["activated", "connected", "disconnected", "paused", "resumed"].map(
  (type) => "channels.connection." + type,
);
const roles = [
  "channel_connection_source_reader",
  "channel_connection_target_writer",
  "channel_connection_lease_writer",
] as const;
const schemas = [
  "channel_connection_events",
  "channel_connection_native",
  "channel_connection_control",
  "channel_connection_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CHANNELS_CONNECTION_RUNNER_URL,
    marker = process.env.CHANNELS_CONNECTION_RUNNER_MARKER,
    binary = process.env.CHANNELS_CONNECTION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNELS_CONNECTION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channels_connection_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channels_connection_runner_parity$/u.test(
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
    throw new Error("invalid channels connection runner fixture");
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
          [name, "channels-connection-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(channels));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO channel_connection_source_reader",
  );
  // A pass writes the connection page; the reset truncates it and clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON channel_connections TO channel_connection_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO channel_connection_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO channel_connection_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO channel_connection_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO channel_connection_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Channels' own connection subscription from its handler set; the runner reads its source from a separate schema here so the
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
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}
async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the channel connection lease");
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
    await db.query("SELECT p.connection_id || ' ' || to_jsonb(p)::text AS page FROM channel_connections p ORDER BY 1")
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
  const dir = await mkdtemp(join(tmpdir(), "channel-connection-runner-"));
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
        if (!(await done)) throw new Error("channel connection runner exited without receipt");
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
  "replays stored channel connection facts natively with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing channel connection fixture");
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
      const context = {
        tenantId: "tnt_channel_connection_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const at = "2026-12-01T00:00:00.000Z";
      const stream = (id: string) => "channels.connection-" + id;
      const append = (type: string, id: string, data: Record<string, unknown>, streamId = stream(id)) =>
        appendTo(streamId, "channels.connection." + type, { connectionId: id, ...data } as JsonObject);
      const connected = (id: string, data: Record<string, unknown> = {}, streamId?: string) =>
        append(
          "connected",
          id,
          { accountId: "acc_1", providerKey: "tcgplayer", environment: "production", createdAt: at, ...data },
          streamId,
        );
      const binding = (storageLocationId: unknown, revision: unknown = 1) => ({ storageLocationId, revision });
      const activated = (id: string, data: Record<string, unknown> = {}, streamId?: string) =>
        append("activated", id, { credentialReference: "ref_" + id, bindings: [binding("loc_1")], ...data }, streamId);
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "channel-connection-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "channel-connection-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "channel-connection-incumbent", async (ctx) => {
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
      const page = async (id: string) => {
        const row = (await pages(native)).find((p) => p.startsWith(id + " "));
        return row === undefined ? undefined : (JSON.parse(row.slice(id.length + 1)) as Record<string, unknown>);
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // One connection through every status, one left active, one paused and
        // one still in setup.
        await connected("chn_a");
        await activated("chn_a", { bindings: [binding("loc_1", 3), binding("loc_2", 0)] });
        await append("paused", "chn_a", {});
        await append("resumed", "chn_a", {});
        await append("disconnected", "chn_a", {});
        await connected("chn_b", { providerKey: "manual-csv", environment: "sandbox" });
        await activated("chn_b", { credentialReference: null, bindings: [binding("loc_2", 9007199254740991)] });
        await connected("chn_c");
        await activated("chn_c");
        await append("paused", "chn_c", {});
        // `created_at` keeps its text; its instant is PostgreSQL's reading.
        await connected("chn_d", { createdAt: "2026-12-02T02:00:00.123456789+02:00" });
        await connected("chn_e", { createdAt: "2026-12-02T24:00:00Z" });
        // The longest accepted identifiers.
        const long = "\u{1f600}".repeat(128);
        await connected(long, { accountId: long, providerKey: "a".repeat(64) }, stream("long"));
        await activated(long, { credentialReference: "\u{1f600}".repeat(512) }, stream("long"));
        // The version guards: the same connection on another stream at a lower
        // version is passed over.
        await connected("chn_b", { accountId: "acc_other" }, stream("other"));
        await append("disconnected", "chn_c", {}, stream("other"));
        // A status for an unknown connection writes nothing.
        await append("paused", "chn_unknown", {});
        // A fact outside the prefix and another type are passed over.
        await connected("chn_z", {}, "channel.connection-chn_z");
        await appendTo(stream("chn_b"), "channels.connection.renamed", { at } as JsonObject);
        note("a", await probe());
        await ts("a");
        await parity();
        expect(await page("chn_a")).toMatchObject({
          status: "disconnected",
          credential_reference: null,
          bindings: [],
          last_stream_version: 5,
        });
        expect(await page("chn_b")).toMatchObject({
          account_id: "acc_1",
          provider_key: "manual-csv",
          environment: "sandbox",
          status: "active",
          credential_reference: null,
          bindings: [{ storageLocationId: "loc_2", revision: 9007199254740991 }],
        });
        expect(await page("chn_c")).toMatchObject({ status: "paused", credential_reference: "ref_chn_c" });
        expect(await page("chn_d")).toMatchObject({
          status: "pending-setup",
          created_at: "2026-12-02T02:00:00.123456789+02:00",
        });
        expect(await page("chn_e")).toMatchObject({ created_at: "2026-12-02T24:00:00Z" });
        expect(await page(long)).toMatchObject({ status: "active", account_id: long });
        for (const id of ["chn_unknown", "chn_z"]) expect(await page(id)).toBeUndefined();
        console.info("a: every statement, its binds, the version guards and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await append("resumed", "chn_c", {});
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "channel-connection-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await append("paused", "chn_b", {});
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "channel-connection-native" });
        await ts("b");
        await parity();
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

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO channel_connections (connection_id,account_id,provider_key,environment,status,created_at,created_at_instant,projection_updated_at,last_stream_version) VALUES ('stray','acc_1','ebay','sandbox','active','now',now(),now(),1)",
          );
        }
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await page("stray")).toBeUndefined();
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await pages(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await pages(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate (the incumbent would reset that table's group with it), and
        // the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE channel_connection_dependent (id text REFERENCES channel_connections (connection_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await pages(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE channel_connection_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The incumbent's codec throws on each of these, which quarantines its
        // stream on both sides. The native plan must refuse exactly the same.
        const refusals: [string, () => Promise<number>][] = [
          ["extra", () => connected("p_extra", { status: "active" })],
          ["missing", () => connected("p_missing", { accountId: undefined })],
          ["null", () => connected("p_null", { providerKey: null })],
          ["number", () => connected("p_number", { accountId: 7 })],
          ["empty", () => connected("p_empty", { accountId: "" })],
          ["long", () => connected("p_long", { accountId: "a".repeat(129) })],
          ["key", () => connected("p_key", { providerKey: "Not_Kebab" })],
          ["key-long", () => connected("p_key-long", { providerKey: "a".repeat(65) })],
          ["environment", () => connected("p_environment", { environment: "preview" })],
          ["zoneless", () => connected("p_zoneless", { createdAt: "2026-12-01T00:00:00" })],
          ["month", () => connected("p_month", { createdAt: "2026-13-01T00:00:00Z" })],
          ["midnight", () => connected("p_midnight", { createdAt: "2026-12-01T24:00:00.0001Z" })],
          ["offset", () => connected("p_offset", { createdAt: "2026-12-01T00:00:00+24:00" })],
          ["reference", () => activated("p_reference", { credentialReference: undefined })],
          ["secret", () => activated("p_secret", { credentialReference: "my-API_Key" })],
          ["trim", () => activated("p_trim", { credentialReference: "ref\u00a0" })],
          ["control", () => activated("p_control", { credentialReference: "a\u007fb" })],
          ["unbound", () => activated("p_unbound", { bindings: [] })],
          ["twice", () => activated("p_twice", { bindings: [binding("loc_1"), binding("loc_1", 2)] })],
          ["fraction", () => activated("p_fraction", { bindings: [binding("loc_1", 1.5)] })],
          ["unsafe", () => activated("p_unsafe", { bindings: [binding("loc_1", 9007199254740992)] })],
          ["text", () => activated("p_text", { bindings: [binding("loc_1", "1")] })],
          ["object", () => activated("p_object", { bindings: { loc_1: 1 } })],
          [
            "many",
            () => activated("p_many", { bindings: Array.from({ length: 201 }, (_, i) => binding("loc_" + String(i))) }),
          ],
          ["status-extra", () => append("paused", "p_status-extra", { reason: "seller" })],
          ["status-id", () => append("resumed", "p_status-id", { connectionId: undefined })],
        ];
        for (const [, write] of refusals) await write();
        // PostgreSQL refuses these times, which the codec accepts.
        await connected("q_day", { createdAt: "2026-02-31T00:00:00Z" });
        await connected("q_offset", { createdAt: "2026-12-01T00:00:00+23:59" });
        await connected("q_year", { createdAt: "0000-01-01T00:00:00Z" });
        // A later fact on a blocked stream is deferred while others move.
        await append("paused", "q_day", {});
        await connected("chn_f");
        // Accepted at the codec's edges, and unlike the refusals above.
        await activated("chn_f", {
          credentialReference: "pa\u017f\u017fword api key",
          bindings: Array.from({ length: 200 }, (_, i) => binding("loc_" + String(i), i)),
        });
        note("d", await probe());
        await ts("d");
        await parity();
        const blocked = (await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count]);
        expect(blocked).toEqual(
          [
            ...refusals.map(([name]) => [stream("p_" + name), 0]),
            [stream("q_day"), 1],
            [stream("q_offset"), 0],
            [stream("q_year"), 0],
          ].sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
        );
        expect(await page("chn_f")).toMatchObject({
          status: "active",
          credential_reference: "pa\u017f\u017fword api key",
        });
        note("d-blocked", String(blocked.length));
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("p_secret") }));
        note("d-retry-rejected", await probe({ retry: stream("q_day") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        for (const id of ["p_secret", "q_day"]) {
          note(
            "d-retry-incumbent",
            await recorded.ran(`d-retry ${id}`, () =>
              leased(otherControl, "channel-connection-incumbent", async (ctx) =>
                String((await incumbent(inc, source).runner.retryBlockedStream(stream(id), ctx)).state),
              ),
            ),
          );
        }
        await parity();
        console.info("d: codec throws and PostgreSQL rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both truncate, replay
        // every other stream and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify([await generation(native), await generation(inc)]));
        await parity();
        console.info("e: truncate and replay with blocked streams");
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

const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 19 17",
  "b-incumbent=1",
  "b-native=applied 21 1",
  "r=applied 21 19",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 21 0",
  "g-steps=reset,completed",
  "g-after=applied 21 0",
  "h-rebuild=recovery stalled",
  "d=applied 53 32",
  "d-blocked=29",
  "d-retry=still blocked",
  "d-retry-rejected=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "d-retry-incumbent=still-blocked",
  "e-steps=reset,recovery stalled",
  "e-incumbent=Projection group 'channels.channel-connection-projection' cannot complete rebuild with blocked streams.",
  'e-generation=[{"state":"rebuilding","rebuilding":true,"projection_revision":1},{"state":"rebuilding","rebuilding":true,"projection_revision":1}]',
];
