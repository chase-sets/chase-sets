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
import { module as channelsModule } from "../../../index";

const name = "channel_evidence_erasure_runner_parity";
const projection = "channel-seller-market-evidence-erasure";
const key = projection + ":identity:v1";
const leaseName = "projection-group:channels." + projection;
const eventTypes = ["identity.account.closed"];
const roles = [
  "channel_evidence_erasure_source_reader",
  "channel_evidence_erasure_target_writer",
  "channel_evidence_erasure_lease_writer",
] as const;
const schemas = [
  "channel_evidence_erasure_events",
  "channel_evidence_erasure_native",
  "channel_evidence_erasure_control",
  "channel_evidence_erasure_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.CHANNEL_EVIDENCE_ERASURE_RUNNER_URL,
    marker = process.env.CHANNEL_EVIDENCE_ERASURE_RUNNER_MARKER,
    binary = process.env.CHANNEL_EVIDENCE_ERASURE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.CHANNEL_EVIDENCE_ERASURE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/channel_evidence_erasure_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/channel_evidence_erasure_runner_parity$/u.test(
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
    throw new Error("invalid channel market evidence erasure runner fixture");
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
          [name, "channel-evidence-erasure-runner-parity:" + marker, roles, major],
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
  // Channels' full schema: the five tables a closure writes are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(channelsModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO channel_evidence_erasure_source_reader",
  );
  // What a closure needs and no more. Replay-only recovery truncates nothing;
  // the reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON channel_tcgplayer_seller_binding_accounts TO channel_evidence_erasure_target_writer;
        GRANT SELECT,UPDATE ON channel_order_history_scans TO channel_evidence_erasure_target_writer;
        GRANT SELECT,DELETE ON channel_seller_market_evidence_requests,channel_seller_market_evidence_subjects,channel_tcgplayer_seller_bindings TO channel_evidence_erasure_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO channel_evidence_erasure_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO channel_evidence_erasure_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO channel_evidence_erasure_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO channel_evidence_erasure_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds the reaction from Channels' manifest; the runner reads its
// source from a separate schema here so the native side can hold a read-only
// source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  // Construction only stores the sale recorder; this reaction never calls it.
  const services = channelsModule.createServices(createProjectionAwarePool(target), {
    channelSaleRecorder: (() => {
      throw new Error("unused sale recorder");
    }) as never,
  });
  const matches = channelsModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "channels.channel-seller-market-evidence-erasure",
    handlerKind: "reaction",
    sourceContextName: "identity",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("channels", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 1 });
  const groups = (channelsModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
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
  if (!result.acquired) throw new Error("incumbent could not acquire the channel market evidence erasure lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='identity' AND subscription_version=1`,
    [key, projection],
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
const tables = [
  "channel_tcgplayer_seller_binding_accounts",
  "channel_seller_market_evidence_requests",
  "channel_seller_market_evidence_subjects",
  "channel_order_history_scans",
  "channel_tcgplayer_seller_bindings",
] as const;
// Every column of every table a closure writes.
async function rows(db: PgQueryable) {
  const found: Record<string, unknown[]> = {};
  for (const table of tables)
    found[table] = (
      await db.query<{ row: unknown }>(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)
    ).rows.map(({ row }) => row);
  return found;
}
// Which accounts still have what.
async function held(db: PgQueryable) {
  return (
    await db.query<{ held: string }>(
      `SELECT a.account_id||':'||(CASE WHEN a.closed_at IS NULL THEN 'open' ELSE 'closed' END)
          ||' requests='||(SELECT count(*) FROM channel_seller_market_evidence_requests r WHERE r.account_id=a.account_id)
          ||' subjects='||(SELECT count(*) FROM channel_seller_market_evidence_subjects s WHERE s.account_id=a.account_id)
          ||' scans='||(SELECT count(*) FROM channel_order_history_scans h WHERE h.account_id=a.account_id)
          ||' sellers='||(SELECT count(h.seller) FROM channel_order_history_scans h WHERE h.account_id=a.account_id)
          ||' bindings='||(SELECT count(*) FROM channel_tcgplayer_seller_bindings b WHERE b.account_id=a.account_id) AS held
        FROM channel_tcgplayer_seller_binding_accounts a ORDER BY a.account_id`,
    )
  ).rows.map((row) => row.held);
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
      [projection],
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
  const dir = await mkdtemp(join(tmpdir(), "channel-evidence-erasure-runner-"));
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
        if (!(await done)) throw new Error("channel market evidence erasure runner exited without receipt");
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
  "erases a closed account's market evidence natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing channel market evidence erasure fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href, watch: config.url.href });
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
        tenantId: "tnt_channel_evidence_erasure_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      const stream = (id: string) => "identity.account-acc_" + id;
      async function appendTo(streamId: string, type: string, payload: JsonObject) {
        await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType: type, payload }],
        });
      }
      const closed = (id: string, streamId = stream(id)) =>
        appendTo(streamId, "identity.account.closed", { reason: "seller-requested", reference: null });
      const seed = "2026-12-01T00:00:00.000Z";
      // What one connection of an account holds: an issued request, its
      // pseudonym, a scan with the seller an earlier release left, a binding.
      async function connected(db: PgQueryable, id: string, connection: string) {
        const digest = connection.replace(/[^0-9a-f]/gu, "").padEnd(64, "0");
        const uuid = `${digest.slice(0, 8)}-0000-4000-8000-000000000000`;
        await db.query(
          `INSERT INTO channel_seller_market_evidence_requests
             (request_id,connection_id,account_id,pairing_id,grant_id,request,catalog_items,currency_code,issued_at,expires_at)
           VALUES ($1::uuid,$2,$3,'pair','grant','{}','{}','USD',$4,$4)`,
          [uuid, connection, "acc_" + id, seed],
        );
        await db.query(
          "INSERT INTO channel_seller_market_evidence_subjects (connection_id,account_id,subject,created_at) VALUES ($1,$2,$3::uuid,$4)",
          [connection, "acc_" + id, uuid, seed],
        );
        await db.query(
          "INSERT INTO channel_order_history_scans (connection_id,account_id,scan_id,seller,status,due_at,last_attempt) VALUES ($1,$2,$3::uuid,$4,'sampled',$5,$5)",
          [connection, "acc_" + id, uuid, digest, seed],
        );
        await db.query(
          "INSERT INTO channel_tcgplayer_seller_bindings (connection_id,account_id,seller_digest,bound_at) VALUES ($1,$2,$3,$4)",
          [connection, "acc_" + id, digest, seed],
        );
      }
      const known = (db: PgQueryable, id: string, closedAt: string | null = null) =>
        db.query("INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id,closed_at) VALUES ($1,$2)", [
          "acc_" + id,
          closedAt,
        ]);
      const both = async (work: (db: PgQueryable) => Promise<unknown>) => {
        for (const db of [native, inc]) await work(db);
      };
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "channel-evidence-erasure-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "channel-evidence-erasure-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "channel-evidence-erasure-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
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
        for (let i = 0; i < 12 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // a holds evidence on two connections and b on one; b stays open. c
        // holds evidence without an account row, d was never seen and e closed
        // before. a is closed twice. Other Identity facts pass by.
        await both(async (db) => {
          for (const id of ["a", "b"]) await known(db, id);
          await known(db, "e", "2026-11-01T00:00:00.000Z");
          await connected(db, "a", "con_1a");
          await connected(db, "a", "con_2a");
          await connected(db, "b", "con_1b");
          await connected(db, "c", "con_1c");
          await connected(db, "e", "con_1e");
        });
        for (const id of ["a", "c", "d", "e", "a"]) await closed(id);
        await appendTo(stream("b"), "identity.account.suspended", { reason: "payment-risk", reference: null });
        await appendTo("identity.user-usr_b", "identity.user.created", { userId: "usr_b" });
        note("a", await probe());
        await ts("a");
        await parity();
        expect(await held(native)).toEqual([
          "acc_a:closed requests=0 subjects=0 scans=2 sellers=0 bindings=0",
          "acc_b:open requests=1 subjects=1 scans=1 sellers=1 bindings=1",
          "acc_c:closed requests=0 subjects=0 scans=1 sellers=0 bindings=0",
          "acc_d:closed requests=0 subjects=0 scans=0 sellers=0 bindings=0",
          "acc_e:closed requests=0 subjects=0 scans=1 sellers=0 bindings=0",
        ]);
        // Each closure is recorded at its first fact's time in milliseconds,
        // and an earlier one is kept.
        const closings = await native.query<{ account_id: string; at: string }>(
          "SELECT account_id,closed_at::text AS at FROM channel_tcgplayer_seller_binding_accounts WHERE closed_at IS NOT NULL ORDER BY account_id",
        );
        const firsts = await source.query<{ account_id: string; at: string }>(
          `SELECT replace(stream_id,'identity.account-','') AS account_id,date_trunc('milliseconds',min(recorded_at))::text AS at
            FROM event_store_events WHERE event_type='identity.account.closed' AND stream_id<>$1 GROUP BY 1 ORDER BY 1`,
          [stream("e")],
        );
        expect(closings.rows.filter((row) => row.account_id !== "acc_e")).toEqual(firsts.rows);
        expect(closings.rows.at(-1)!.at).toContain("2026-11-01");
        console.info("a: closed accounts erased, an open one kept, and the type filter");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await both((db) => connected(db, "f", "con_1f"));
        await both((db) => connected(db, "1", "con_11"));
        await closed("f");
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "channel-evidence-erasure-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await closed("1");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "channel-evidence-erasure-native" });
        await ts("b");
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = await rows(native);
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        note("r", await probe());
        await ts("r");
        await parity();
        expect(await rows(native)).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A request issued under the account's lock while the closure runs:
        // the closure waits for it to commit, then erases it.
        await both((db) => known(db, "2"));
        await closed("2");
        let waited = "";
        const issued = withPgTransaction(native, async (db) => {
          await db.query("SELECT 1 FROM channel_tcgplayer_seller_binding_accounts WHERE account_id='acc_2' FOR UPDATE");
          await connected(db, "2", "con_12");
          const pass = probe();
          for (let i = 0; i < 200 && !waited; i++) {
            const { rows: waiting } = await pools.watch.query(
              "SELECT 1 FROM pg_stat_activity WHERE usename='channel_evidence_erasure_target_writer' AND wait_event_type='Lock'",
            );
            if (waiting.length) waited = "waited";
            else await new Promise((resolve) => setTimeout(resolve, 25));
          }
          return { pass };
        });
        note("l", await (await issued).pass);
        note("l-lock", waited);
        await connected(inc, "2", "con_12");
        await ts("l-lock");
        await parity();
        expect((await held(native)).filter((row) => row.startsWith("acc_2:"))).toEqual([
          "acc_2:closed requests=0 subjects=0 scans=1 sellers=0 bindings=0",
        ]);
        console.info("l: a closure waits for a request issued under the account's lock");

        // A lost recovery marker replays every closure over the kept rows. A
        // row an earlier release wrote back for a closed account goes again.
        await both((db) => db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]));
        const kept = await rows(native);
        await both((db) => connected(db, "a", "con_3a"));
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect((await held(native))[2]).toBe("acc_a:closed requests=0 subjects=0 scans=3 sellers=0 bindings=0");
        expect((await rows(native)).channel_tcgplayer_seller_binding_accounts).toEqual(
          kept.channel_tcgplayer_seller_binding_accounts,
        );
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place keeps the first closing times");

        // An operator's rebuild replays even a current group over its rows.
        const rebuilt = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(rebuilt);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // A closure on a stream of another kind throws and quarantines that
        // stream, deferring its next one, while another account's moves on.
        const foreign = "identity.user-usr_9";
        await closed("9", foreign);
        await closed("9", foreign);
        await both((db) => connected(db, "3", "con_13"));
        await closed("3");
        note("d", await probe());
        await ts("d");
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        note("d-retry", await probe({ retry: foreign }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "channel-evidence-erasure-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(foreign, ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: the handler's throw quarantines the same stream; retries match");

        // A lost recovery marker with a blocked stream: both replay and
        // complete no rebuild.
        await both((db) => db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]));
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify(await generation(native)));
        await parity();
        console.info("e: replay with a blocked stream settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        "a=applied 7 5",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 9 1",
        "r=applied 9 7",
        "l=applied 10 1",
        "l-lock=waited",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 10 0",
        "g-steps=reset,completed",
        "g-after=applied 10 0",
        "d=applied 13 3",
        'd-blocked=[["identity.user-usr_9",1]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'channels.channel-seller-market-evidence-erasure' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
