import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it, vi } from "vitest";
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
import type { JsonObject } from "@chase-sets/primitives/json";
import { platformControlPlaneSchemaSql } from "@chase-sets/platform-runtime/control-plane";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as publicPresence } from "../../../../index";
import { stableWaitlistSignupId } from "../../domain/common";

const name = "waitlist_email_runner_parity";
// The setting both sides read of the public site their links lead to.
const ORIGIN = "https://public.example.test";
const projection = "public-presence-waitlist-transactional-email-projection";
const keys = [projection + ":public-presence:v1", projection + ":identity:v1"] as const;
const leaseName = "projection-group:public-presence." + projection;
// Signup and account facts live in separate source schemas, each with its own reader.
const roles = [
  "waitlist_email_source_reader",
  "waitlist_email_target_writer",
  "waitlist_email_lease_writer",
  "waitlist_email_identity_reader",
] as const;
const schemas = [
  "waitlist_email_events",
  "waitlist_email_native",
  "waitlist_email_control",
  "waitlist_email_identity",
  "waitlist_email_incumbent",
  "incumbent_control",
] as const;
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.WAITLIST_EMAIL_RUNNER_URL,
    marker = process.env.WAITLIST_EMAIL_RUNNER_MARKER,
    binary = process.env.WAITLIST_EMAIL_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.WAITLIST_EMAIL_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/waitlist_email_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/waitlist_email_runner_parity$/u.test(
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
    throw new Error("invalid waitlist email runner fixture");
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
          [name, "waitlist-email-runner-parity:" + marker, roles, major],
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
  const [source, native, control, identitySource, inc, otherControl] = schemas.map((schema) =>
    schemaPool(raw, schema),
  ) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  for (const events of [source, identitySource]) await events.query(composeModuleSchemaSql({ schemaSql: "" }));
  // Identity positions start past any signup position, so each checkpoint names the source its member read.
  await identitySource.query("ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH 1001");
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(publicPresence));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO waitlist_email_source_reader",
  );
  await identitySource.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO waitlist_email_identity_reader",
  );
  // Both sides have our postal address, and one address that stopped these emails.
  for (const target of [native, inc]) {
    await target.query(
      `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,value,status,effective_from,effective_until,created_at,updated_at)
        VALUES ('pol_emails','public-presence.waitlist-emails','public-presence','{ postalAddress }','{"postalAddress":"1 Example Street, Testville"}','active','2026-01-01',NULL,now(),now())`,
    );
    await target.query(
      `INSERT INTO public_presence_waitlist_email_choices (email,link_key,stopped_at,choice_version,created_at)
        VALUES ('stopped@x.test',repeat('0',64),now(),1,now())`,
    );
  }
  // A pass upserts emails into the outbox, gives an address its link key, and
  // reads the postal address and the invited signup; recovery truncates nothing.
  // The reset clears both subscriptions' ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON notification_outbox,public_presence_waitlist_email_choices TO waitlist_email_target_writer;
        GRANT SELECT,INSERT ON public_presence_waitlist_email_withheld TO waitlist_email_target_writer;
        GRANT USAGE ON notification_outbox_outbox_id_seq TO waitlist_email_target_writer;
        GRANT SELECT ON public_presence_waitlist_signups,platform_policy_documents TO waitlist_email_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO waitlist_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO waitlist_email_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO waitlist_email_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO waitlist_email_lease_writer",
  );
  return { source, identitySource, native, control, inc, otherControl, passwords };
}

type Sources = { "public-presence": PgTransactionalPool; identity: PgTransactionalPool };
// The worker builds both subscriptions and the group from Public Presence's manifest.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = publicPresence.createServices(createProjectionAwarePool(target), {});
  const matches = publicPresence.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  expect(matches.map((s) => s.sourceContextName)).toEqual(["public-presence", "identity"]);
  const runners = matches.map((s) =>
    createSubscriptionRunner("public-presence", target, sources[s.sourceContextName as keyof Sources], s),
  );
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "public-presence",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...publicPresence,
          eventSubscriptions: publicPresence.eventSubscriptions?.filter((s) => s.projectionName === projection),
          projectionGroups: publicPresence.projectionGroups?.filter((g) => g.projectionName === projection),
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "append-only-no-reset", projectionRevision: 1 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the waitlist email lease");
  return result.result;
}
async function checkpoints(db: PgQueryable) {
  return (
    await db.query(
      `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
      [projection],
    )
  ).rows;
}
// Every outbox column, by delivery. The outbox stamps created_at and updated_at
// from its own clock, so those are checked for agreement. The schedule comes
// from the facts, except where a null start leaves it to the clock. Each side
// makes its own link keys, so a link is compared by the address its key belongs to.
async function rows(db: PgQueryable) {
  const addresses = new Map(
    (
      await db.query<{ link_key: string; email: string }>(
        "SELECT link_key,email FROM public_presence_waitlist_email_choices",
      )
    ).rows.map((choice) => [choice.link_key, choice.email]),
  );
  const named = (json: unknown) =>
    String(json).replaceAll(/(?<=unsubscribe\?key=)[0-9a-f]{64}/gu, (key) => addresses.get(key) ?? key);
  return (
    await db.query(
      `SELECT delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
        source_global_position::text AS source_global_position,source_occurred_at::text AS source_occurred_at,projection_name,status,attempt_count,
        max_attempts,claim_owner_id,claimed_until,last_error,provider_name,provider_message_id,accepted_at,sent_at::text AS sent_at,
        CASE WHEN next_attempt_at=created_at THEN 'created' ELSE next_attempt_at::text END AS next_attempt_at,
        (created_at<=updated_at AND created_at > now() - interval '10 minutes') AS stamped
        FROM notification_outbox ORDER BY delivery_id`,
    )
  ).rows.map(
    (row): Record<string, unknown> => ({
      ...row,
      message_json: named(row.message_json),
      channel_json: named(row.channel_json),
    }),
  );
}
async function withheld(db: PgQueryable) {
  return (
    await db.query<{ source_event_id: string; reason: string; recent: boolean }>(
      `SELECT source_event_id,reason,withheld_at > now() - interval '10 minutes' AS recent
        FROM public_presence_waitlist_email_withheld ORDER BY source_event_id`,
    )
  ).rows;
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design.
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string; origin?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "waitlist-email-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [signups, target, control, identity] = roles.map((role, i) => {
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
      const probe = async ({ origin = ORIGIN, ...input }: ProbeInput = {}) => {
        const proc = spawn(config.binary, [], {
          env: {
            GITHUB_ACTIONS: "true",
            RUNNER_TEMP: dir,
            SystemRoot: process.env.SystemRoot,
            CHASE_SETS_PUBLIC_ORIGIN: origin,
          },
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
        proc.stdin.end(JSON.stringify({ signups, identity, target, control, marker: config.marker, ...input }));
        if (!(await done)) throw new Error("waitlist email runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 64) throw new Error("invalid runner receipt");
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
  "replays stored waitlist signups and founders windows natively into the outbox with the incumbent's emails, checkpoints, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing waitlist email fixture");
    vi.stubEnv("CHASE_SETS_PUBLIC_ORIGIN", ORIGIN);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, identitySource, native, control, inc, otherControl } = fixture;
      const sources = { "public-presence": source, identity: identitySource };
      const signupStore = createPostgresEventStore({ pool: source });
      const accountStore = createPostgresEventStore({ pool: identitySource });
      const context = {
        tenantId: "tnt_waitlist_email_fixture",
        audit: { performedByUserId: "usr_audit", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function appendTo(
        store: typeof signupStore,
        streamId: string,
        eventType: string,
        payload: Record<string, unknown>,
        traceId?: string,
      ) {
        const [fact] = await store.appendToStream({
          streamId,
          expectedVersion: "any",
          context: (traceId === undefined ? context : { ...context, trace: { traceId } }) as EventStoreContext,
          events: [{ eventType, payload: payload as JsonObject }],
        });
        return Number(fact!.globalPosition);
      }
      const signupStream = (id: string) => "public-presence.waitlist-signup-" + id;
      const accountStream = (id: string) => "identity.account-" + id;
      const recorded = (id: string, payload: Record<string, unknown>, traceId?: string) =>
        appendTo(signupStore, signupStream(id), "public-presence.waitlist-signup.recorded", payload, traceId);
      const admitted = (id: string, payload: Record<string, unknown>, traceId?: string) =>
        appendTo(signupStore, signupStream(id), "public-presence.waitlist-signup.admitted", payload, traceId);
      const opened = (id: string, payload: Record<string, unknown>, traceId?: string) =>
        appendTo(accountStore, accountStream(id), "identity.account.founders-window-opened", payload, traceId);
      const at = "2026-12-01T10:00:00.000Z";
      const window = {
        betaAccessStartedAt: "2026-12-01T00:00:00.000Z",
        foundersWindowEndsAt: "2027-01-30T00:00:00.000Z",
      };
      // The invited signup is the waitlist projection's row, which this group only reads.
      async function profile(
        email: string,
        role: string,
        games: unknown = [],
        hasStoreLink = false,
        inventorySize: string | null = null,
      ) {
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO public_presence_waitlist_signups (signup_id,email,role,email_consent_accepted_at,page_path,submitted_at,updated_at,
              games,has_store_link,inventory_size) VALUES ($1,$2,$3,$4,'/',$4,$4,$5::jsonb,$6,$7)`,
            [stableWaitlistSignupId(email), email, role, at, JSON.stringify(games), hasStoreLink, inventorySize],
          );
      }
      const ts = (db = inc, c = otherControl, owner = "waitlist-email-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "waitlist-email-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        const [n, i] = [await rows(native), await rows(inc)];
        expect(n.every((r) => r.stamped)).toBe(true);
        expect(n).toEqual(i);
        expect(await withheld(native)).toEqual(await withheld(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "waitlist-email-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      const position = async (member: 0 | 1) =>
        (await checkpoints(native)).find((c) => c.checkpoint_key === keys[member])?.pos;
      const email = async (deliveryId: string) => {
        const row = (await rows(native)).find((r) => r.delivery_id === deliveryId);
        if (!row) throw new Error("no delivery " + deliveryId);
        return {
          next: row.next_attempt_at,
          message: JSON.parse(String(row.message_json)) as {
            title: string;
            recipientAccountId?: string;
            templateData: Record<string, string>;
          },
        };
      };
      const nurture = (signup: string, step: string) => `public-presence:waitlist-nurture:${signup}:${step}`;

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        note("bad-origin", await probe({ origin: ORIGIN + "/welcome" }));
        await ts();
        await parity();

        // Signups: four scheduled emails from the recorded time, the fact's
        // own time where none is stored, an offset time whose schedule crosses
        // a year, a signup id and email that need escaping, and ids that are
        // not strings. A falsy email and an address that stopped these emails
        // write nothing; any other is the recipient as it is stored.
        await recorded("a1", { signupId: "wls_a1", email: "Seller@Example.test", recordedAt: at }, "trc_1");
        await recorded("a2", { signupId: 'wls "é"&1/#?', email: '"q"\\é@x.test' });
        await recorded("a3", { signupId: 7, email: "a3@x.test", recordedAt: "2026-12-20T23:30:00.5-05:00" }, "trc é");
        await recorded("a4", { email: "a4@x.test", recordedAt: null });
        for (const [i, falsy] of ["", null, false, 0, undefined].entries())
          await recorded("f" + i, { signupId: "wls_f" + i, ...(falsy === undefined ? {} : { email: falsy }) });
        for (const [i, value] of [" V0@X.test\n", "Stopped@x.test", "é1@x.test"].entries())
          await recorded("v" + i, { signupId: "wls_v" + i, email: value, recordedAt: at });
        // An admitted signup's wave is rendered as Number() reads it.
        for (const [i, waveNumber] of [2, " 007 ", "", null, true, 1.5, undefined].entries())
          await admitted("w" + i, {
            signupId: "wls_w" + i,
            email: `w${i}@x.test`,
            invitationId: "inv_1",
            ...(waveNumber === undefined ? {} : { waveNumber }),
          });
        await admitted("w9", { signupId: "wls_w9", waveNumber: 1 });
        // A second record of one signup rewrites its emails and keeps the
        // earlier schedule; another type and another prefix are passed over.
        await recorded("a1", { signupId: "wls_a1", email: "second@x.test", recordedAt: "2026-12-05T10:00:00.000Z" });
        await appendTo(signupStore, signupStream("a1"), "public-presence.waitlist-signup.updated", {
          email: "u@x.test",
        });
        await appendTo(signupStore, "public-presence.waitlist-referral-1", "public-presence.waitlist-signup.recorded", {
          signupId: "wls_x",
          email: "x@x.test",
          recordedAt: at,
        });

        // Founders windows: each profile the ask depends on, an account whose
        // email is no signup, a padded email that matches its signup and is
        // stored as it came, falsy emails, another type and another prefix.
        await profile("buy@x.test", "buy");
        await profile("sell@x.test", "sell");
        await profile("both@x.test", "both", ["pokemon"]);
        await profile("link@x.test", "sell", { a: 1 }, true, "");
        await profile("done@x.test", "sell", ["pokemon", "magic"], true, "under_100");
        await profile("padded@x.test", "sell", [], true, "under_100");
        await opened("buy", { ...window, recipientEmail: "buy@x.test" }, "trc_2");
        await opened("sell", { ...window, recipientEmail: "sell@x.test" });
        await opened("both", { ...window, recipientEmail: "both@x.test" });
        await opened("link", { ...window, recipientEmail: "link@x.test" });
        await opened("done", {
          recipientEmail: "done@x.test",
          betaAccessStartedAt: "2026-07-31T23:30:00-01:00",
          foundersWindowEndsAt: "2028-02-29T00:00:00.000Z",
        });
        await opened("padded", { ...window, recipientEmail: " Padded@X.TEST\n" });
        await opened("none", { ...window, recipientEmail: "none@x.test" });
        await opened("empty", { ...window, recipientEmail: "" });
        await opened("absent", window);
        await appendTo(accountStore, accountStream("buy"), "identity.account.suspended", {
          recipientEmail: "buy@x.test",
        });
        await appendTo(accountStore, "identity.accountx-1", "identity.account.founders-window-opened", {
          ...window,
          recipientEmail: "sell@x.test",
        });
        note("a", await probe());
        await ts();
        await parity();
        note("a-deliveries", String((await rows(native)).length));
        const welcome = await email(nurture("wls_a1", "welcome"));
        expect(welcome.next).toBe("2026-12-01 10:00:00+00");
        expect(welcome.message).toMatchObject({ channels: [{ to: [{ email: "second@x.test" }] }] });
        expect(welcome.message.templateData.unsubscribeLink).toMatch(
          /^https:\/\/public\.example\.test\/unsubscribe\?key=second@x\.test$/u,
        );
        expect((await email(nurture("7", "wave-approaching"))).next).toBe("2027-01-04 04:30:00.5+00");
        note(
          "a-waves",
          (
            await Promise.all(
              [0, 1, 2, 3, 4, 5, 6].map(
                async (i) => (await email("public-presence:beta-invitation:wls_w" + i)).message.title,
              ),
            )
          ).join("|"),
        );
        const founders = async (address: string, startedAt: string = window.betaAccessStartedAt) =>
          (await email(nurture(stableWaitlistSignupId(address), "wave-admitted:" + startedAt))).message;
        for (const address of ["buy@x.test", "sell@x.test", "both@x.test", "link@x.test", "padded@x.test"])
          note("a-" + address.split("@")[0], (await founders(address)).templateData.missingAsk!);
        const done = await founders("done@x.test", "2026-07-31T23:30:00-01:00");
        note("a-done", done.recipientAccountId + " " + done.templateData.intro);
        console.info("a: both subscriptions' emails, schedules, recipients, waves, profiles, skips and filters");

        // Hand both leased checkpoints to the incumbent on the native target and back.
        await profile("later@x.test", "both", [], true, "over_1000");
        await recorded("b1", { signupId: "wls_b1", email: "b1@x.test", recordedAt: at });
        await opened("later", { ...window, recipientEmail: "later@x.test" });
        note("b-incumbent", String((await ts(native, control, "waitlist-email-incumbent")).processed));
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "waitlist-email-incumbent",
          "waitlist-email-incumbent",
        ]);
        await admitted("b1", { signupId: "wls_b1", email: "b1@x.test", waveNumber: 3 });
        await opened("later", { ...window, betaAccessStartedAt: at, recipientEmail: "later@x.test" });
        note("b-native", await probe());
        expect((await checkpoints(native)).map((c) => c.owner)).toEqual([
          "waitlist-email-native",
          "waitlist-email-native",
        ]);
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step replay
        // both subscriptions over the kept rows and settle revision 1, as the
        // incumbent's own sync does. An email already sent keeps its message
        // and schedule, and another writer's row survives.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[1]]);
          await db.query(
            `UPDATE notification_outbox SET status='sent',attempt_count=1,message_json='{"sent":true}',channel_json='{"sent":true}',
              next_attempt_at='2026-12-09T00:00:00Z',sent_at='2026-12-09T00:00:00Z' WHERE delivery_id=$1`,
            [nurture("wls_a1", "welcome")],
          );
          await db.query(
            `INSERT INTO notification_outbox (delivery_id,idempotency_key,channel,message_type,criticality,correlation_id,message_json,channel_json,source_event_id,
              source_global_position,source_occurred_at,projection_name,status,attempt_count,max_attempts,next_attempt_at,created_at,updated_at)
              VALUES ('stray','stray','email','other','operational','c','{}','{}','evt_s',1,'2026-12-01T00:00:00Z','other-projection','pending',0,5,now(),now(),now())`,
          );
        }
        const kept = await rows(native);
        // A pending email of each member that another writer altered is
        // rewritten by the replay: its message, correlation and earlier
        // schedule return and its attempt limit is raised back.
        const tamper = async (targets: readonly PgQueryable[]) => {
          for (const db of targets)
            await db.query(
              `UPDATE notification_outbox SET message_json='{"tampered":true}',correlation_id='tampered',max_attempts=3,
                next_attempt_at='2027-06-01T00:00:00Z' WHERE delivery_id=ANY($1::text[])`,
              [
                [
                  nurture("wls_a1", "fee-lock"),
                  nurture(stableWaitlistSignupId("sell@x.test"), "wave-admitted:" + window.betaAccessStartedAt),
                ],
              ],
            );
          expect((await rows(native)).filter((r) => r.correlation_id === "tampered")).toHaveLength(2);
        };
        await tamper([native, inc]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await rows(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker replays the whole group over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        await tamper([native]);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        await leased(otherControl, "waitlist-email-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        await parity();
        note("g-after", await probe());
        console.info("g: an operator rebuild replays both subscriptions");

        // What was withheld stays so: one address had stopped these emails and
        // gets them again, we had no postal address and have one now, and an
        // account whose address had stopped them had no signup and has one now.
        // A rebuild replays these facts and writes an email for none.
        const everywhere = async (sql: string, values: unknown[] = []) => {
          for (const db of [native, inc]) await db.query(sql, values);
        };
        await everywhere("UPDATE platform_policy_documents SET value='{}'");
        await recorded("n1", { signupId: "wls_n1", email: "n1@x.test", recordedAt: at });
        await opened("n2", {
          ...window,
          betaAccessStartedAt: "2026-12-06T00:00:00.000Z",
          recipientEmail: "buy@x.test",
        });
        await opened("n4", {
          ...window,
          betaAccessStartedAt: "2026-12-07T00:00:00.000Z",
          recipientEmail: "stopped@x.test",
        });
        note("n", await probe());
        warn.mockClear();
        await ts();
        expect(warn).toHaveBeenCalledTimes(2);
        await parity();
        note(
          "n-withheld",
          (await withheld(native))
            .map(({ reason }) => reason)
            .sort()
            .join(),
        );
        const before = (await rows(native)).length;
        await everywhere("UPDATE platform_policy_documents SET value=$1::jsonb", [
          JSON.stringify({ postalAddress: "1 Example Street, Testville" }),
        ]);
        await everywhere(
          "UPDATE public_presence_waitlist_email_choices SET stopped_at=NULL WHERE email='stopped@x.test'",
        );
        await profile("stopped@x.test", "buy");
        note("n-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "waitlist-email-incumbent", (ctx) =>
          rebuildProjectionGroup(incumbent(inc, sources), ctx),
        );
        expect(warn).toHaveBeenCalledTimes(2);
        await parity();
        expect(await rows(native)).toHaveLength(before);
        // A new fact of the address that gets them again is written.
        await admitted("n3", { signupId: "wls_n3", email: "stopped@x.test", waveNumber: 1 });
        note("n-after", await probe());
        await ts();
        await parity();
        expect(await rows(native)).toHaveLength(before + 1);
        console.info("n: a withheld fact stays withheld in a replay");

        // Facts whose handler throws quarantine their account streams while
        // others keep moving: a recipient that is not a string or not an
        // email address, and a window with an absent or invalid date. A window
        // with no signup is skipped before its dates are read.
        await profile("q@x.test", "buy");
        await opened("q1", { ...window, recipientEmail: 5 });
        await opened("q1", { ...window, recipientEmail: "buy@x.test" });
        await opened("q2", { ...window, recipientEmail: "not an email" });
        await opened("q3", { foundersWindowEndsAt: window.foundersWindowEndsAt, recipientEmail: "q@x.test" });
        await opened("q3", { ...window, recipientEmail: "q@x.test" });
        await opened("q4", { ...window, foundersWindowEndsAt: "", recipientEmail: "buy@x.test" });
        await opened("ok", { recipientEmail: "none@x.test", betaAccessStartedAt: "" });
        await opened("later", {
          ...window,
          betaAccessStartedAt: "2026-12-02T00:00:00.000Z",
          recipientEmail: "later@x.test",
        });
        note("d", await probe());
        await ts();
        await parity();
        const blocked = async () =>
          JSON.stringify((await quarantine(native)).blocked.map((b) => [b.stream_id, b.state, b.deferred_event_count]));
        note("d-blocked", await blocked());
        // An operator's retry on each side re-applies the first fact: one
        // still throws, and one whose signup has since gone is resolved and
        // its deferred fact applied, which also writes nothing.
        const retry = async (stream: string) =>
          (
            await leased(otherControl, "waitlist-email-incumbent", (ctx) =>
              incumbent(inc, sources)
                .subscriptionRunners.find((r) => r.checkpointKey === keys[1])!
                .retryBlockedStream(stream, ctx),
            )
          ).state;
        for (const db of [native, inc])
          await db.query("DELETE FROM public_presence_waitlist_signups WHERE email='q@x.test'");
        for (const id of ["q2", "q3"]) {
          note("d-retry-" + id, await probe({ retry: accountStream(id), checkpoint: keys[1] }));
          note("d-retry-incumbent-" + id, await retry(accountStream(id)));
        }
        note("d-retry-none", await probe({ retry: signupStream("a1"), checkpoint: keys[0] }));
        note("d-retry-foreign", await probe({ retry: accountStream("q2"), checkpoint: "other:identity:v1" }));
        await parity();
        note("d-after", await blocked());
        console.info("d: throws quarantine the same account streams; retries match");

        // Values the native runner does not evaluate stall the group without
        // writing an email, and the incumbent applies each on handback.
        const accented = "É@x.test";
        await profile(accented, "buy");
        const buyer = stableWaitlistSignupId("buy@x.test");
        for (const [label, member, append, delivery] of [
          [
            "object",
            0,
            () => recorded("s1", { signupId: { a: 1 }, email: "s1@x.test", recordedAt: at }),
            nurture("[object Object]", "welcome"),
          ],
          [
            "date",
            0,
            () => recorded("s2", { signupId: "wls_s2", email: "s2@x.test", recordedAt: "1 Dec 2026 10:00 UTC" }),
            nurture("wls_s2", "welcome"),
          ],
          [
            "wave",
            0,
            () => admitted("s3", { signupId: "wls_s3", email: "s3@x.test", waveNumber: "0x10" }),
            "public-presence:beta-invitation:wls_s3",
          ],
          [
            "case",
            1,
            () => opened("s4", { ...window, recipientEmail: accented }),
            nurture(stableWaitlistSignupId(accented), "wave-admitted:" + window.betaAccessStartedAt),
          ],
          [
            "day",
            1,
            () => opened("s6", { ...window, betaAccessStartedAt: "2026-12-04", recipientEmail: "buy@x.test" }),
            nurture(buyer, "wave-admitted:2026-12-04"),
          ],
          [
            "null",
            1,
            () => opened("s5", { ...window, betaAccessStartedAt: null, recipientEmail: "buy@x.test" }),
            nurture(buyer, "wave-admitted:null"),
          ],
        ] as const) {
          const before = { rows: await rows(native), quarantine: await quarantine(native) };
          const stalledAt = await append();
          note("s-" + label, await probe());
          expect(await position(member)).toBe(String(stalledAt - 1));
          expect((await ledger(native)).filter((l) => l.status === "transient")).toMatchObject([
            { projection_key: keys[member], global_position: String(stalledAt) },
          ]);
          expect({ rows: await rows(native), quarantine: await quarantine(native) }).toEqual(before);
          note("s-" + label + "-incumbent", String((await ts(native, control, "waitlist-email-incumbent")).processed));
          note("s-" + label + "-resume", await probe());
          await ts();
          await parity();
          const written = await email(delivery);
          // An invitation is available when its fact occurred, which is the clock's.
          const next = label === "wave" ? "occurred" : written.next;
          note(
            "s-" + label + "-row",
            JSON.stringify([written.message.title, next, written.message.templateData.intro]),
          );
        }
        console.info("s: each value the native runner does not evaluate stalls it and hands back");

        // An empty recorded time throws: its signup stream is quarantined, its
        // later fact deferred, another signup moves on, and the account
        // subscription waits behind the blocked one on both sides.
        await recorded("p1", { signupId: "wls_p1", email: "p1@x.test", recordedAt: "" });
        await admitted("p1", { signupId: "wls_p1", email: "p1@x.test", waveNumber: 1 });
        await recorded("p2", { signupId: "wls_p2", email: "p2@x.test", recordedAt: at });
        await opened("later", {
          ...window,
          betaAccessStartedAt: "2026-12-03T00:00:00.000Z",
          recipientEmail: "later@x.test",
        });
        note("e", await probe());
        await ts();
        await parity();
        note("e-blocked", await blocked());
        console.info("e: a signup throw quarantines on both and halts the account subscription");

        // A lost marker with blocked streams and the stalled facts in the
        // history: neither side completes its rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keys[0]]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        note("h-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        console.info("h: a replay with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each member's receipt is checkpoint:processed:blocked, signups then
      // accounts; account positions start at 1001. A refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0",
        "bad-origin=pass refused",
        "a=applied 23:21:0 1011:9:0",
        "a-deliveries=37",
        "a-waves=Your Chase Sets beta wave 2 invite|Your Chase Sets beta wave 7 invite|Your Chase Sets beta wave 0 invite|Your Chase Sets beta wave 0 invite|Your Chase Sets beta wave 1 invite|Your Chase Sets beta wave 1.5 invite|Your Chase Sets beta wave NaN invite",
        "a-buy=Your wave-placement profile is complete. Start with the first-listing walkthrough when you are ready.",
        "a-sell=One quick ask before you start: add the games you sell, your inventory-size range, and an optional TCGplayer or eBay store link so we can finish your wave-placement profile.",
        "a-both=One quick ask before you start: add your inventory-size range and an optional TCGplayer or eBay store link so we can finish your wave-placement profile.",
        "a-link=One quick ask before you start: add the games you sell and your inventory-size range so we can finish your wave-placement profile.",
        "a-padded=One quick ask before you start: add the games you sell so we can finish your wave-placement profile.",
        "a-done=done Your window starts August 1, 2026 and ends February 29, 2028. Listings confirmed before it ends lock a 0% marketplace sales fee.",
        "b-incumbent=2",
        "b-native=applied 25:1:0 1013:1:0",
        "f-steps=reset,completed 25:23:0 1013:11:0",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 25:0:0 1013:0:0",
        "g-steps=reset,completed 25:23:0 1013:11:0",
        "g-after=applied 25:0:0 1013:0:0",
        "n=applied 26:1:0 1015:2:0",
        "n-withheld=no-postal-address,no-postal-address,no-signup,no-signup,stopped",
        "n-steps=reset,completed 26:24:0 1015:13:0",
        "n-after=applied 27:1:0 1015:0:0",
        "d=applied 27:0:0 1023:8:4",
        'd-blocked=[["identity.account-q1","blocked",1],["identity.account-q2","blocked",0],["identity.account-q3","blocked",1],["identity.account-q4","blocked",0]]',
        "d-retry-q2=still blocked",
        "d-retry-incumbent-q2=still-blocked",
        "d-retry-q3=resolved",
        "d-retry-incumbent-q3=resolved",
        "d-retry-none=already resolved",
        "d-retry-foreign=retry refused",
        'd-after=[["identity.account-q1","blocked",1],["identity.account-q2","blocked",0],["identity.account-q3","resolved",1],["identity.account-q4","blocked",0]]',
        "s-object=page refused",
        "s-object-incumbent=1",
        "s-object-resume=applied 28:0:0 1023:0:3",
        's-object-row=["Welcome to Chase Sets early access","2026-12-01 10:00:00+00","You are on the waitlist. Access is by invitation, in numbered beta invite waves. Being on the list does not guarantee an invitation, and no launch or wave dates are promised."]',
        "s-date=page refused",
        "s-date-incumbent=1",
        "s-date-resume=applied 29:0:0 1023:0:3",
        's-date-row=["Welcome to Chase Sets early access","2026-12-01 10:00:00+00","You are on the waitlist. Access is by invitation, in numbered beta invite waves. Being on the list does not guarantee an invitation, and no launch or wave dates are promised."]',
        "s-wave=page refused",
        "s-wave-incumbent=1",
        "s-wave-resume=applied 30:0:0 1023:0:3",
        's-wave-row=["Your Chase Sets beta wave 16 invite","occurred","Create your Chase Sets account with this email to enter the beta."]',
        "s-case=page refused",
        "s-case-incumbent=1",
        "s-case-resume=applied 30:0:0 1024:0:3",
        's-case-row=["Your Chase Sets beta access is open","2026-12-01 00:00:00+00","Your window starts December 1, 2026 and ends January 30, 2027. Listings confirmed before it ends lock a 0% marketplace sales fee."]',
        "s-day=page refused",
        "s-day-incumbent=1",
        "s-day-resume=applied 30:0:0 1025:0:3",
        's-day-row=["Your Chase Sets beta access is open","2026-12-04 00:00:00+00","Your window starts December 4, 2026 and ends January 30, 2027. Listings confirmed before it ends lock a 0% marketplace sales fee."]',
        "s-null=page refused",
        "s-null-incumbent=1",
        "s-null-resume=applied 30:0:0 1026:0:3",
        's-null-row=["Your Chase Sets beta access is open","created","Your window starts January 1, 1970 and ends January 30, 2027. Listings confirmed before it ends lock a 0% marketplace sales fee."]',
        "e=applied 33:3:1",
        'e-blocked=[["identity.account-q1","blocked",1],["identity.account-q2","blocked",0],["identity.account-q3","resolved",1],["identity.account-q4","blocked",0],["public-presence.waitlist-signup-p1","blocked",1]]',
        "h-steps=reset,recovery database error",
        "h-incumbent=Projection group 'public-presence.public-presence-waitlist-transactional-email-projection' cannot complete rebuild with blocked streams.",
        'h-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  },
  600_000,
);
