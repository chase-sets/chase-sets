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
import { module as identityModule } from "../../../index";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../../account-capabilities/api/authority";
import { socialLoginLinkKey } from "../api/social-login-ownership";

const name = "user_runner_parity";
const identity = "identity-user-projection";
const key = identity + ":identity:v1";
const leaseName = "projection-group:identity." + identity;
const eventTypes = [
  "identity.user.auth-method-disabled",
  "identity.user.auth-method-enabled",
  "identity.user.contact-method-added",
  "identity.user.contact-method-verified",
  "identity.user.created",
  "identity.user.passkey-registered",
  "identity.user.password-credential-attached",
  "identity.user.profile-updated",
  "identity.user.reactivated",
  "identity.user.social-login-linked",
  "identity.user.suspended",
];
const roles = ["user_source_reader", "user_target_writer", "user_lease_writer"] as const;
const schemas = ["user_events", "user_native", "user_control", "user_incumbent", "incumbent_control"] as const;

function configuration() {
  const url = process.env.IDENTITY_USER_RUNNER_URL,
    marker = process.env.IDENTITY_USER_RUNNER_MARKER,
    binary = process.env.IDENTITY_USER_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.IDENTITY_USER_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url && /^postgresql:\/\/user_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/user_runner_parity$/u.test(url)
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
    throw new Error("invalid user runner fixture");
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
          [name, "user-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(identityModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO user_source_reader",
  );
  // A pass reads, upserts and updates users, their social links and their
  // email and phone lookups; the reset truncates all four. It clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON identity_users,identity_user_emails,identity_user_phones,identity_user_social_login_links TO user_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO user_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO user_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO user_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO user_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Identity's own user subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = identityModule.createServices(createProjectionAwarePool(target), {
    capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
  });
  const sets = identityModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("identity", target, source, {
    subscriptionName: "identity." + identity,
    handlerKind: "projection",
    sourceContextName: "identity",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["identity."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("identity", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Identity declares its groups in context.json rather than building them.
  expect("buildProjectionGroups" in identityModule).toBe(false);
  const groups = (identityModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "identity",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...identityModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the user lease");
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
// Timestamps as the server renders them; jsonb as its canonical text.
async function rows(db: PgQueryable) {
  return {
    users: (
      await db.query(
        'SELECT user_id,display_name,given_name,family_name,primary_email,status,contact_methods::text AS contact_methods,auth_methods::text AS auth_methods,password_credential_id,passkey_credential_ids::text AS passkey_credential_ids,social_login_links::text AS social_login_links,updated_at::text AS updated_at FROM identity_users ORDER BY user_id COLLATE "C"',
      )
    ).rows,
    emails: (
      await db.query(
        'SELECT email,user_id,contact_method_id,is_verified,updated_at::text AS updated_at FROM identity_user_emails ORDER BY email COLLATE "C"',
      )
    ).rows,
    phones: (
      await db.query(
        'SELECT phone,user_id,contact_method_id,is_verified,updated_at::text AS updated_at FROM identity_user_phones ORDER BY phone COLLATE "C"',
      )
    ).rows,
    links: (
      await db.query(
        'SELECT provider_name,provider_subject,user_id,email,linked_at::text AS linked_at,updated_at::text AS updated_at FROM identity_user_social_login_links ORDER BY provider_name COLLATE "C",provider_subject COLLATE "C"',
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
  stderr: string[],
) {
  const dir = await mkdtemp(join(tmpdir(), "user-runner-"));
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
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 55_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stderr.setEncoding("utf8");
        let errors = "";
        proc.stderr.on("data", (chunk: string) => {
          if (errors.length < 4096) errors += chunk;
        });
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
        if (!(await done)) throw new Error("user runner exited without receipt");
        if (errors) stderr.push(errors);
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
  "replays stored user facts natively with the incumbent's users, lookups, links, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing user fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_user_fixture",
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
      const stream = (userId: string) => "identity.user-" + userId;
      const on = (userId: string, type: string, payload: Record<string, unknown> = {}, streamId = stream(userId)) =>
        appendTo(streamId, "identity.user." + type, payload as JsonObject);
      const created = (userId: string, payload: Record<string, unknown> = {}, streamId = stream(userId)) =>
        on(
          userId,
          "created",
          { userId, displayName: "User " + userId, givenName: "G", familyName: "F", ...payload },
          streamId,
        );
      const ts = (db = inc, c = otherControl, owner = "user-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "user-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const both = async (sql: string) => {
        for (const db of [native, inc]) await db.query(sql);
      };
      const receipts: string[] = [];
      const note = (label: string, receipt: string) => {
        receipts.push(label + "=" + receipt);
        return receipt;
      };
      const stderr: string[] = [];
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const at = "2026-12-01T10:00:00.000Z";

      await withProbe(
        config,
        fixture.passwords,
        async (probe) => {
          note("empty", await probe());
          // Creation with a primary email, with a primary contact method that
          // wins over its email, and with neither; a profile update binding a
          // number and a boolean; contact methods added and verified (one
          // without verifiedAt), two of whose values another user already has; auth methods and passkeys sorted with mixed case,
          // digits and punctuation; a password credential; suspension and
          // reactivation; social links replaced and sorted, and a second
          // user's link to the same subject, whose view row stays the first
          // user's; a contact method on an unknown user; a creation on another
          // Identity stream (created reads no stream id); a fact outside the
          // prefix and another type.
          await created("usr_1", { primaryEmail: " Ann@X.co " });
          await created("usr_2", {
            primaryEmail: "b@x.co",
            primaryContactMethod: {
              contactMethodId: "cm_p2",
              type: "phone",
              value: "(555) 123-4567",
              verifiedAt: null,
            },
          });
          await created("usr_3", { primaryEmail: null });
          await created("usr_c");
          await created("usr_o");
          await on("usr_1", "profile-updated", { displayName: "Ann B", givenName: 7, familyName: true });
          await on("usr_1", "contact-method-added", {
            contactMethodId: "cm_2",
            contactMethodType: "phone",
            value: "555.123.4567",
          });
          await on("usr_1", "contact-method-verified", { contactMethodId: "usr_1-primary-email", verifiedAt: at });
          await on("usr_2", "contact-method-verified", { contactMethodId: "cm_p2" });
          await on("usr_2", "contact-method-added", {
            contactMethodId: "cm_3",
            contactMethodType: "email",
            value: "ANN@x.co",
          });
          for (const authMethod of ["password", "passkey", "magic-link", "password", "social-login"])
            await on("usr_1", "auth-method-enabled", { authMethod });
          await on("usr_1", "auth-method-disabled", { authMethod: "magic-link" });
          await on("usr_1", "auth-method-disabled", { authMethod: 4 });
          for (const credentialId of ["Cred_b", "cred-A", "10", "9", "_x", "Cred_b"])
            await on("usr_1", "passkey-registered", { credentialId });
          await on("usr_1", "password-credential-attached", { credentialId: "pwd_1" });
          await on("usr_3", "suspended");
          await on("usr_3", "reactivated");
          const link = (providerName: string, providerSubject: string, email: string, linkedAt = at) => ({
            providerName,
            providerSubject,
            email,
            linkedAt,
          });
          await on("usr_1", "social-login-linked", link("google", "Sub-B", " A@X.co "));
          await on("usr_1", "social-login-linked", { ...link("facebook", "z", "z@x.co"), note: 1.5 });
          await on("usr_1", "social-login-linked", link("google", "sub-a", "a@x.co"));
          await on("usr_1", "social-login-linked", link("google", "Sub-B", "new@x.co", "2026-12-02T10:00:00.000Z"));
          await on("usr_2", "social-login-linked", link("google", "Sub-B", "b@x.co"));
          await on("usr_x", "contact-method-added", {
            contactMethodId: "cm_x",
            contactMethodType: "email",
            value: "x@x.co",
          });
          await created("usr_g", {}, "identity.account-acc_1");
          await created("usr_z", {}, "identitys.user-usr_z");
          await on("usr_1", "viewed", { displayName: "x" });
          note("a", await probe());
          await ts();
          await parity();
          const a = await rows(native);
          expect(a.users.map((u) => [u.user_id, u.display_name, u.given_name, u.family_name, u.status])).toEqual([
            ["usr_1", "Ann B", "7", "true", "active"],
            ["usr_2", "User usr_2", "G", "F", "active"],
            ["usr_3", "User usr_3", "G", "F", "active"],
            ["usr_c", "User usr_c", "G", "F", "active"],
            ["usr_g", "User usr_g", "G", "F", "active"],
            ["usr_o", "User usr_o", "G", "F", "active"],
          ]);
          const usr1 = a.users[0]!;
          expect(JSON.parse(String(usr1.auth_methods))).toEqual(["passkey", "password", "social-login"]);
          expect(JSON.parse(String(usr1.passkey_credential_ids))).toEqual(["_x", "10", "9", "Cred_b", "cred-A"]);
          expect(
            JSON.parse(String(usr1.social_login_links)).map(
              (l: { providerName: string; providerSubject: string }) => l.providerName + ":" + l.providerSubject,
            ),
          ).toEqual(["facebook:z", "google:sub-a", "google:Sub-B"]);
          expect(a.links.map((l) => [l.provider_name, l.provider_subject, l.user_id, l.email])).toEqual([
            ["facebook", "z", "usr_1", "z@x.co"],
            ["google", "Sub-B", "usr_1", "new@x.co"],
            ["google", "sub-a", "usr_1", "a@x.co"],
          ]);
          // Each value stays with the user who had it, and a method verified
          // without verifiedAt reads as verified.
          expect(a.emails.map((e) => [e.email, e.user_id, e.contact_method_id, e.is_verified])).toEqual([
            ["ann@x.co", "usr_1", "usr_1-primary-email", true],
            ["x@x.co", "usr_x", "cm_x", false],
          ]);
          expect(a.phones.map((p) => [p.phone, p.user_id, p.contact_method_id, p.is_verified])).toEqual([
            ["+15551234567", "usr_2", "cm_p2", true],
          ]);
          console.info("a: creation, profiles, contact methods and lookups, sorted lists, links and filters");
          // The conflicting link signals the same fields on both sides, without the subject.
          const signalled = stderr
            .flatMap((text) => text.split("\n"))
            .filter((line) => line.startsWith("social_login_link_conflict "));
          expect(signalled).toHaveLength(1);
          const expected = {
            providerName: "google",
            linkKey: socialLoginLinkKey("google", "Sub-B"),
            userIds: ["usr_1", "usr_2"],
          };
          expect(JSON.parse(signalled[0]!.slice("social_login_link_conflict ".length))).toEqual(expected);
          expect(warn).toHaveBeenCalledWith("social_login_link_conflict", expected);
          expect(signalled[0]).not.toContain("Sub-B");

          // Hand the leased checkpoint to the incumbent on the native target and back.
          await on("usr_2", "suspended");
          const before = await token(control);
          note("b-incumbent", String((await ts(native, control, "user-incumbent")).processed));
          expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
          expect(await checkpoint(native)).toMatchObject({ owner: "user-incumbent" });
          await on("usr_2", "reactivated");
          const handedBack = await token(control);
          note("b-native", await probe());
          expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
          expect(await checkpoint(native)).toMatchObject({ owner: "user-native" });
          await ts();
          await parity();
          console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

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
          await ts();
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

          // A lost recovery marker makes the native step truncate and replay to
          // the incumbent's rows, then settle revision 1, as the incumbent's own
          // sync does on its target. A stray row in each table on each side
          // shows the truncate ran.
          await both("DELETE FROM event_projection_recovery_markers WHERE projection_key='" + key + "'");
          await both(
            "INSERT INTO identity_users (user_id,display_name,given_name,family_name,status) VALUES ('usr_stray','s','s','s','active')",
          );
          await both(
            "INSERT INTO identity_user_emails (email,user_id,contact_method_id) VALUES ('stray@x.co','usr_stray','cm_s')",
          );
          await both(
            "INSERT INTO identity_user_phones (phone,user_id,contact_method_id) VALUES ('+10000000000','usr_stray','cm_s')",
          );
          await both(
            "INSERT INTO identity_user_social_login_links (provider_name,provider_subject,user_id,email,linked_at) VALUES ('google','stray','usr_stray','s',now())",
          );
          note("f-steps", await recoverUntilSettled(probe));
          let settled = "completed";
          await leased(otherControl, "user-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, source).group, ctx),
          ).catch((error: unknown) => {
            settled = error instanceof Error ? error.message : "rejected";
          });
          note("f-incumbent", settled);
          await parity();
          const replayed = await rows(native);
          for (const table of Object.values(replayed)) expect(JSON.stringify(table)).not.toContain("usr_stray");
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
          await native.query("CREATE TABLE user_dependent (user_id text REFERENCES identity_users (user_id))");
          const serving = await generation(native);
          note("h-rebuild", await probe({ step: "rebuild" }));
          expect(await rows(native)).toEqual(kept);
          expect(await generation(native)).toEqual(serving);
          await native.query("DROP TABLE user_dependent");
          console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

          // PostgreSQL's rejections and the handlers' throws: a creation
          // without a display name, a link at an invalid time, an email method
          // whose value is not a string, a link without an email, and a
          // suspension outside the user prefix. Each quarantines its stream and
          // defers later facts, while another stream keeps moving.
          await created("usr_q1", { displayName: undefined });
          await on("usr_q1", "suspended");
          await on("usr_1", "social-login-linked", link("google", "late", "l@x.co", "not a time"));
          await on("usr_q2", "contact-method-added", { contactMethodId: "cm_q", contactMethodType: "email", value: 5 });
          await on("usr_q3", "social-login-linked", { providerName: "google", providerSubject: "q3" });
          await on("usr_q4", "suspended", {}, "identity.usr-q4");
          await on("usr_3", "suspended");
          note("d", await probe());
          await ts();
          await parity();
          note(
            "d-blocked",
            JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
          );
          // An operator's retry on each side re-applies the same fact, which
          // still fails; retry counts match too.
          note("d-retry", await probe({ retry: stream("usr_1") }));
          note("d-retry-none", await probe({ retry: stream("none_blocked") }));
          const retried = await leased(otherControl, "user-incumbent", (ctx) =>
            incumbent(inc, source).runner.retryBlockedStream(stream("usr_1"), ctx),
          );
          note("d-retry-incumbent", String(retried.state));
          await parity();
          console.info("d: PostgreSQL rejections and the handlers' throws quarantine the same streams; retries match");

          // An array member (a PostgreSQL array literal), an object member (its
          // JSON.stringify text) and a numeric passkey id on a user without
          // passkeys (which the incumbent stores without comparing): the
          // incumbent writes each; the native runner stalls the group without
          // writing, and the incumbent applies each on handback.
          const cases = [
            [
              "c",
              () => on("usr_c", "profile-updated", { displayName: ["x"], givenName: "G", familyName: "F" }),
              "usr_c",
              { display_name: '{"x"}' },
            ],
            [
              "o",
              () => on("usr_o", "password-credential-attached", { credentialId: { k: "v" } }),
              "usr_o",
              { password_credential_id: '{"k":"v"}' },
            ],
            [
              "p",
              () => on("usr_3", "passkey-registered", { credentialId: 5 }),
              "usr_3",
              { passkey_credential_ids: "[5]" },
            ],
          ] as const;
          for (const [label, append, userId, stored] of cases) {
            const ledgerBefore = await ledger(native);
            const blockedBefore = (await quarantineDetail(native)).blocked;
            const rowsBefore = await rows(native);
            const position = await append();
            note(label + "-native", await probe());
            expect((await checkpoint(native)).pos).toBe(String(position - 1));
            const stalled = await ledger(native);
            expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
            expect(stalled.slice(ledgerBefore.length)).toMatchObject([
              { global_position: String(position), status: "transient" },
            ]);
            // The stall quarantines no stream and leaves the rows unwritten.
            expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
            expect(await rows(native)).toEqual(rowsBefore);
            note(label + "-incumbent", String((await ts(native, control, "user-incumbent")).processed));
            note(label + "-resume", await probe());
            await ts();
            await parity();
            expect((await rows(native)).users.find((u) => u.user_id === userId)).toMatchObject(stored);
          }
          console.info(
            "c, o, p: array and object binds and a non-string passkey stall the native group; the incumbent applies them on handback",
          );

          // A lost recovery marker with blocked streams and the stalled facts in
          // the history: both truncate and replay and complete no rebuild.
          await both("DELETE FROM event_projection_recovery_markers WHERE projection_key='" + key + "'");
          note("e-steps", await recoverUntilSettled(probe));
          let incumbentRebuild = "completed";
          await leased(otherControl, "user-incumbent", (ctx) =>
            syncProjectionGroup(incumbent(inc, source).group, ctx),
          ).catch((error: unknown) => {
            incumbentRebuild = error instanceof Error ? error.message : "rejected";
          });
          note("e-incumbent", incumbentRebuild);
          const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
          expect(await generation(native)).toEqual(stalledGeneration);
          expect(await generation(inc)).toEqual(stalledGeneration);
          // The native replay stops at the first stalled fact; the incumbent's
          // goes on, so only the users before those facts are compared. The
          // stalled facts touch no lookup or link.
          const stalledUsers = ["usr_c", "usr_o", "usr_3"];
          const without = (all: Awaited<ReturnType<typeof rows>>) => ({
            ...all,
            users: all.users.filter((u) => !stalledUsers.includes(String(u.user_id))),
          });
          expect(without(await rows(native))).toEqual(without(await rows(inc)));
          // Each side took one operator retry above, so retry counts match too.
          expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
          console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
        },
        stderr,
      );
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The stream and type filters pass over two facts.
        "a=applied 35 33",
        "b-incumbent=1",
        "b-native=applied 37 1",
        "w=applied 79 42",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 79 0",
        "g-steps=reset,completed",
        "g-after=applied 79 0",
        "h-rebuild=recovery stalled",
        "d=applied 86 7",
        'd-blocked=[["identity.user-usr_1",0],["identity.user-usr_q1",1],["identity.user-usr_q2",0],["identity.user-usr_q3",0],["identity.usr-q4",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 87 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 88 0",
        "p-native=page refused",
        "p-incumbent=1",
        "p-resume=applied 89 0",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'identity.identity-user-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      warn.mockRestore();
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
