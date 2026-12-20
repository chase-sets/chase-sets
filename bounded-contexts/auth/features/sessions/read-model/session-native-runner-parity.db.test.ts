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
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as authModule } from "../../../index";

const name = "auth_session_runner_parity";
const identity = "auth-session-projection";
const key = identity + ":auth:v1";
const leaseName = "projection-group:auth." + identity;
const eventTypes = [
  "auth.session.account-switched",
  "auth.session.expired",
  "auth.session.revoked",
  "auth.session.started",
];
const roles = ["auth_session_source_reader", "auth_session_target_writer", "auth_session_lease_writer"] as const;
const schemas = [
  "auth_session_events",
  "auth_session_native",
  "auth_session_control",
  "auth_session_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.AUTH_SESSION_RUNNER_URL,
    marker = process.env.AUTH_SESSION_RUNNER_MARKER,
    binary = process.env.AUTH_SESSION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.AUTH_SESSION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/auth_session_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/auth_session_runner_parity$/u.test(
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
    throw new Error("invalid auth session runner fixture");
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
          [name, "auth-session-runner-parity:" + marker, roles, major],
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
  // Auth's full schema: the sessions and their lookup are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(authModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO auth_session_source_reader",
  );
  // A pass upserts and updates sessions and updates their lookup; the reset
  // truncates both. It clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON identity_sessions,identity_session_lookup TO auth_session_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO auth_session_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO auth_session_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO auth_session_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO auth_session_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Auth's own session subscription from its handler set; the
// runner reads its source from a separate schema here so the native side can
// hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = authModule.createServices(createProjectionAwarePool(target), {});
  const sets = authModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...(set.eventTypes ?? [])].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("auth", target, source, {
    subscriptionName: "auth." + identity,
    handlerKind: "projection",
    sourceContextName: "auth",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["auth."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("auth", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  const groups = (authModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "auth",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...authModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the auth session lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='auth' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Every column of both tables, the accounts and times as the server renders them.
async function rows(db: PgQueryable) {
  return {
    sessions: (
      await db.query(
        "SELECT session_id,user_id,account_id,available_account_ids::text AS available_account_ids,authentication_method,status,expires_at::text AS expires_at,started_at::text AS started_at,session_generation,updated_at::text AS updated_at FROM identity_sessions ORDER BY session_id",
      )
    ).rows,
    lookup: (
      await db.query(
        "SELECT token_hash,session_id,user_id,account_id,status,expires_at::text AS expires_at,updated_at::text AS updated_at FROM identity_session_lookup ORDER BY token_hash",
      )
    ).rows,
  };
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
  const dir = await mkdtemp(join(tmpdir(), "auth-session-runner-"));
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
        if (!(await done)) throw new Error("auth session runner exited without receipt");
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
  "replays stored session facts natively with the incumbent's sessions, lookup, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing auth session fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_session_fixture",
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
      const expiresAt = "2027-01-01T00:00:00.000Z";
      const stream = (sessionId: string) => "auth.session-" + sessionId;
      const started = (sessionId: string, payload: Record<string, unknown> = {}, streamId = stream(sessionId)) =>
        appendTo(streamId, "auth.session.started", {
          sessionId,
          userId: "usr_1",
          accountId: "acc_1",
          availableAccountIds: ["acc_1", "acc_2"],
          authenticationMethod: "password",
          expiresAt,
          ...payload,
        } as JsonObject);
      const switched = (sessionId: string, accountId: unknown, streamId = stream(sessionId)) =>
        appendTo(streamId, "auth.session.account-switched", { accountId } as JsonObject);
      const revoked = (sessionId: string, streamId = stream(sessionId)) =>
        appendTo(streamId, "auth.session.revoked", {});
      const expired = (sessionId: string, streamId = stream(sessionId)) =>
        appendTo(streamId, "auth.session.expired", {});
      const ts = (db = inc, c = otherControl, owner = "auth-session-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "auth-session-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const both = async (sql: string) => {
        for (const db of [native, inc]) await db.query(sql);
      };
      // The projection only updates the lookup; seed its rows on both sides.
      const lookup = (sessionId: string) =>
        both(
          `INSERT INTO identity_session_lookup (token_hash,session_id,user_id,account_id,status,expires_at,updated_at) VALUES ('hash_${sessionId}','${sessionId}','usr_1','acc_1','active','${expiresAt}','2026-12-01T00:00:00Z')`,
        );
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

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // Starts with every generation form (absent, valid, negative,
        // fractional, text and null, all but the valid one projecting 0),
        // empty, JSON null and object accounts, scalar members bound as text,
        // a start on another Auth stream (starts read their id from the
        // payload), a switch before its session's start (the lookup only), a
        // switch, revocation and expiry, a revocation of a session never
        // started, a start outside the prefix and another type.
        for (const s of ["ses_a", "ses_b", "ses_c", "ses_pre", "ses_none"]) await lookup(s);
        await switched("ses_pre", "acc_2");
        await started("ses_a");
        await started("ses_b", { sessionGeneration: 2, authenticationMethod: "passkey" });
        await started("ses_c", { sessionGeneration: -1 });
        await started("ses_d", { sessionGeneration: 1.5 });
        await started("ses_e", { sessionGeneration: "3" });
        await started("ses_f", { sessionGeneration: null });
        await started("ses_g", { availableAccountIds: [] });
        await started("ses_h", { availableAccountIds: null });
        await started("ses_i", { userId: 7, accountId: true, authenticationMethod: 3 });
        await started("ses_j", { availableAccountIds: { b: 1, a: [true, null, 1.5] } });
        await started("ses_k", {}, "auth.user-session-authority-usr_1");
        await started("ses_pre");
        await switched("ses_a", "acc_2");
        await revoked("ses_b");
        await expired("ses_c");
        await revoked("ses_none");
        await expired("ses_z");
        await started("ses_y", {}, "auths.session-ses_y");
        await appendTo(stream("ses_a"), "auth.session.viewed", {});
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(
          a.sessions.map((s) => [
            s.session_id,
            s.user_id,
            s.account_id,
            s.available_account_ids,
            s.authentication_method,
            s.status,
            s.session_generation,
          ]),
        ).toEqual([
          ["ses_a", "usr_1", "acc_2", '["acc_1", "acc_2"]', "password", "active", 0],
          ["ses_b", "usr_1", "acc_1", '["acc_1", "acc_2"]', "passkey", "revoked", 2],
          ["ses_c", "usr_1", "acc_1", '["acc_1", "acc_2"]', "password", "expired", 0],
          ["ses_d", "usr_1", "acc_1", '["acc_1", "acc_2"]', "password", "active", 0],
          ["ses_e", "usr_1", "acc_1", '["acc_1", "acc_2"]', "password", "active", 0],
          ["ses_f", "usr_1", "acc_1", '["acc_1", "acc_2"]', "password", "active", 0],
          ["ses_g", "usr_1", "acc_1", "[]", "password", "active", 0],
          ["ses_h", "usr_1", "acc_1", "null", "password", "active", 0],
          ["ses_i", "7", "true", '["acc_1", "acc_2"]', "3", "active", 0],
          ["ses_j", "usr_1", "acc_1", '{"a": [true, null, 1.5], "b": 1}', "password", "active", 0],
          ["ses_k", "usr_1", "acc_1", '["acc_1", "acc_2"]', "password", "active", 0],
          ["ses_pre", "usr_1", "acc_1", '["acc_1", "acc_2"]', "password", "active", 0],
        ]);
        // One expiry, and a session only started shows its start as its update.
        expect(new Set(a.sessions.map((s) => s.expires_at)).size).toBe(1);
        const onlyStarted = a.sessions.find((s) => s.session_id === "ses_g")!;
        expect(onlyStarted.started_at).toBe(onlyStarted.updated_at);
        expect(a.lookup.map((l) => [l.session_id, l.account_id, l.status])).toEqual([
          ["ses_a", "acc_2", "active"],
          ["ses_b", "acc_1", "revoked"],
          ["ses_c", "acc_1", "expired"],
          ["ses_none", "acc_1", "revoked"],
          ["ses_pre", "acc_2", "active"],
        ]);
        console.info("a: starts, generations, accounts, scalars, switches, revoke, expire, lookup and filters");

        // Hand the leased checkpoint to the incumbent on the native target and
        // back; a second start of a revoked session makes it active again.
        await switched("ses_d", "acc_3");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "auth-session-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "auth-session-incumbent" });
        await revoked("ses_d");
        await started("ses_b", { sessionGeneration: 4 });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "auth-session-native" });
        await ts();
        await parity();
        expect((await rows(native)).sessions.find((s) => s.session_id === "ses_b")).toMatchObject({
          status: "active",
          session_generation: 4,
        });
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row in each table on each side
        // shows the truncate ran; the seeded lookup rows go with it.
        await both("DELETE FROM event_projection_recovery_markers WHERE projection_key='" + key + "'");
        await both(
          "INSERT INTO identity_sessions (session_id,user_id,account_id,authentication_method,status,expires_at) VALUES ('ses_stray','usr_1','acc_1','password','active','" +
            expiresAt +
            "')",
        );
        await lookup("ses_stray");
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "auth-session-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        const replayed = await rows(native);
        expect(replayed.sessions.map((s) => s.session_id)).not.toContain("ses_stray");
        expect(replayed.lookup).toEqual([]);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate, and the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE session_dependent (session_id text REFERENCES identity_sessions (session_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE session_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // PostgreSQL's rejections and the handlers' throw: a start without a
        // user, one without available accounts (SQL NULL), one with a
        // generation beyond integer and one with an unparsable expiry; and a
        // switch outside the session prefix, whose id extraction throws. Each
        // quarantines its stream and defers later facts, while another stream
        // keeps moving.
        await lookup("ses_a");
        await started("ses_q1", { userId: undefined });
        await revoked("ses_q1");
        await started("ses_q2", { availableAccountIds: undefined });
        await started("ses_q3", { sessionGeneration: 3000000000 });
        await started("ses_q4", { expiresAt: "not a time" });
        await switched("ses_q5", "acc_2", "auth.sesion-ses_q5");
        await switched("ses_a", "acc_1");
        note("d", await probe());
        await ts();
        await parity();
        expect((await rows(native)).lookup.map((l) => [l.session_id, l.account_id])).toEqual([["ses_a", "acc_1"]]);
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("ses_q1") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "auth-session-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("ses_q1"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: PostgreSQL rejections and the stream id throw quarantine the same streams; retries match");

        // Array and object members (a PostgreSQL array literal and the
        // object's JSON.stringify text) on a start and a switch: the incumbent
        // writes each; the native runner stalls the group without writing, and
        // the incumbent applies each on handback.
        const cases = [
          ["c", () => started("ses_c2", { userId: ["x"] }), "ses_c2", { user_id: '{"x"}' }],
          [
            "o",
            () => started("ses_o", { authenticationMethod: { en: "x" } }),
            "ses_o",
            { authentication_method: '{"en":"x"}' },
          ],
          ["s", () => switched("ses_a", ["acc_9"]), "ses_a", { account_id: '{"acc_9"}' }],
        ] as const;
        for (const [label, append, sessionId, stored] of cases) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const rowsBefore = await rows(native);
          const at = await append();
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the rows unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await rows(native)).toEqual(rowsBefore);
          note(label + "-incumbent", String((await ts(native, control, "auth-session-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect((await rows(native)).sessions.find((s) => s.session_id === sessionId)).toMatchObject(stored);
        }
        expect((await rows(native)).lookup.map((l) => [l.session_id, l.account_id])).toEqual([["ses_a", '{"acc_9"}']]);
        console.info("c, o, s: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        await both("DELETE FROM event_projection_recovery_markers WHERE projection_key='" + key + "'");
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "auth-session-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // The native replay stops at the first stalled fact; the incumbent's
        // goes on, so only the sessions before that fact are compared.
        const stalled = ["ses_c2", "ses_o", "ses_a"];
        const without = (all: Awaited<ReturnType<typeof rows>>) => ({
          sessions: all.sessions.filter((s) => !stalled.includes(String(s.session_id))),
          lookup: all.lookup,
        });
        expect(without(await rows(native))).toEqual(without(await rows(inc)));
        // Each side took one operator retry above, so retry counts match too.
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The stream and type filters pass over two facts.
        "a=applied 20 18",
        "b-incumbent=1",
        "b-native=applied 23 2",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 23 0",
        "g-steps=reset,completed",
        "g-after=applied 23 0",
        "h-rebuild=recovery stalled",
        "d=applied 30 7",
        'd-blocked=[["auth.sesion-ses_q5",0],["auth.session-ses_q1",1],["auth.session-ses_q2",0],["auth.session-ses_q3",0],["auth.session-ses_q4",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 31 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 32 0",
        "s-native=page refused",
        "s-incumbent=1",
        "s-resume=applied 33 0",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'auth.auth-session-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
