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
import { module as identityModule } from "../../../index";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../../account-capabilities/api/authority";

const name = "account_runner_parity";
const identity = "identity-account-projection";
const key = identity + ":identity:v1";
const leaseName = "projection-group:identity." + identity;
const eventTypes = [
  "identity.account.badge-assigned",
  "identity.account.badge-removed",
  "identity.account.closed",
  "identity.account.created",
  "identity.account.founders-window-opened",
  "identity.account.profile-updated",
  "identity.account.reactivated",
  "identity.account.suspended",
];
const roles = ["account_source_reader", "account_target_writer", "account_lease_writer"] as const;
const schemas = [
  "account_events",
  "account_native",
  "account_control",
  "account_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.IDENTITY_ACCOUNT_RUNNER_URL,
    marker = process.env.IDENTITY_ACCOUNT_RUNNER_MARKER,
    binary = process.env.IDENTITY_ACCOUNT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.IDENTITY_ACCOUNT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/account_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/account_runner_parity$/u.test(url)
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
    throw new Error("invalid account runner fixture");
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
          [name, "account-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO account_source_reader",
  );
  // A pass upserts and updates accounts and reads their badges; the reset
  // truncates the one owned table and needs nothing on registration's
  // reservations. It clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON identity_accounts TO account_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO account_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO account_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO account_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO account_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Identity's own account subscription from its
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
  if (!result.acquired) throw new Error("incumbent could not acquire the account lease");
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
// Timestamps as the server renders them.
async function rows(db: PgQueryable) {
  return {
    accounts: (
      await db.query(
        `SELECT account_id,name,display_name,account_type,status,badges::text AS badges,founder_number,
           founders_window_started_at::text AS window_start,founders_window_ends_at::text AS window_end,
           last_enforcement_action_id,last_enforcement_reason,last_enforcement_reference::text AS reference,
           last_enforcement_at::text AS enforced_at,last_global_position::text AS position,updated_at::text AS updated_at
         FROM identity_accounts ORDER BY account_id`,
      )
    ).rows,
    reservations: (
      await db.query(
        "SELECT display_name_key,account_id,display_name,operation_key FROM identity_account_display_name_reservations ORDER BY display_name_key",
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
  const dir = await mkdtemp(join(tmpdir(), "account-runner-"));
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
        if (!(await done)) throw new Error("account runner exited without receipt");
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
  "replays stored account facts natively with the incumbent's accounts, badges, enforcement, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing account fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_account_fixture",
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
      const stream = (accountId: string) => "identity.account-" + accountId;
      const ulid = (last: string) => "01J" + "0".repeat(22) + last;
      // As a released stock reservation names the request it opens.
      const supportRequestId = "sup_0123456789abcdef0123456789";
      const enforcement = (reason: string, reference: unknown, last = "A") =>
        ({
          enforcement: { version: 1, enforcementActionId: "enf_" + ulid(last), reason, reference },
        }) as JsonObject;
      const created = (accountId: string, payload: Record<string, unknown> = {}, streamId = stream(accountId)) =>
        appendTo(streamId, "identity.account.created", {
          accountId,
          name: "Name " + accountId,
          displayName: "Display " + accountId,
          accountType: "personal",
          ...payload,
        } as JsonObject);
      const on =
        (type: string) =>
        (accountId: string, payload: unknown, streamId = stream(accountId)) =>
          appendTo(streamId, "identity.account." + type, payload as JsonObject);
      const profileUpdated = on("profile-updated");
      const suspended = on("suspended");
      const reactivated = on("reactivated");
      const closed = on("closed");
      const windowOpened = on("founders-window-opened");
      const assigned = on("badge-assigned");
      const removed = on("badge-removed");
      const ts = (db = inc, c = otherControl, owner = "account-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "account-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      const both = async (sql: string) => {
        for (const db of [native, inc]) await db.query(sql);
      };
      const account = async (accountId: string) =>
        (await rows(native)).accounts.find((a) => a.account_id === accountId);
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
        // Creation (one with numbers and booleans bound as text), profile
        // updates (one before its account exists), a suspension with a support
        // request reference, a legacy reactivation with no enforcement, a
        // closure without a reference, the founders window, badges assigned
        // and removed (a repeat, a non-string removal and an unknown
        // account), a null founder number, a creation on another Identity
        // stream, a fact outside the prefix and another type.
        await created("acc_a");
        await created("acc_b", { name: 7, accountType: true });
        await profileUpdated("acc_a", { name: "A2", displayName: "Display A2" });
        await profileUpdated("acc_c", { name: "C0", displayName: "Display C0" });
        await suspended("acc_a", enforcement("policy-violation", { kind: "support-request", supportRequestId }));
        await reactivated("acc_a", {});
        await closed("acc_b", enforcement("seller-requested", null, "C"));
        await windowOpened("acc_a", {
          betaAccessStartedAt: "2026-12-01T00:00:00Z",
          foundersWindowEndsAt: "2027-01-30T00:00:00Z",
        });
        await assigned("acc_a", { badgeKey: "trusted-seller" });
        await assigned("acc_a", { badgeKey: "founding-account", founderNumber: 7 });
        await assigned("acc_a", { badgeKey: "manual-payout-review" });
        await assigned("acc_a", { badgeKey: "trusted-seller" });
        await removed("acc_a", { badgeKey: "manual-payout-review" });
        await removed("acc_a", { badgeKey: 5 });
        await assigned("acc_x", { badgeKey: "trusted-seller" });
        await removed("acc_b", { badgeKey: "founding-account" });
        await created("acc_c");
        await assigned("acc_c", { badgeKey: "founding-account", founderNumber: null });
        await created("acc_d", {}, "identity.user-usr_1");
        await created("acc_z", {}, "identitys.account-acc_z");
        await appendTo(stream("acc_a"), "identity.account.viewed", { accountId: "acc_a" });
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(
          a.accounts.map((r) => [r.account_id, r.name, r.account_type, r.status, r.badges, r.founder_number]),
        ).toEqual([
          ["acc_a", "A2", "personal", "active", '["founding-account", "trusted-seller"]', 7],
          ["acc_b", "7", "true", "closed", "[]", null],
          ["acc_c", "Name acc_c", "personal", "active", '["founding-account"]', null],
          ["acc_d", "Name acc_d", "personal", "active", "[]", null],
        ]);
        expect(a.accounts[0]).toMatchObject({
          last_enforcement_action_id: "enf_" + ulid("A"),
          last_enforcement_reason: "policy-violation",
          reference: `{"kind": "support-request", "supportRequestId": "${supportRequestId}"}`,
        });
        expect(a.accounts[1]).toMatchObject({
          last_enforcement_action_id: "enf_" + ulid("C"),
          last_enforcement_reason: "seller-requested",
          reference: null,
        });
        console.info("a: create, profile, enforcement, founders window, badges, scalars and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await profileUpdated("acc_b", { name: "B2", displayName: "Display B2" });
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "account-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "account-incumbent" });
        await assigned("acc_b", { badgeKey: "manual-payout-review" });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "account-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A stored set with unknown and repeated keys: a removal keeps the
        // known keys in order with the repeat, and an assignment sorts a
        // unique set. A stored position ahead of the fact's guards an
        // enforcement update on both sides.
        await both(
          `UPDATE identity_accounts SET badges = '["trusted-seller", 3, "gold", "trusted-seller", "founding-account"]' WHERE account_id = 'acc_c'`,
        );
        await both("UPDATE identity_accounts SET last_global_position = 1000000 WHERE account_id = 'acc_b'");
        await removed("acc_c", { badgeKey: "gold" });
        note("s-removed", await probe());
        await ts();
        await parity();
        expect((await account("acc_c"))?.badges).toBe('["trusted-seller", "trusted-seller", "founding-account"]');
        await assigned("acc_c", { badgeKey: "manual-payout-review" });
        await reactivated("acc_b", enforcement("appeal-upheld", null, "D"));
        note("s-assigned", await probe());
        await ts();
        await parity();
        expect(await account("acc_c")).toMatchObject({
          badges: '["founding-account", "manual-payout-review", "trusted-seller"]',
        });
        expect(await account("acc_b")).toMatchObject({ status: "closed", position: "1000000" });
        console.info("s: stored badge sets and the position guard");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray account on each side shows the
        // truncate ran; a registration's display-name reservation, which is
        // not the projection's output, survives it on both.
        await both("DELETE FROM event_projection_recovery_markers WHERE projection_key='" + key + "'");
        await both(
          "INSERT INTO identity_accounts (account_id,name,display_name,account_type,status) VALUES ('acc_stray','Stray','Stray','personal','active')",
        );
        await both(
          "INSERT INTO identity_account_display_name_reservations (display_name_key,account_id,display_name,operation_key) VALUES ('display acc_a','acc_a','Display acc_a','op_1')",
        );
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "account-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        const replayed = await rows(native);
        expect(replayed.accounts.map((r) => r.account_id)).not.toContain("acc_stray");
        expect(replayed.reservations).toEqual([
          {
            display_name_key: "display acc_a",
            account_id: "acc_a",
            display_name: "Display acc_a",
            operation_key: "op_1",
          },
        ]);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows and keeps the reservations");

        // An operator's rebuild truncates even a current group and replays it.
        const kept = await rows(native);
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());

        // A foreign key from a table outside the group refuses the native
        // truncate, and the refusal leaves the rows and generation untouched.
        await native.query(
          "CREATE TABLE account_dependent (account_id text REFERENCES identity_accounts (account_id))",
        );
        const serving = await generation(native);
        note("h-rebuild", await probe({ step: "rebuild" }));
        expect(await rows(native)).toEqual(kept);
        expect(await generation(native)).toEqual(serving);
        await native.query("DROP TABLE account_dependent");
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // PostgreSQL's rejections and the handlers' throws: a creation without
        // a name, a founders window at no parseable time, a founder number
        // outside 1 to 500, an enforcement the parser refuses and a profile
        // update outside the account prefix, whose id extraction throws. Each
        // quarantines its stream and defers later facts, while another
        // stream keeps moving.
        await created("acc_q1", { name: undefined });
        await profileUpdated("acc_q1", { name: "Q", displayName: "Display Q" });
        await windowOpened("acc_a", { betaAccessStartedAt: "soon", foundersWindowEndsAt: "2027-01-30T00:00:00Z" });
        await assigned("acc_c", { badgeKey: "founding-account", founderNumber: 501 });
        await suspended("acc_e", enforcement("policy-violation", null, "I"));
        await profileUpdated("acc_q4", { name: "Q4", displayName: "Display Q4" }, "identity.acount-acc_q4");
        await profileUpdated("acc_d", { name: "D2", displayName: "Display D2" }, "identity.account-acc_d");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("acc_c") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "account-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("acc_c"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: PostgreSQL rejections and the handlers' throws quarantine the same streams; retries match");

        // An array member (a PostgreSQL array literal), an object member (its
        // JSON.stringify text) and an assigned badge key the domain never
        // records: the incumbent writes each; the native runner stalls the
        // group without writing, and the incumbent applies each on handback.
        const cases = [
          ["c", () => created("acc_c2", { name: ["x"] }), "acc_c2", { name: '{"x"}' }],
          ["o", () => created("acc_o", { name: { en: "x" } }), "acc_o", { name: '{"en":"x"}' }],
          ["k", () => assigned("acc_b", { badgeKey: "gold" }), "acc_b", { badges: '["gold", "manual-payout-review"]' }],
        ] as const;
        for (const [label, append, accountId, stored] of cases) {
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
          note(label + "-incumbent", String((await ts(native, control, "account-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          expect(await account(accountId)).toMatchObject(stored);
        }
        console.info(
          "c, o, k: array and object binds and an unknown badge stall the native group; the incumbent applies them on handback",
        );

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both truncate and replay and complete no rebuild.
        await both("DELETE FROM event_projection_recovery_markers WHERE projection_key='" + key + "'");
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "account-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
        expect(await generation(native)).toEqual(stalledGeneration);
        expect(await generation(inc)).toEqual(stalledGeneration);
        // The native replay stops at the first stalled fact; the incumbent's
        // goes on, so only the accounts before that fact are compared.
        const stalledAccounts = ["acc_c2", "acc_o", "acc_b"];
        const without = (all: Awaited<ReturnType<typeof rows>>) =>
          all.accounts.filter((r) => !stalledAccounts.includes(String(r.account_id)));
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
        "a=applied 21 19",
        "b-incumbent=1",
        "b-native=applied 23 1",
        "s-removed=applied 24 1",
        "s-assigned=applied 26 2",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 26 0",
        "g-steps=reset,completed",
        "g-after=applied 26 0",
        "h-rebuild=recovery stalled",
        "d=applied 33 7",
        'd-blocked=[["identity.account-acc_a",0],["identity.account-acc_c",0],["identity.account-acc_e",0],["identity.account-acc_q1",1],["identity.acount-acc_q4",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 34 0",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 35 0",
        "k-native=page refused",
        "k-incumbent=1",
        "k-resume=applied 36 0",
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'identity.identity-account-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
