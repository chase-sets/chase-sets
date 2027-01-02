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
import { module as authModule } from "../../index";

const name = "auth_user_runner_parity";
const identity = "auth-identity-user-projection";
const key = identity + ":identity:v1";
const leaseName = "projection-group:auth." + identity;
// The manifest subscription's order.
const eventTypes = [
  "identity.user.created",
  "identity.user.profile-updated",
  "identity.user.contact-method-added",
  "identity.user.contact-method-verified",
  "identity.user.auth-method-enabled",
  "identity.user.password-credential-attached",
  "identity.user.passkey-registered",
  "identity.user.social-login-linked",
  "identity.user.suspended",
  "identity.user.reactivated",
];
const roles = ["auth_user_source_reader", "auth_user_target_writer", "auth_user_lease_writer"] as const;
const schemas = [
  "auth_user_events",
  "auth_user_native",
  "auth_user_control",
  "auth_user_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.AUTH_IDENTITY_USER_RUNNER_URL,
    marker = process.env.AUTH_IDENTITY_USER_RUNNER_MARKER,
    binary = process.env.AUTH_IDENTITY_USER_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.AUTH_IDENTITY_USER_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/auth_user_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/auth_user_runner_parity$/u.test(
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
    throw new Error("invalid auth identity user runner fixture");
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
          [name, "auth-user-runner-parity:" + marker, roles, major],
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
  // Auth's full schema: the identity users and their lookups are among them.
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(authModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO auth_user_source_reader",
  );
  // A pass upserts and updates users and upserts their lookups and the
  // social login view; replay-only recovery truncates nothing. The reset
  // clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON auth_identity_users,auth_identity_user_emails,auth_identity_user_phones,auth_identity_user_social_login_links TO auth_user_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO auth_user_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO auth_user_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO auth_user_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO auth_user_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Auth's Identity user subscription from its
// manifest; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = authModule.createServices(createProjectionAwarePool(target), {});
  const matches = authModule.buildSubscriptions!(services).filter((s) => s.projectionName === identity);
  expect(matches).toHaveLength(1);
  const subscription = matches[0]!;
  expect(subscription).toMatchObject({
    subscriptionName: "auth.identity-user-projection",
    handlerKind: "projection",
    sourceContextName: "identity",
    subscriptionVersion: 1,
    eventTypes,
  });
  expect(subscription.streamPrefixes).toBeUndefined();
  expect(Object.keys(subscription.handlers)).toEqual(eventTypes);
  const runner = createSubscriptionRunner("auth", target, source, subscription);
  expect(runner).toMatchObject({ checkpointKey: key, errorPolicy: "strict-per-stream", checkpointBatchSize: 100 });
  const groups = (authModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "auth",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...authModule,
          eventSubscriptions: authModule.eventSubscriptions?.filter((s) => s.projectionName === identity),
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
  if (!result.acquired) throw new Error("incumbent could not acquire the auth identity user lease");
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
// Every column of the three owned tables and the social login view, with
// jsonb and time as the server renders them.
async function rows(db: PgQueryable) {
  const lookup = "user_id,contact_method_id,is_verified,updated_at::text AS updated_at";
  return {
    users: (
      await db.query(
        `SELECT user_id,display_name,given_name,family_name,primary_email,status,contact_methods::text AS contact_methods,
          auth_methods::text AS auth_methods,password_credential_id,passkey_credential_ids::text AS passkey_credential_ids,
          social_login_links::text AS social_login_links,updated_at::text AS updated_at FROM auth_identity_users ORDER BY user_id`,
      )
    ).rows,
    emails: (await db.query(`SELECT email,${lookup} FROM auth_identity_user_emails ORDER BY email`)).rows,
    phones: (await db.query(`SELECT phone,${lookup} FROM auth_identity_user_phones ORDER BY phone`)).rows,
    links: (
      await db.query(
        "SELECT provider_name,provider_subject,user_id,email,linked_at::text AS linked_at,updated_at::text AS updated_at FROM auth_identity_user_social_login_links ORDER BY provider_name,provider_subject",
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
  const dir = await mkdtemp(join(tmpdir(), "auth-user-runner-"));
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
        if (!(await done)) throw new Error("auth identity user runner exited without receipt");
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
  "replays stored Identity user facts into Auth natively with the incumbent's rows, lookups, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing auth identity user fixture");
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
        tenantId: "tnt_auth_user_fixture",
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
      const stream = (id: string) => "identity.user-" + id;
      const on = (id: string, kind: string, data: Record<string, unknown>, streamId = stream(id)) =>
        appendTo(streamId, "identity.user." + kind, data as JsonObject);
      const created = (id: string, data: Record<string, unknown>) =>
        on(id, "created", { userId: id, displayName: "Name " + id, givenName: "Given", familyName: "Family", ...data });
      const link = (id: string, data: Record<string, unknown>, streamId = stream(id)) =>
        on(id, "social-login-linked", { linkedAt: "2026-12-03T00:00:00.000Z", ...data }, streamId);
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "auth-user-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "auth-user-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "auth-user-incumbent", async (ctx) => {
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
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      await withProbe(config, fixture.passwords, async (probe) => {
        if (recorded.alone) expect(await recoverUntilSettled(probe)).toMatch(/completed$/u);
        note("empty", await probe());
        // Registration's own rows: a verified email lookup that usr_c's added
        // email leaves alone, and a social login view row of another user.
        for (const db of [native, inc])
          await db.query(
            `INSERT INTO auth_identity_user_emails (email,user_id,contact_method_id,is_verified,updated_at)
               VALUES ('shared@x.io','usr_reg','c_reg',true,'2026-12-01T00:00:00Z');
             INSERT INTO auth_identity_user_social_login_links (provider_name,provider_subject,user_id,email,linked_at,updated_at)
               VALUES ('google','dup','usr_other','o@x.io','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')`,
          );
        // usr_a: a fallback primary email, a duplicate-by-case added email
        // (the last one keeps the lookup), a phone, verification with and
        // without a time, repeated and missing auth methods and passkeys,
        // and a relinked, a second and a conflicting social login.
        await created("usr_a", { primaryEmail: " Ann@X.io " });
        await on("usr_a", "contact-method-added", {
          contactMethodId: "c_a2",
          contactMethodType: "email",
          value: "ANN@x.io ",
        });
        await on("usr_a", "contact-method-added", {
          contactMethodId: "c_a3",
          contactMethodType: "phone",
          value: "1 (555) 000-1111",
        });
        await on("usr_a", "contact-method-verified", {
          contactMethodId: "c_a2",
          verifiedAt: "2026-12-02T00:00:00.000Z",
        });
        await on("usr_a", "contact-method-verified", { contactMethodId: "c_a3" });
        for (const authMethod of ["password", "passkey", "password", undefined])
          await on("usr_a", "auth-method-enabled", authMethod === undefined ? {} : { authMethod });
        for (const credentialId of ["pk2", "pk1", "pk2"]) await on("usr_a", "passkey-registered", { credentialId });
        await link("usr_a", { providerName: "google", providerSubject: "s1", email: " A@x.io" });
        await link("usr_a", {
          providerName: "google",
          providerSubject: "s1",
          email: "B@x.io",
          linkedAt: "2026-12-04T00:00:00.000Z",
        });
        await link("usr_a", { providerName: "github", providerSubject: "s2", email: "g@x.io" });
        await link("usr_a", { providerName: "google", providerSubject: "dup", email: "d@x.io" });
        // usr_b: a verified primary phone method, a password, a profile
        // change, then a social login that usr_a already holds.
        await created("usr_b", {
          primaryEmail: "b@x.io",
          primaryContactMethod: {
            contactMethodId: "c_b1",
            type: "phone",
            value: "(555) 123-4567",
            verifiedAt: "2026-11-01T00:00:00.000Z",
          },
        });
        await on("usr_b", "password-credential-attached", { credentialId: "pw_b" });
        await on("usr_b", "profile-updated", { displayName: "Bee", givenName: "B", familyName: "Bee" });
        await link("usr_b", { providerName: "google", providerSubject: "s1", email: "bee@x.io" });
        await on("usr_b", "suspended", {});
        await on("usr_b", "reactivated", {});
        // usr_c: an empty primary email, a number for its name, then an
        // added email whose lookup registration's user has verified.
        await created("usr_c", { primaryEmail: "", displayName: 7 });
        await on("usr_c", "contact-method-added", {
          contactMethodId: "c_c1",
          contactMethodType: "email",
          value: "Shared@X.io",
        });
        // Updates of an unknown user touch nothing, and other types pass by.
        await on("usr_missing", "contact-method-added", {
          contactMethodId: "c_m",
          contactMethodType: "email",
          value: "m@x.io",
        });
        await on("usr_missing", "suspended", {});
        await on("usr_a", "auth-method-disabled", { authMethod: "password" });
        await appendTo("identity.account-acc_a", "identity.account.created", { accountId: "acc_a" });
        note("a", await probe());
        await ts("a");
        await parity();
        const afterA = await rows(native);
        const lookups = (list: Record<string, unknown>[], key: string) =>
          list.map((r) => [r[key], r.user_id, r.contact_method_id, r.is_verified]);
        expect(lookups(afterA.emails, "email")).toEqual([
          ["ann@x.io", "usr_a", "c_a2", true],
          ["shared@x.io", "usr_reg", "c_reg", true],
        ]);
        expect(lookups(afterA.phones, "phone")).toEqual([
          ["+15550001111", "usr_a", "c_a3", false],
          ["+15551234567", "usr_b", "c_b1", true],
        ]);
        const usrA = afterA.users.find((u) => u.user_id === "usr_a")!;
        expect([usrA.auth_methods, usrA.passkey_credential_ids]).toEqual([
          '["passkey", "password", null]',
          '["pk1", "pk2"]',
        ]);
        expect(
          (
            JSON.parse(String(usrA.social_login_links)) as {
              providerName: string;
              providerSubject: string;
              email: string;
            }[]
          ).map((l) => [l.providerName, l.providerSubject, l.email]),
        ).toEqual([
          ["github", "s2", "g@x.io"],
          ["google", "dup", "d@x.io"],
          ["google", "s1", "B@x.io"],
        ]);
        expect(afterA.links.map((l) => [l.provider_name, l.provider_subject, l.user_id, l.email])).toEqual([
          ["github", "s2", "usr_a", "g@x.io"],
          ["google", "dup", "usr_other", "o@x.io"],
          ["google", "s1", "usr_a", "b@x.io"],
        ]);
        expect(afterA.users.map((u) => [u.user_id, u.display_name, u.status, u.password_credential_id])).toEqual([
          ["usr_a", "Name usr_a", "active", null],
          ["usr_b", "Bee", "active", "pw_b"],
          ["usr_c", "7", "active", null],
        ]);
        console.info("a: creation, lookups, verification, ordered lists, social links and their conflicts");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await on("usr_c", "auth-method-enabled", { authMethod: "magic-link" });
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "auth-user-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await on("usr_c", "suspended", {});
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "auth-user-native" });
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

        // One value two users add and verify, in every order that matters: it
        // belongs to the first until only the other has verified it.
        const steps = [
          ["add first", "add second"],
          ["add first", "verify first", "add second"],
          ["add first", "verify first", "add second", "verify second"],
          ["add first", "add second", "verify second"],
          ["add first", "add second", "verify second", "verify first"],
        ] as const;
        for (const [n, order] of steps.entries()) {
          for (const who of ["first", "second"]) await created(`usr_${who}${n}`, { primaryEmail: null });
          for (const [contactMethodType, value] of [
            ["email", `held${n}@x.io`],
            ["phone", `+1555777000${n}`],
          ] as const)
            for (const step of order) {
              const [action, who] = step.split(" ");
              const contactMethodId = `c_${contactMethodType}`;
              if (action === "add")
                await on(`usr_${who}${n}`, "contact-method-added", { contactMethodId, contactMethodType, value });
              else
                await on(`usr_${who}${n}`, "contact-method-verified", {
                  contactMethodId,
                  verifiedAt: "2026-12-02T00:00:00.000Z",
                });
            }
        }
        note("w", await probe());
        await ts("w");
        await parity();
        const held = await rows(native);
        const holders = [
          ["usr_first0", false],
          ["usr_first1", true],
          ["usr_first2", true],
          ["usr_second3", true],
          ["usr_second4", true],
        ];
        expect(
          held.emails.filter((r) => String(r.email).startsWith("held")).map((r) => [r.user_id, r.is_verified]),
        ).toEqual(holders);
        expect(
          held.phones.filter((r) => String(r.phone).startsWith("+1555777")).map((r) => [r.user_id, r.is_verified]),
        ).toEqual(holders);
        console.info("w: a contact method stays with its holder until only another user has verified it");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        expect(await rows(native)).toEqual(kept);

        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The handler's throws and PostgreSQL's rejections, each on its own
        // stream: a creation without a name (deferring a later valid one), a
        // looked-up value that is not a string, a stream outside the user
        // prefix, a social login email that is not a string and an added
        // email without a method id. Each quarantines its stream while
        // usr_a keeps moving.
        await created("q1", { displayName: null, primaryEmail: "q1@x.io" });
        await created("q1", { primaryEmail: "q1@x.io" });
        await created("q2", { primaryEmail: "q2@x.io" });
        await on("q2", "contact-method-added", { contactMethodId: "c_q2", contactMethodType: "email", value: 5 });
        await on("q3", "suspended", {}, "identity.users-q3");
        await created("q4", { primaryEmail: "q4@x.io" });
        await link("q4", { providerName: "google", providerSubject: "q4", email: 4 });
        await created("q5", { primaryEmail: "q5@x.io" });
        await on("q5", "contact-method-added", { contactMethodType: "phone", value: "555 000 2222" });
        await on("usr_a", "profile-updated", { displayName: "Ann", givenName: "Ann", familyName: "A" });
        note("d", await probe());
        await ts("d");
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q2") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "auth-user-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream("q2"), ctx)).state),
            ),
          ),
        );
        await parity();
        console.info("d: the handler's throws and PostgreSQL's rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams: both replay and
        // complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        note("e-incumbent", await synced("e"));
        note("e-generation", JSON.stringify(await generation(native)));
        await parity();
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The type filter passes over two facts.
        "a=applied 28 26",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 30 1",
        "r=applied 30 28",
        "w=applied 72 42",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 72 0",
        "g-steps=reset,completed",
        "g-after=applied 72 0",
        // Two rejections and three throws, the creation q1 defers, the valid
        // creations of q2, q4 and q5 and usr_a's profile change.
        "d=applied 82 10",
        'd-blocked=[["identity.user-q1",1],["identity.user-q2",0],["identity.user-q4",0],["identity.user-q5",0],["identity.users-q3",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'auth.auth-identity-user-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
