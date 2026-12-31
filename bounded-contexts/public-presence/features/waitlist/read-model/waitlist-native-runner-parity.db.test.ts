import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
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
  EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as publicPresenceModule } from "../../../index";

const name = "waitlist_runner_parity";
const identity = "public-presence-waitlist-projection";
const key = identity + ":public-presence:v1";
const leaseName = "projection-group:public-presence." + identity;
// The manifest subscription's order.
const eventTypes = [
  "public-presence.waitlist-signup.recorded",
  "public-presence.waitlist-signup.updated",
  "public-presence.waitlist-signup.cohort-quality-provided",
  "public-presence.waitlist-signup.admitted",
  "public-presence.waitlist-referral-code.issued",
];
const roles = ["waitlist_source_reader", "waitlist_target_writer", "waitlist_lease_writer"] as const;
const schemas = [
  "waitlist_events",
  "waitlist_native",
  "waitlist_control",
  "waitlist_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PUBLIC_PRESENCE_WAITLIST_RUNNER_URL,
    marker = process.env.PUBLIC_PRESENCE_WAITLIST_RUNNER_MARKER,
    binary = process.env.PUBLIC_PRESENCE_WAITLIST_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PUBLIC_PRESENCE_WAITLIST_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/waitlist_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/waitlist_runner_parity$/u.test(url)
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
    throw new Error("invalid waitlist runner fixture");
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
          [name, "waitlist-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(publicPresenceModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO waitlist_source_reader",
  );
  // A pass upserts and updates signups; replay-only recovery truncates
  // nothing. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON public_presence_waitlist_signups TO waitlist_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO waitlist_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO waitlist_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO waitlist_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO waitlist_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Public Presence's waitlist subscription from its
// manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = publicPresenceModule.createServices(createProjectionAwarePool(target), {});
  const matches = publicPresenceModule.buildSubscriptions!(services).filter((s) => s.projectionName === identity);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "public-presence.waitlist-projection",
    handlerKind: "projection",
    sourceContextName: "public-presence",
    subscriptionVersion: 1,
    eventTypes,
    streamPrefixes: ["public-presence.waitlist-signup-"],
  });
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("public-presence", target, source, subscription);
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("public-presence", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Public Presence declares its groups in context.json rather than building them.
  expect("buildProjectionGroups" in publicPresenceModule).toBe(false);
  const groups = (publicPresenceModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "public-presence",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...publicPresenceModule,
          eventSubscriptions: publicPresenceModule.eventSubscriptions?.filter((s) => s.projectionName === identity),
          buildProjectionGroups: () => groups,
        },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the waitlist lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='public-presence' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Every column, timestamps and jsonb as the server renders them.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT signup_id,email,role,interests::text AS interests,email_consent_accepted_at::text AS email_consent_accepted_at,
        marketing_consent_accepted_at::text AS marketing_consent_accepted_at,referred_by_signup_id,page_path,referrer,
        utm_source,utm_medium,utm_campaign,utm_content,utm_term,games::text AS games,has_store_link,store_url,inventory_size,
        admitted_wave,beta_invitation_id,admitted_at::text AS admitted_at,public_referral_code,
        public_referral_code_issued_at::text AS public_referral_code_issued_at,submitted_at::text AS submitted_at,
        updated_at::text AS updated_at
        FROM public_presence_waitlist_signups ORDER BY signup_id`,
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
type Probe = (input?: ProbeInput) => Promise<string>;

// Recovery steps until one settles or refuses, starting after `first`.
async function recoverUntilSettled(probe: Probe, first?: string) {
  const steps = first ? [first] : [];
  const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
  for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
  return steps.join(",");
}

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "waitlist-runner-"));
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
        if (!(await done)) throw new Error("waitlist runner exited without receipt");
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
  "replays stored waitlist facts natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing waitlist fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_waitlist_fixture",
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
      const stream = (id: string) => "public-presence.waitlist-signup-" + id;
      const sourceOf = (page: string) => ({
        pagePath: page,
        referrer: null,
        utmSource: "newsletter",
        utmMedium: null,
        utmCampaign: "launch",
        utmContent: null,
        utmTerm: null,
      });
      const signup = (type: "recorded" | "updated", id: string, over: Record<string, unknown> = {}) =>
        appendTo(stream(id), "public-presence.waitlist-signup." + type, {
          signupId: id,
          email: id + "@example.test",
          role: "sell",
          interests: ["singles", "graded"],
          emailConsentAcceptedAt: "2026-12-01T10:00:00Z",
          marketingConsentAcceptedAt: null,
          source: sourceOf("/"),
          [type === "recorded" ? "recordedAt" : "updatedAt"]: "2026-12-01T10:00:01Z",
          ...over,
        } as JsonObject);
      const cohort = (id: string, cohortQuality: unknown, providedAt = "2026-12-03T00:00:00Z") =>
        appendTo(stream(id), "public-presence.waitlist-signup.cohort-quality-provided", {
          signupId: id,
          cohortQuality,
          providedAt,
        } as JsonObject);
      const admitted = (id: string, waveNumber: unknown, admittedAt = "2026-12-04T00:00:00Z") =>
        appendTo(stream(id), "public-presence.waitlist-signup.admitted", {
          signupId: id,
          email: id + "@example.test",
          waveNumber,
          invitationId: "inv_" + id,
          admittedAt,
        } as JsonObject);
      const code = (id: string, publicReferralCode: string, issuedAt: string, streamId = stream(id)) =>
        appendTo(streamId, "public-presence.waitlist-referral-code.issued", {
          signupId: id,
          publicReferralCode,
          issuedAt,
        } as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "waitlist-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "waitlist-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      // A signup without its own time records each side's apply time, so
      // those two columns are compared as times within the run, read from
      // the server's clock.
      const started = String((await source.query<{ at: string }>("SELECT clock_timestamp()::text AS at")).rows[0]!.at);
      const clocked = new Set(["sig_b"]);
      const comparable = async (db: PgQueryable) =>
        Promise.all(
          (await rows(db)).map(async (r) => {
            if (!clocked.has(String(r.signup_id))) return r;
            for (const column of ["submitted_at", "updated_at"]) {
              const { rows: within } = await db.query(
                "SELECT $1::timestamptz BETWEEN $2::timestamptz - interval '1 second' AND clock_timestamp() + interval '1 second' AS ok",
                [r[column], started],
              );
              expect(within).toEqual([{ ok: true }]);
            }
            return { ...r, submitted_at: "<apply time>", updated_at: "<apply time>" };
          }),
        );

      async function parity() {
        expect(await comparable(native)).toEqual(await comparable(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // sig_a signs up referred, with consent and cohort quality at offsets
        // and fractions, then updates its profile (keeping the referral),
        // saves cohort quality, is admitted and issued a code twice. sig_b is
        // a legacy signup with no time, referral or cohort quality; its code
        // is issued, then a different one is refused by the predicate. sig_c
        // binds a number, a boolean string and numeric text. An admission
        // and a code for a missing signup update nothing. A code on another
        // stream and another type pass by.
        await signup("recorded", "sig_a", {
          marketingConsentAcceptedAt: "2026-12-01T10:00:00.123456+02:00",
          referredBySignupId: "sig_ref",
          cohortQuality: {
            games: ["pokemon", "lorcana"],
            hasStoreLink: true,
            storeUrl: "https://shop.example",
            inventorySize: "100-500",
          },
          recordedAt: "2026-12-01T10:00:01.5-05:30",
        });
        await signup("recorded", "sig_b", { recordedAt: undefined, interests: [] });
        await signup("updated", "sig_a", {
          role: "both",
          source: sourceOf("/sell"),
          marketingConsentAcceptedAt: null,
          updatedAt: "2026-12-02T00:00:00Z",
        });
        await cohort("sig_a", { games: [], hasStoreLink: false, storeUrl: null, inventorySize: null });
        await admitted("sig_a", 2);
        await code("sig_a", "ALPHA-1", "2026-12-05T00:00:00Z");
        await code("sig_a", "ALPHA-1", "2026-12-01T00:00:00Z");
        await code("sig_b", "BRAVO-1", "2026-12-05T00:00:00Z");
        await code("sig_b", "BRAVO-2", "2026-12-06T00:00:00Z");
        await signup("recorded", "sig_c", {
          role: 7,
          cohortQuality: { games: ["mtg"], hasStoreLink: "yes", storeUrl: null, inventorySize: 500 },
        });
        await admitted("sig_c", "3");
        await admitted("sig_missing", 1);
        await code("sig_missing", "MISSING-1", "2026-12-05T00:00:00Z");
        await code("sig_c", "CHARLIE-1", "2026-12-05T00:00:00Z", "public-presence.waitlist-referral-code-sig_c");
        await appendTo(stream("sig_a"), "public-presence.waitlist-referral-code.reserved", {
          codeDigest: "d",
          reservedAt: "2026-12-05T00:00:00Z",
        });
        note("a", await probe());
        await ts();
        await parity();
        expect(
          (await rows(native)).map((r) => [
            r.signup_id,
            r.role,
            r.referred_by_signup_id,
            r.games,
            r.has_store_link,
            r.inventory_size,
            r.admitted_wave,
            r.public_referral_code,
          ]),
        ).toEqual([
          ["sig_a", "both", "sig_ref", "[]", false, null, 2, "ALPHA-1"],
          ["sig_b", "sell", null, "[]", false, null, null, "BRAVO-1"],
          ["sig_c", "7", null, '["mtg"]', true, "500", 3, null],
        ]);
        const a = (await rows(native))[0]!;
        expect([a.submitted_at, a.updated_at, a.public_referral_code_issued_at]).toEqual([
          "2026-12-01 15:30:01.5+00",
          "2026-12-05 00:00:00+00",
          "2026-12-01 00:00:00+00",
        ]);
        console.info("a: signup, update, cohort quality, admission, referral codes, binds and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await signup("updated", "sig_c", { role: "buy", updatedAt: "2026-12-07T00:00:00Z" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "waitlist-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "waitlist-incumbent" });
        await cohort("sig_c", { games: ["pokemon"], hasStoreLink: false, storeUrl: null, inventorySize: "1-50" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "waitlist-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A pass waits for an append in progress. One that outlasts the head
        // read's five seconds ends the pass with nothing recorded, and the next
        // pass goes on from the same checkpoint.
        const duringAppend = async (endsAfterMs?: number) => {
          const append = await pools.admin.connect();
          try {
            await append.query("BEGIN");
            await append.query("SELECT pg_advisory_xact_lock_shared($1::bigint)", [
              EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY,
            ]);
            const startedAt = performance.now();
            const passing = probe();
            if (endsAfterMs !== undefined) {
              await delay(endsAfterMs);
              await append.query("COMMIT");
            }
            return { receipt: await passing, ms: performance.now() - startedAt };
          } finally {
            await append.query("ROLLBACK");
            append.release();
          }
        };
        const stored = await checkpoint(native);
        const longest = await duringAppend();
        note("h-long-append", longest.receipt);
        expect(longest.ms).toBeGreaterThan(5_000);
        expect(await checkpoint(native)).toEqual(stored);
        await parity();
        const shorter = await duringAppend(2_000);
        note("h-short-append", shorter.receipt);
        expect(shorter.ms).toBeGreaterThan(2_000);
        expect(await checkpoint(native)).toMatchObject({ pos: stored!.pos, marker: stored!.marker });
        await parity();
        console.info(`h: an append in progress held a pass for ${Math.round(longest.ms)} ms`);

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. The replay converges on
        // the same rows, apart from the legacy signup's apply time.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await comparable(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "waitlist-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await comparable(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await comparable(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The handler's throws and PostgreSQL's rejections, each on its own
        // stream: a signup without a source (whose stream defers a later
        // valid signup), cohort quality without a record, a taken email, 31
        // February, wave 4 against the check, a primitive cohort quality
        // (games bind NULL) and absent interests. Each quarantines its stream
        // while sig_a keeps moving.
        await signup("recorded", "q1", { source: undefined });
        await signup("recorded", "q1");
        await cohort("q2", undefined);
        await signup("recorded", "q3", { email: "sig_a@example.test" });
        await signup("recorded", "q4", { emailConsentAcceptedAt: "2026-02-31T10:00:00Z" });
        await signup("recorded", "q5");
        await admitted("q5", 4);
        await signup("recorded", "q6");
        await cohort("q6", "x");
        await signup("recorded", "q7", { interests: undefined });
        await signup("updated", "sig_a", { role: "buy", updatedAt: "2026-12-08T00:00:00Z" });
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q4") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retriedOnIncumbent = await leased(otherControl, "waitlist-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("q4"), ctx),
        );
        note("d-retry-incumbent", String(retriedOnIncumbent.state));
        await parity();
        console.info("d: the handler's throws and PostgreSQL's rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "waitlist-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The prefix and type filters pass over two facts.
        "a=applied 15 13",
        "b-incumbent=1",
        "b-native=applied 17 1",
        "h-long-append=pass refused",
        "h-short-append=applied 17 0",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 17 0",
        "g-steps=reset,completed",
        "g-after=applied 17 0",
        // Seven throws and rejections, the facts they follow or defer, and the valid update of sig_a.
        "d=applied 28 11",
        'd-blocked=[["public-presence.waitlist-signup-q1",1],["public-presence.waitlist-signup-q2",0],["public-presence.waitlist-signup-q3",0],["public-presence.waitlist-signup-q4",0],["public-presence.waitlist-signup-q5",0],["public-presence.waitlist-signup-q6",0],["public-presence.waitlist-signup-q7",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'public-presence.public-presence-waitlist-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// Until a subscription's first checkpoint save, only its recovery marker tells
// a database crash, which empties the unlogged tables, from a stopped worker.
describe.skipIf(!config)("the native waitlist runner before its first checkpoint save", () => {
  const ids = ["sig_a", "sig_b", "sig_c"];

  /** Empties the marked fixture database, so that each test starts from a new one. */
  async function clear(raw: PgTransactionalPool, marker: string) {
    const { rows: found } = await raw.query(
      "SELECT current_database()=$1 AND shobj_description(oid,'pg_database')=$2 AS marked FROM pg_database WHERE datname=current_database()",
      [name, "waitlist-runner-parity:" + marker],
    );
    expect(found).toEqual([{ marked: true }]);
    for (const schema of schemas) await raw.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    for (const role of roles) await raw.query(`DROP ROLE IF EXISTS ${role}`);
  }

  async function open(work: (fixture: ReturnType<typeof operations>, probe: Probe) => Promise<void>) {
    if (!config) throw new Error("missing waitlist fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      await clear(pools.admin, config.marker);
      const { source, native, control, passwords } = await setup(pools.admin, config.marker, config.major);
      await withProbe(config, passwords, (probe) => work(operations(source, native, control), probe));
    } finally {
      await closeMultiContextTestPools(pools);
    }
  }

  function operations(source: PgTransactionalPool, native: PgTransactionalPool, control: PgTransactionalPool) {
    const store = createPostgresEventStore({ pool: source });
    return {
      source,
      native,
      async signUp() {
        for (const id of ids)
          await store.appendToStream({
            streamId: "public-presence.waitlist-signup-" + id,
            expectedVersion: "no_stream",
            context: {
              tenantId: "tnt_waitlist_fixture",
              audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
            } as EventStoreContext,
            events: [
              {
                eventType: "public-presence.waitlist-signup.recorded",
                payload: {
                  signupId: id,
                  email: id + "@example.test",
                  role: "sell",
                  interests: [],
                  emailConsentAcceptedAt: "2026-12-01T10:00:00Z",
                  marketingConsentAcceptedAt: null,
                  source: { pagePath: "/" },
                  recordedAt: "2026-12-01T10:00:01Z",
                },
              },
            ],
          });
      },
      signups: async () => (await rows(native)).map((r) => r.signup_id),
      state: async () =>
        (
          await native.query(
            `SELECT (SELECT last_global_position::int FROM event_subscription_checkpoints WHERE checkpoint_key=$1) AS checkpoint,
              (SELECT last_global_position::int FROM event_projection_recovery_markers WHERE projection_kind='subscription' AND projection_key=$1) AS marker,
              (SELECT count(*)::int FROM event_subscription_applications WHERE projection_key=$1 AND status='applied') AS applied`,
            [key],
          )
        ).rows[0],
      incumbentRebuilds: () =>
        leased(control, "waitlist-incumbent", (ctx) => rebuildProjectionGroup(incumbent(native, source).group, ctx)),
      incumbentRequiresRecovery: async () => (await incumbent(native, source).runner.refreshStatus()).recoveryRequired,
      loseMarker: () => native.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]),
      loseCheckpoint: () => native.query("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key=$1", [key]),
      crash: () => native.query("TRUNCATE public_presence_waitlist_signups, event_projection_recovery_markers"),
      /** Runs `work` with every checkpoint save past 0 refused, as if the worker stopped just before it. */
      async stoppedBeforeSave(work: () => Promise<string>) {
        await native.query(
          "ALTER TABLE event_subscription_checkpoints ADD CONSTRAINT stop_before_save CHECK (last_global_position = 0)",
        );
        const receipt = await work();
        await native.query("ALTER TABLE event_subscription_checkpoints DROP CONSTRAINT stop_before_save");
        return receipt;
      },
    };
  }

  it("starts a group with no marker and no applied event in a new database", async () => {
    await open(async (fixture, probe) => {
      expect(await fixture.state()).toEqual({ checkpoint: null, marker: null, applied: 0 });
      expect(await recoverUntilSettled(probe)).toBe("reset,completed");
      expect(await fixture.state()).toEqual({ checkpoint: 0, marker: 0, applied: 0 });
      await fixture.loseCheckpoint();
      await fixture.loseMarker();
      expect(await probe({ step: "recover" })).toBe("current");
      await fixture.signUp();
      expect(await probe()).toBe("applied 3 3");
      expect(await fixture.signups()).toEqual(ids);
      expect(await fixture.state()).toEqual({ checkpoint: 3, marker: 3, applied: 3 });
    });
  }, 600_000);

  it.each(["kept", "lost"] as const)(
    "continues a zero checkpoint the incumbent handed over with its marker %s",
    async (marker) => {
      await open(async (fixture, probe) => {
        await fixture.incumbentRebuilds();
        if (marker === "lost") await fixture.loseMarker();
        expect(await fixture.state()).toEqual({ checkpoint: 0, marker: marker === "kept" ? 0 : null, applied: 0 });
        expect(await probe({ step: "recover" })).toBe("current");
        await fixture.signUp();
        expect(await probe()).toBe("applied 3 3");
        expect(await fixture.signups()).toEqual(ids);
      });
    },
    600_000,
  );

  describe.each(["absent", "zero"] as const)("checkpoint=%s", (checkpoint) => {
    const stored = checkpoint === "zero" ? 0 : null;
    const begin = async (fixture: ReturnType<typeof operations>) => {
      await fixture.incumbentRebuilds();
      await fixture.loseMarker();
      if (checkpoint === "absent") await fixture.loseCheckpoint();
      await fixture.signUp();
    };

    it("has the marker before the first applied event, and keeps the rows when only the worker stopped", async () => {
      await open(async (fixture, probe) => {
        await begin(fixture);
        // The writing transaction itself must already see the marker.
        await fixture.native.query(`CREATE FUNCTION require_marker() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          IF NEW.status = 'applied' AND NOT EXISTS (SELECT FROM event_projection_recovery_markers WHERE projection_key = NEW.projection_key)
          THEN RAISE EXCEPTION 'applied before its marker'; END IF; RETURN NEW; END $$`);
        await fixture.native.query(
          "CREATE TRIGGER require_marker BEFORE INSERT OR UPDATE ON event_subscription_applications FOR EACH ROW EXECUTE FUNCTION require_marker()",
        );
        expect(await fixture.stoppedBeforeSave(() => probe())).toBe("page refused");
        expect(await fixture.state()).toEqual({ checkpoint: stored, marker: 0, applied: 3 });
        // A replay would write this column again.
        await fixture.native.query("UPDATE public_presence_waitlist_signups SET utm_term='kept'");
        expect(await fixture.incumbentRequiresRecovery()).toBe(false);
        expect(await probe({ step: "recover" })).toBe("current");
        expect(await probe()).toMatch(/^applied 3 \d+$/u);
        expect((await rows(fixture.native)).map((r) => [r.signup_id, r.utm_term])).toEqual(
          ids.map((id) => [id, "kept"]),
        );
      });
    }, 600_000);

    it("replays every row a database crash emptied", async () => {
      await open(async (fixture, probe) => {
        await begin(fixture);
        expect(await fixture.stoppedBeforeSave(() => probe())).toBe("page refused");
        await fixture.crash();
        const lost = { checkpoint: stored, marker: null, applied: 3 };
        expect(await fixture.state()).toEqual(lost);
        expect(await fixture.incumbentRequiresRecovery()).toBe(true);
        // A pass refuses, and leaves no marker that would hide the loss.
        expect(await probe()).toBe("pass refused");
        expect(await fixture.state()).toEqual(lost);
        expect(await recoverUntilSettled(probe)).toBe("reset,completed");
        expect(await fixture.signups()).toEqual(ids);
        expect(await fixture.state()).toEqual({ checkpoint: 3, marker: 3, applied: 3 });
        expect(await fixture.incumbentRequiresRecovery()).toBe(false);
      });
    }, 600_000);
  });

  it("ends a page at the event whose payload fills it, and goes on from there", async () => {
    await open(async (fixture, probe) => {
      await fixture.incumbentRebuilds();
      await fixture.signUp();
      // Positions 4 and 5: the last sign-up is recorded twice more.
      await fixture.source.query(
        `INSERT INTO event_store_events (event_id,stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload,metadata,occurred_at,recorded_at,performed_by_user_id,for_account_id)
         SELECT 'evt_page_' || i, stream_id, stream_version + i, tenant_id, stream_context_name, stream_category, event_type,
           jsonb_set(payload, '{role}', CASE i WHEN 1 THEN '"buy"'::jsonb ELSE '"both"'::jsonb END), metadata, occurred_at, recorded_at, performed_by_user_id, for_account_id
         FROM event_store_events, generate_series(1, 2) i WHERE stream_id = $1 ORDER BY i`,
        ["public-presence.waitlist-signup-sig_c"],
      );
      // Two events in a row that each fill a page. The second is the first of its stream.
      await fixture.source.query(
        `UPDATE event_store_events SET payload = payload || jsonb_build_object('padding', repeat('x', 17000000))
         WHERE stream_id = ANY($1::text[]) AND stream_version = 1`,
        [["public-presence.waitlist-signup-sig_b", "public-presence.waitlist-signup-sig_c"]],
      );
      const passes = [];
      for (let i = 0; i < 4; i++) {
        passes.push(await probe());
        expect(await fixture.state()).toMatchObject({ checkpoint: [2, 3, 5, 5][i] });
      }
      expect(passes).toEqual(["applied 2 2", "applied 3 1", "applied 5 2", "applied 5 0"]);
      const native = await rows(fixture.native);
      expect(native.map((r) => [r.signup_id, r.role])).toEqual([
        ["sig_a", "sell"],
        ["sig_b", "sell"],
        ["sig_c", "both"],
      ]);
      await fixture.native.query("TRUNCATE public_presence_waitlist_signups");
      await fixture.incumbentRebuilds();
      expect(await rows(fixture.native)).toEqual(native);
    });
  }, 600_000);

  it("restarts a rebuild whose rows a database crash emptied", async () => {
    await open(async (fixture, probe) => {
      await fixture.incumbentRebuilds();
      await fixture.signUp();
      expect(await probe({ step: "rebuild" })).toBe("reset");
      expect(await fixture.stoppedBeforeSave(() => probe({ step: "recover" }))).toBe("recovery database error");
      expect(await fixture.state()).toEqual({ checkpoint: null, marker: 0, applied: 3 });
      await fixture.crash();
      expect(await recoverUntilSettled(probe)).toBe("reset,completed");
      expect(await fixture.signups()).toEqual(ids);
    });
  }, 600_000);

  it("needs recovery in exactly the states the incumbent does", async () => {
    await open(async (fixture, probe) => {
      await fixture.signUp();
      for (const checkpoint of [null, 0, 3])
        for (const marker of [null, 0, 3])
          for (const applied of [0, 3]) {
            await fixture.incumbentRebuilds();
            if (checkpoint === null) await fixture.loseCheckpoint();
            else
              await fixture.native.query("UPDATE event_subscription_checkpoints SET last_global_position=$1", [
                checkpoint,
              ]);
            if (marker === null) await fixture.loseMarker();
            else
              await fixture.native.query("UPDATE event_projection_recovery_markers SET last_global_position=$1", [
                marker,
              ]);
            if (applied === 0) await fixture.native.query("DELETE FROM event_subscription_applications");
            const state = { checkpoint, marker, applied };
            expect(await fixture.state()).toEqual(state);
            const required = checkpoint === 3 ? marker !== 3 : marker === null && applied === 3;
            expect({ ...state, required: await fixture.incumbentRequiresRecovery() }).toEqual({ ...state, required });
            expect({ ...state, step: await probe({ step: "recover" }) }).toEqual({
              ...state,
              step: required ? "reset" : "current",
            });
            if (required) expect(await recoverUntilSettled(probe)).toBe("completed");
          }
    });
  }, 600_000);
});
