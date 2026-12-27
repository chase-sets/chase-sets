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
import { module as authModule } from "../../../../index";

const name = "auth_magic_link_email_runner_parity";
const identity = "auth-session-transactional-email-projection";
const key = identity + ":auth:v1";
const leaseName = "projection-group:auth." + identity;
const eventTypes = ["auth.magic-link.requested"];

const roles = [
  "magic_link_email_source_reader",
  "magic_link_email_target_writer",
  "magic_link_email_lease_writer",
] as const;
const schemas = [
  "magic_link_email_events",
  "magic_link_email_native",
  "magic_link_email_control",
  "magic_link_email_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.AUTH_MAGIC_LINK_EMAIL_RUNNER_URL,
    marker = process.env.AUTH_MAGIC_LINK_EMAIL_RUNNER_MARKER,
    binary = process.env.AUTH_MAGIC_LINK_EMAIL_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.AUTH_MAGIC_LINK_EMAIL_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/auth_magic_link_email_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/auth_magic_link_email_runner_parity$/u.test(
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
    throw new Error("invalid sign-in email runner fixture");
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
          [name, "auth-magic-link-email-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(authModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO magic_link_email_source_reader",
  );
  // A pass reads and clears a link's token and upserts its email into the outbox Auth's
  // other writers share;
  // recovery truncates nothing. The reset clears the
  // subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON notification_outbox TO magic_link_email_target_writer;
        GRANT USAGE ON notification_outbox_outbox_id_seq TO magic_link_email_target_writer;
        GRANT SELECT,UPDATE ON identity_magic_link_tokens TO magic_link_email_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO magic_link_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO magic_link_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO magic_link_email_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO magic_link_email_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Auth's own sign-in email subscription from its
// handler set over the context's Postgres outbox; the runner reads its source
// from a separate schema here so the native side can hold a read-only source
// role.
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
  // Auth declares no group for this projection, so the worker runs it
  // as a local group: revision 1, no owned tables and no reset strategy, whose
  // reset clears nothing.
  expect((authModule.projectionGroups ?? []).filter((g) => g.projectionName === identity)).toHaveLength(0);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "auth",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...authModule, eventSubscriptions: [], buildProjectionGroups: () => [] },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ projectionRevision: 1, ownedTables: [], requiredDuringBootstrap: false });
  expect(group!.resetStrategy).toBeUndefined();
  return { runner, group: group! };
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the sign-in email lease");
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
// Every outbox column in insertion order. The outbox stamps its own clock, so
// those three timestamps are checked for agreement, not equality across runs:
// a first insert stamps one time, and a replay's upsert keeps the earlier
// schedule and only moves updated_at.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
        source_global_position::text AS source_global_position,source_occurred_at::text AS source_occurred_at,projection_name,status,attempt_count,
        max_attempts,claim_owner_id,claimed_until,last_error,provider_name,provider_message_id,accepted_at,sent_at::text AS sent_at,
        (next_attempt_at=created_at AND created_at<=updated_at AND created_at > now() - interval '10 minutes') AS stamped
        FROM notification_outbox ORDER BY outbox_id`,
    )
  ).rows;
}
// What is left of each link: its token, and whether it was used.
async function links(db: PgQueryable) {
  return (
    await db.query(
      "SELECT token_id,delivery_token,consumed_at IS NOT NULL AS used FROM identity_magic_link_tokens ORDER BY token_id",
    )
  ).rows;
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
  const dir = await mkdtemp(join(tmpdir(), "magic-link-email-runner-"));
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
        if (!(await done)) throw new Error("sign-in email runner exited without receipt");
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
  "replays stored sign-in link requests natively into the Auth outbox with the incumbent's emails, cleared tokens, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing sign-in email fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_magic_link_email_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(streamId: string, type: string, payload: JsonObject, traceId?: string) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: (traceId === undefined ? context : { ...context, trace: { traceId } }) as EventStoreContext,
          events: [{ eventType: type, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const stream = (link: string) => "auth.magic-link-" + link;
      const requested = "auth.magic-link.requested";
      const append = (payload: Record<string, unknown>, streamId: string, traceId?: string) =>
        appendTo(streamId, requested, payload as JsonObject, traceId);
      // One link row, as the API writes it before the fact, on both targets.
      const stage = async (
        link: string,
        row: Readonly<{ token?: string | null; used?: boolean; expired?: boolean }> = {},
      ) => {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO identity_magic_link_tokens (token_id,user_id,email,token_hash,delivery_token,expires_at,consumed_at)
              VALUES ($1,NULL,'stored@x.test',$2,$3,now()+$4::interval,$5)`,
            [
              link,
              "hash_" + link,
              row.token === undefined ? "waiting_" + link : row.token,
              row.expired ? "-1 minute" : "1 day",
              row.used ? "2026-12-01T00:00:00Z" : null,
            ],
          );
      };
      // A link and the fact that asks for its email.
      const ask = async (link: string, payload: Record<string, unknown> = {}, traceId?: string) => {
        await stage(link);
        return append({ tokenId: link, email: link + "@x.test", ...payload }, stream(link), traceId);
      };
      const ts = (db = inc, c = otherControl, owner = "magic-link-email-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "magic-link-email-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        const [n, i] = [await rows(native), await rows(inc)];
        expect(n.every((r) => r.stamped)).toBe(true);
        expect(n).toEqual(i);
        expect(await links(native)).toEqual(await links(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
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
      const linkOf = (row: Record<string, unknown> | undefined) =>
        (JSON.parse(String(row?.message_json)) as { templateData: { magicLink: string } }).templateData.magicLink;

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A request with every member and a trace, one with an email and trace
        // that need escaping, and one with nothing but its link.
        await ask(
          "cmd_1",
          {
            userId: "usr_1",
            expiresAt: "2026-12-01T00:15:00.000Z",
            origin: "https://market.example.test",
            landingPath: "/sign-in/magic",
            returnTo: "/account?tab=orders&next=/a b#é",
          },
          "trc_1",
        );
        await ask("cmd_2", { email: ' "q"\\é@x.test\n', userId: null, returnTo: null }, "trc é");
        await stage("cmd_3", { token: 'odd +&=%"é~*' });
        await append({ tokenId: "cmd_3" }, stream("cmd_3"));
        // A repeated request finds the token cleared and writes nothing.
        await append({ tokenId: "cmd_1", email: "second@x.test" }, stream("cmd_1"));
        // Another type and a fact outside the prefix are passed over.
        await appendTo(stream("cmd_1"), "auth.magic-link.consumed", { tokenId: "cmd_1" });
        await stage("cmd_x");
        await append({ tokenId: "cmd_x", email: "x@x.test" }, "authx.magic-link-cmd_x");
        note("a", await probe());
        await ts();
        await parity();
        note("a-links", JSON.stringify((await rows(native)).map(linkOf)));
        expect((await rows(native)).map((r) => r.correlation_id)).toEqual(["trc_1", "trc é", expect.any(String)]);
        expect((await links(native)).map((l) => l.delivery_token)).toEqual([null, null, null, "waiting_cmd_x"]);
        console.info("a: emails, escaping, a cleared token and filters");

        // Every origin, path and return path as Node's URL reads it.
        const origins = [
          null,
          7,
          "",
          " \t",
          " HTTPS://Market.Example.TEST:443/a?b#c ",
          "http://market.example.test",
          "http://market.example.test:443",
          "http://market.example.test:80",
          "http://market.example.test:8080/x",
          "http://LOCALHOST:3000",
          "http://127.1:4100",
          "http://[::1]:3000",
          "https://user:pw@market.example.test",
          "https:market.example.test",
          "https:\\\\market.example.test\\a",
          "ht\ntps://market.example.test",
          "ftp://market.example.test",
          "javascript:alert(1)",
          "market.example.test",
          "https://",
          "https://a b.test",
          "https://a^b.test",
          "https://a_b-.test",
          "https://market.example.test:99999",
          "https://market.example.test:",
          "https://0x7f.1/",
          "https://256.1.1.1",
          "https://1.2.3.4.5",
          "https://market.example.test.",
          "https://[1:2:0:0:5::7]",
        ];
        const paths = [
          "/",
          "/a/../b/./c//d",
          "/a/%2e%2E/b/..",
          "/.//x",
          "/..//x",
          "/a b\"<>`{}|^'[]~",
          "/é/ß/\u{1f600}/\u0085x\u200b",
          '/a?x=1&token=old&y=%zz&token=older&z=a+b%20c#frag ment"<>`{}é',
          "/a?",
          "/a?=&&b&c=d=e",
          "/a#",
          "/a%5Cb?literal=%255C#f",
          "\u00a0/pad\u2028",
          "/a;b=c,d@e:f$g!h*i(j)",
          "/a?returnTo=/x&q=%FF%C3é%E2%82&returnTo=/y",
          "/a?ToKeN=1&t%6Fken=2",
          "/c:/d|/../e",
          "/c:/..",
          "/C|/%2e./d:?c:/..",
          "/a/..",
          "/a/b/.%2E",
          "/a/.",
          "/../..//x/../",
          "",
          "account",
          "//outside.example.test",
          "/\\outside.example.test",
          "/a\\b",
          "https://outside.example.test",
          "\t/account",
          "/account\u007f",
          { a: 1 },
        ];
        for (const [i, origin] of origins.entries()) await ask("cmd_o" + i, { origin });
        for (const [i, path] of paths.entries())
          await ask("cmd_p" + i, { origin: "https://m.test", landingPath: path, returnTo: path });
        note("u", await probe());
        await ts();
        await parity();
        note("u-emails", String((await rows(native)).length));
        console.info("u: origins and paths");

        // A link that was used, has expired, has no token or an empty one, or has
        // no row sends nothing; nor does a request that names no link. A number
        // finds the link whose id is its text. The recipient is the stored value.
        await stage("cmd_used", { used: true });
        await stage("cmd_expired", { expired: true });
        await stage("cmd_none", { token: null });
        await stage("cmd_empty", { token: "" });
        await stage("7");
        await stage("true");
        for (const link of ["cmd_used", "cmd_expired", "cmd_none", "cmd_empty", "cmd_missing"])
          await append({ tokenId: link, email: "s@x.test" }, stream(link));
        for (const [i, payload] of [
          {},
          { tokenId: null },
          { tokenId: "" },
          { tokenId: 7, email: null },
          { tokenId: true, email: [1.5, "a", null] },
        ].entries())
          await append(payload, stream("cmd_s" + i));
        note("s", await probe());
        await ts();
        await parity();
        note("s-emails", String((await rows(native)).length));
        console.info("s: links that send nothing, and odd ids and recipients");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await ask("cmd_b1");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control)).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "magic-link-email-incumbent" });
        await ask("cmd_b2");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "magic-link-email-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept rows
        // (the group has no reset, so it clears no table) and settle revision 1,
        // as the incumbent's own sync does on its target. A link whose token is
        // cleared writes nothing again, so an email another writer altered stays
        // so. One whose token is back is written again: a sent email keeps its
        // message and schedule, and a pending one takes the replayed message and
        // the larger attempt limit.
        const alter = async (targets: readonly PgTransactionalPool[]) => {
          for (const db of targets) {
            await db.query(
              `UPDATE notification_outbox SET message_json='{"altered":true}',correlation_id='altered',max_attempts=3
                WHERE delivery_id IN ('auth:magic-link:cmd_2','auth:magic-link:cmd_3')`,
            );
            await db.query(
              "UPDATE identity_magic_link_tokens SET delivery_token='again_'||token_id WHERE token_id IN ('cmd_1','cmd_3')",
            );
          }
        };
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `UPDATE notification_outbox SET status='sent',attempt_count=1,message_json='{"sent":true}',sent_at='2026-12-01T00:00:00Z'
              WHERE delivery_id='auth:magic-link:cmd_1'`,
          );
          await db.query(
            `INSERT INTO notification_outbox (delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
              source_global_position,source_occurred_at,projection_name,status,attempt_count,max_attempts,next_attempt_at,created_at,updated_at)
              VALUES ('stray','stray','email','other','operational','c','{}','{}','evt_s',1,'2026-12-01T00:00:00Z','other-projection','pending',0,5,now(),now(),now())`,
          );
        }
        await alter([native, inc]);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "magic-link-email-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        const replayed = await rows(native);
        const delivery = (link: string) => replayed.find((r) => r.delivery_id === "auth:magic-link:" + link);
        expect(delivery("cmd_1")).toMatchObject({ status: "sent", message_json: '{"sent":true}' });
        expect(delivery("cmd_2")).toMatchObject({ correlation_id: "altered", max_attempts: 3 });
        expect(linkOf(delivery("cmd_3"))).toBe("https://chasesets.com/sign-in/magic?token=again_cmd_3");
        expect(delivery("cmd_3")).toMatchObject({ max_attempts: 5 });
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 and sends only links that wait");

        // An operator's rebuild replays even a current group over its rows.
        await alter([native, inc]);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "magic-link-email-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, source).group, ctx),
        );
        await parity();
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // PostgreSQL refuses an email, or the clear after it: the stream is
        // quarantined with neither written, a later request on it is deferred,
        // and other streams keep moving. An operator's retry still fails until
        // the cause is gone, then sends the link's email.
        for (const db of [native, inc]) {
          await db.query(
            "ALTER TABLE notification_outbox ADD CONSTRAINT refused CHECK (delivery_id<>'auth:magic-link:cmd_q1')",
          );
          await db.query(
            "ALTER TABLE identity_magic_link_tokens ADD CONSTRAINT refused CHECK (token_id<>'cmd_q2' OR delivery_token IS NOT NULL)",
          );
        }
        await ask("cmd_q1");
        await append({ tokenId: "cmd_q1", email: "later@x.test" }, stream("cmd_q1"));
        await ask("cmd_q2");
        await ask("cmd_q3");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        const waiting = (await links(native)).filter((l) => String(l.token_id).startsWith("cmd_q"));
        expect(waiting.map((l) => l.delivery_token)).toEqual(["waiting_cmd_q1", "waiting_cmd_q2", null]);
        expect((await rows(native)).some((r) => /cmd_q[12]$/u.test(String(r.delivery_id)))).toBe(false);
        const retryIncumbent = (link: string) =>
          leased(otherControl, "magic-link-email-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(stream(link), ctx),
          );
        note("d-retry", await probe({ retry: stream("cmd_q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note("d-retry-incumbent", String((await retryIncumbent("cmd_q2")).state));
        await parity();
        for (const db of [native, inc]) {
          await db.query("ALTER TABLE notification_outbox DROP CONSTRAINT refused");
          await db.query("ALTER TABLE identity_magic_link_tokens DROP CONSTRAINT refused");
        }
        for (const link of ["cmd_q1", "cmd_q2"]) {
          note("d-resolved-" + link, await probe({ retry: stream(link) }));
          note("d-resolved-incumbent-" + link, String((await retryIncumbent(link)).state));
        }
        await parity();
        expect(
          (await links(native)).filter((l) => /cmd_q/u.test(String(l.token_id))).map((l) => l.delivery_token),
        ).toEqual([null, null, null]);
        console.info("d: a refused statement quarantines the same streams; retries match and then send");

        // Values the port does not evaluate stall the native group before the
        // fact, with nothing written and the token still waiting; the incumbent
        // applies each on handback. Without a waiting token an odd recipient or
        // origin does not matter.
        await append({ tokenId: "cmd_gone", email: { a: 1 }, origin: "https://bücher.test" }, stream("cmd_gone"));
        for (const [label, payload] of [
          ["i", { tokenId: { b: 1, a: 2 }, email: "o@x.test" }],
          ["e", { tokenId: "cmd_e", email: { b: 1, a: 2 } }],
          ["h", { tokenId: "cmd_h", email: "h@x.test", origin: "https://bücher.test" }],
        ] as const) {
          await stage("cmd_" + label);
          const ledgerBefore = await ledger(native);
          const emails = (await rows(native)).length;
          const at = await append(payload, stream("cmd_" + label));
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(-1)).toMatchObject([{ global_position: String(at), status: "transient" }]);
          expect(stalled.length - ledgerBefore.length).toBe(label === "i" ? 2 : 1);
          expect((await quarantineDetail(native)).blocked).toEqual((await quarantineDetail(inc)).blocked);
          expect(await rows(native)).toHaveLength(emails);
          expect((await links(native)).find((l) => l.token_id === "cmd_" + label)?.delivery_token).toBe(
            "waiting_cmd_" + label,
          );
          note(label + "-incumbent", String((await ts(native, control)).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          const written = (await rows(native)).find((r) => r.source_global_position === String(at));
          note(
            label + "-row",
            written
              ? JSON.stringify([(JSON.parse(String(written.channel_json)) as { to: unknown }).to, linkOf(written)])
              : "none",
          );
        }
        console.info("i, e, h: odd values stall the native group; the incumbent applies them on handback");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  "a=applied 6 4",
  'a-links=["https://market.example.test/sign-in/magic?token=waiting_cmd_1&returnTo=%2Faccount%3Ftab%3Dorders%26next%3D%2Fa+b%23%C3%A9","https://chasesets.com/sign-in/magic?token=waiting_cmd_2","https://chasesets.com/sign-in/magic?token=odd+%2B%26%3D%25%22%C3%A9%7E*"]',
  "u=applied 68 62",
  "u-emails=65",
  "s=applied 78 10",
  "s-emails=67",
  "b-incumbent=1",
  "b-native=applied 80 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 80 0",
  "g-steps=reset,completed",
  "g-after=applied 80 0",
  "d=applied 84 4",
  'd-blocked=[["auth.magic-link-cmd_q1",1],["auth.magic-link-cmd_q2",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  "d-resolved-cmd_q1=resolved",
  "d-resolved-incumbent-cmd_q1=resolved",
  "d-resolved-cmd_q2=resolved",
  "d-resolved-incumbent-cmd_q2=resolved",
  "i-native=page refused",
  "i-incumbent=1",
  "i-resume=applied 86 0",
  "i-row=none",
  "e-native=page refused",
  "e-incumbent=1",
  "e-resume=applied 87 0",
  'e-row=[[{"email":{"a":2,"b":1}}],"https://chasesets.com/sign-in/magic?token=waiting_cmd_e"]',
  "h-native=page refused",
  "h-incumbent=1",
  "h-resume=applied 88 0",
  'h-row=[[{"email":"h@x.test"}],"https://xn--bcher-kva.test/sign-in/magic?token=waiting_cmd_h"]',
];
