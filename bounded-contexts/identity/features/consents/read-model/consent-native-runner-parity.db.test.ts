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
import { module as identityModule } from "../../../index";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../../account-capabilities/api/authority";

const name = "consent_runner_parity";
// Both groups handle the same two types over Identity's own streams; one
// native crate runs either, chosen by the probe's group.
const groups = {
  consent: { identity: "identity-consent-projection" },
  current: { identity: "identity-consent-current-state-projection" },
} as const;
type Group = keyof typeof groups;
const groupNames = Object.keys(groups) as Group[];
const key = (g: Group) => groups[g].identity + ":identity:v1";
const leaseName = (g: Group) => "projection-group:identity." + groups[g].identity;
const eventTypes = ["identity.consent.recorded", "identity.consent.withdrawn"];
const roles = ["consent_source_reader", "consent_target_writer", "consent_lease_writer"] as const;
const schemas = [
  "consent_events",
  "consent_native",
  "consent_control",
  "consent_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.IDENTITY_CONSENT_RUNNER_URL,
    marker = process.env.IDENTITY_CONSENT_RUNNER_MARKER,
    binary = process.env.IDENTITY_CONSENT_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.IDENTITY_CONSENT_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/consent_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/consent_runner_parity$/u.test(url)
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
    throw new Error("invalid consent runner fixture");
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
          [name, "consent-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO consent_source_reader",
  );
  // A pass upserts and updates each group's table; the reset truncates it.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE,TRUNCATE ON identity_consents,identity_consent_current_states TO consent_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO consent_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO consent_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO consent_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO consent_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds each of Identity's consent subscriptions from its handler
// set; the runner reads its source from a separate schema here so the native
// side can hold a read-only source role.
function incumbent(g: Group, target: PgTransactionalPool, source: PgTransactionalPool) {
  const identity = groups[g].identity;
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
  expect(runner.checkpointKey).toBe(key(g));
  // Identity declares its groups in context.json rather than building them.
  expect("buildProjectionGroups" in identityModule).toBe(false);
  const declared = (identityModule.projectionGroups ?? []).filter((d) => d.projectionName === identity);
  expect(declared).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "identity",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...identityModule, eventSubscriptions: [], buildProjectionGroups: () => declared },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ resetStrategy: "truncate-owned-tables", projectionRevision: 1 });
  return { runner, group: group! };
}

async function leased<T>(
  g: Group,
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: leaseName(g), ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the consent lease");
  return result.result;
}
async function token(g: Group, db: PgQueryable) {
  const r = await db.query<{ fencing_token: string }>(
    "SELECT fencing_token FROM platform_control_lease_fencing_tokens WHERE lease_name=$1",
    [leaseName(g)],
  );
  return r.rows[0]?.fencing_token;
}
async function checkpoint(g: Group, db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.last_global_position AS pos,r.last_global_position AS marker,c.lease_owner_id AS owner,c.lease_fencing_token AS token
        FROM event_subscription_checkpoints c LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription'
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='identity' AND subscription_version=1`,
    [key(g), groups[g].identity],
  );
  return rows[0];
}
// Where each checkpoint and its recovery marker stand.
async function checkpoints(db: PgQueryable) {
  const { rows } = await db.query(
    `SELECT c.checkpoint_key,c.last_global_position AS pos,r.last_global_position AS marker FROM event_subscription_checkpoints c
        LEFT JOIN event_projection_recovery_markers r ON r.projection_key=c.checkpoint_key AND r.projection_kind='subscription' ORDER BY 1`,
  );
  return rows;
}
// Timestamps as the server renders them, in byte order so a padded id sorts
// the same under any collation.
async function rows(g: Group, db: PgQueryable) {
  return (
    await db.query(
      g === "consent"
        ? `SELECT consent_id,subject_type,user_id,account_id,policy_key,policy_version,status,recorded_at::text AS recorded_at,withdrawn_at::text AS withdrawn_at,updated_at::text AS updated_at
            FROM identity_consents ORDER BY consent_id COLLATE "C"`
        : `SELECT subject_type,subject_id,user_id,account_id,policy_key,consent_id,policy_version,status,recorded_at::text AS recorded_at,withdrawn_at::text AS withdrawn_at,last_event_global_position::text AS position,updated_at::text AS updated_at
            FROM identity_consent_current_states ORDER BY subject_type COLLATE "C",subject_id COLLATE "C",policy_key COLLATE "C"`,
    )
  ).rows;
}
async function ledger(g: Group, db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications WHERE projection_key=$1 ORDER BY global_position",
      [key(g)],
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design: the native
// runner records a fixed rejection, the incumbent its handler's or PostgreSQL's message.
async function quarantineDetail(g: Group, db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams WHERE projection_key=$1 ORDER BY stream_id",
        [key(g)],
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events WHERE projection_key=$1 ORDER BY global_position",
        [key(g)],
      )
    ).rows,
  };
}

async function generation(g: Group, db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [groups[g].identity],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string };
type Probe = (g: Group, input?: ProbeInput) => Promise<string>;

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: Probe) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "consent-runner-"));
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
      const probe: Probe = async (group, input = {}) => {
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
        proc.stdin.end(JSON.stringify({ source, target, control, marker: config.marker, group, ...input }));
        if (!(await done)) throw new Error("consent runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 48) throw new Error("invalid runner receipt");
        return receipt;
      };
      // An endpoint signed by an untrusted authority is refused before any session.
      await copyFile(cert.caB, fixtureCaPath(dir));
      for (const g of groupNames) expect(await probe(g)).toBe("pass refused");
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
  "replays stored consent facts natively into both consent groups with the incumbent's rows, ledger, quarantine, truncate and handback",
  async () => {
    if (!config) throw new Error("missing consent fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, otherControl } = fixture;
      const record = await openRecordedIncumbent({
        spec: import.meta.url,
        major: config.major,
        source,
        native,
        incumbent: fixture.inc,
      });
      const inc = record.pool;
      const store = createPostgresEventStore({ pool: source, ...fixedEventIdentity() });
      const context = {
        tenantId: "tnt_consent_fixture",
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
      const stream = (consentId: string) => "identity.consent-" + consentId.trim();
      const recorded = (consentId: string | undefined, payload: Record<string, unknown>, streamId?: string) =>
        appendTo(streamId ?? stream(consentId ?? "none"), "identity.consent.recorded", {
          consentId,
          ...payload,
        } as JsonObject);
      const withdrawn = (consentId: string, payload: Record<string, unknown>) =>
        appendTo(stream(consentId), "identity.consent.withdrawn", { consentId, ...payload } as JsonObject);
      const pass = async (g: Group, db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(g, c, "consent-incumbent", (ctx) =>
            incumbent(g, db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (g: Group, label: string) => record.ran(`${label} ${g}`, () => pass(g, inc, otherControl));
      const rebuilt = (g: Group, db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(g, c, "consent-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(g, db, source).group, ctx);
        });
      for (const g of groupNames) {
        await record.ran(`setup ${g}`, () => rebuilt(g, inc, otherControl));
        if (!record.alone) await rebuilt(g, native, control);
      }
      async function parity() {
        for (const g of groupNames) {
          expect(await rows(g, native)).toEqual(await rows(g, inc));
          expect(await ledger(g, native)).toEqual(await ledger(g, inc));
          expect(await quarantineDetail(g, native)).toEqual(await quarantineDetail(g, inc));
          expect(await generation(g, native)).toEqual(await generation(g, inc));
        }
        expect(await checkpoints(native)).toEqual(await checkpoints(inc));
      }
      const receipts: Record<Group, string[]> = { consent: [], current: [] };
      const note = (g: Group, label: string, receipt: string) => {
        receipts[g].push(label + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after first.
      const recoverUntilSettled = async (probe: Probe, g: Group, first?: string) => {
        const steps = first ? [first] : [];
        const settled = ["completed", "current", "recovery refused", "recovery database error", "recovery stalled"];
        for (let i = 0; i < 6 && !settled.includes(steps.at(-1) ?? ""); i++)
          steps.push(await probe(g, { step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = (g: Group, label: string) =>
        record
          .ran(`${label} ${g}`, () =>
            leased(g, otherControl, "consent-incumbent", async (ctx) => {
              await syncProjectionGroup(incumbent(g, inc, source).group, ctx);
              return "completed";
            }),
          )
          .catch((error: unknown) => (error instanceof Error ? error.message : "rejected"));

      await withProbe(config, fixture.passwords, async (probe) => {
        for (const g of groupNames) {
          if (record.alone) expect(await recoverUntilSettled(probe, g)).toMatch(/completed$/u);
          note(g, "empty", await probe(g));
        }
        // A user consent; an account consent inferred from its id with the
        // legacy policy and the event's time; an explicit account subject over
        // a user id, a blank policy key and a numeric version; a padded consent
        // id, a numeric user id and a blank time; a newer consent for the first
        // subject and policy; the older consent's withdrawal, which the
        // current state no longer holds; a withdrawal that a
        // repeated recording keeps; an unknown consent's withdrawal; a fact outside the prefix and another type.
        await recorded("con_1", {
          subjectType: "user",
          userId: "usr_1",
          policyKey: "terms",
          policyVersion: "2026-01",
          recordedAt: "2026-12-01T00:00:00.000Z",
        });
        await recorded("con_2", { accountId: "acc_2" });
        await recorded("con_3", {
          subjectType: "account",
          userId: "usr_3",
          accountId: "acc_3",
          policyKey: "  ",
          policyVersion: 3,
          recordedAt: "2026-12-02T00:00:00.000Z",
        });
        await recorded(" con_4 ", { userId: 7, accountId: "acc_4", policyKey: "marketing", recordedAt: "" });
        await recorded("con_5", {
          subjectType: "user",
          userId: "usr_1",
          policyKey: "terms",
          policyVersion: "2026-06",
          recordedAt: "2026-12-05T00:00:00.000Z",
        });
        await withdrawn("con_1", {
          subjectType: "user",
          userId: "usr_1",
          policyKey: "terms",
          withdrawnAt: "2026-12-06T00:00:00.000Z",
        });
        await withdrawn("con_2", { accountId: "acc_2", withdrawnAt: "2026-12-07T00:00:00.000Z" });
        await recorded("con_2", { accountId: "acc_2", recordedAt: "2026-12-08T00:00:00.000Z" });
        await withdrawn("con_x", { userId: "usr_x", withdrawnAt: "2026-12-06T00:00:00.000Z" });
        await recorded("con_z", { userId: "usr_z" }, "identitys.consent-con_z");
        await appendTo(stream("con_1"), "identity.consent.viewed", { consentId: "con_1" });
        for (const g of groupNames) {
          note(g, "a", await probe(g));
          await ts(g, "a");
        }
        await parity();
        expect(
          (await rows("consent", native)).map((c) => [
            c.consent_id,
            c.subject_type,
            c.user_id,
            c.account_id,
            c.policy_key,
            c.policy_version,
            c.status,
            c.withdrawn_at,
          ]),
        ).toEqual([
          [" con_4 ", "account", null, "acc_4", "marketing", "legacy", "recorded", null],
          ["con_1", "user", "usr_1", null, "terms", "2026-01", "withdrawn", "2026-12-06 00:00:00+00"],
          ["con_2", "account", null, "acc_2", "legacy-consent", "legacy", "withdrawn", "2026-12-07 00:00:00+00"],
          ["con_3", "account", "usr_3", "acc_3", "legacy-consent", "legacy", "recorded", null],
          ["con_5", "user", "usr_1", null, "terms", "2026-06", "recorded", null],
        ]);
        expect(
          (await rows("current", native)).map((c) => [
            c.subject_type,
            c.subject_id,
            c.policy_key,
            c.consent_id,
            c.status,
            c.position,
          ]),
        ).toEqual([
          ["account", "acc_2", "legacy-consent", "con_2", "recorded", "8"],
          ["account", "acc_3", "legacy-consent", "con_3", "recorded", "3"],
          ["account", "acc_4", "marketing", " con_4 ", "recorded", "4"],
          ["user", "usr_1", "terms", "con_5", "recorded", "5"],
        ]);
        console.info("a: subjects, legacy defaults, times, a newer consent, withdrawals and filters");

        // Hand each leased checkpoint to the incumbent on the native target and back.
        await withdrawn("con_5", { subjectType: "user", userId: "usr_1", policyKey: "terms" });
        const before = await Promise.all(groupNames.map((g) => token(g, control)));
        for (const g of groupNames) {
          // Without TypeScript nothing is handed to it.
          if (record.alone) await probe(g);
          else {
            note(g, "b-incumbent", String(await pass(g, native, control)));
            expect(await checkpoint(g, native)).toMatchObject({ owner: "consent-incumbent" });
          }
        }
        const handedOver = await Promise.all(groupNames.map((g) => token(g, control)));
        handedOver.forEach((t, i) => expect(BigInt(t!)).toBeGreaterThan(BigInt(before[i]!)));
        await recorded("con_6", { accountId: "acc_6" });
        for (const g of groupNames) {
          note(g, "b-native", await probe(g));
          expect(await checkpoint(g, native)).toMatchObject({ owner: "consent-native" });
          await ts(g, "b");
        }
        const handedBack = await Promise.all(groupNames.map((g) => token(g, control)));
        handedBack.forEach((t, i) => expect(BigInt(t!)).toBeGreaterThan(BigInt(handedOver[i]!)));
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A checkpoint set back delivers every fact again. The ledger has them, so nothing changes.
        const delivered = [await rows("consent", native), await rows("current", native)];
        for (const db of [native, inc])
          for (const table of ["event_subscription_checkpoints", "event_projection_recovery_markers"])
            await db.query(`UPDATE ${table} SET last_global_position=0`);
        for (const g of groupNames) {
          note(g, "r", await probe(g));
          await ts(g, "r");
        }
        await parity();
        expect([await rows("consent", native), await rows("current", native)]).toEqual(delivered);
        console.info("r: facts delivered again are not applied again");

        // A lost recovery marker makes the native step truncate and replay to
        // the incumbent's rows, then settle revision 1, as the incumbent's own
        // sync does on its target. A stray row on each side shows the truncate ran.
        for (const db of [native, inc]) {
          for (const g of groupNames)
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key(g)]);
          await db.query(
            "INSERT INTO identity_consents (consent_id,subject_type,policy_key,policy_version,recorded_at) VALUES ('con_stray','user','terms','1','2026-12-01T00:00:00Z')",
          );
          await db.query(
            "INSERT INTO identity_consent_current_states (subject_type,subject_id,policy_key,consent_id,policy_version,status,recorded_at,last_event_global_position,updated_at) VALUES ('user','usr_stray','terms','con_stray','1','recorded',now(),0,now())",
          );
        }
        for (const g of groupNames) {
          note(g, "f-steps", await recoverUntilSettled(probe, g));
          note(g, "f-incumbent", await incumbentSync(g, "f"));
        }
        await parity();
        expect((await rows("consent", native)).map((c) => c.consent_id)).not.toContain("con_stray");
        expect((await rows("current", native)).map((c) => c.consent_id)).not.toContain("con_stray");
        for (const g of groupNames) {
          note(g, "f-generation", JSON.stringify(await generation(g, native)));
          note(g, "f-current", await probe(g, { step: "recover" }));
          note(g, "f-after", await probe(g));
        }
        console.info("f: truncate and replay settles revision 1 with the incumbent's rows");

        // An operator's rebuild truncates even a current group and replays it.
        // Then a foreign key from a table outside the group refuses the native
        // truncate, and the refusal leaves the rows and generation untouched.
        // A permanent table cannot reference the unlogged current state, so its
        // dependent is unlogged too.
        const dependents = {
          consent: "CREATE TABLE consent_dependent (consent_id text REFERENCES identity_consents (consent_id))",
          current:
            "CREATE UNLOGGED TABLE consent_dependent (subject_type text, subject_id text, policy_key text, FOREIGN KEY (subject_type, subject_id, policy_key) REFERENCES identity_consent_current_states)",
        };
        for (const g of groupNames) {
          const kept = await rows(g, native);
          note(g, "g-steps", await recoverUntilSettled(probe, g, await probe(g, { step: "rebuild" })));
          expect(await rows(g, native)).toEqual(kept);
          note(g, "g-after", await probe(g));
          await native.query(dependents[g]);
          const serving = await generation(g, native);
          note(g, "h-rebuild", await probe(g, { step: "rebuild" }));
          expect(await rows(g, native)).toEqual(kept);
          expect(await generation(g, native)).toEqual(serving);
          await native.query("DROP TABLE consent_dependent");
        }
        console.info("g, h: operator rebuild, and a foreign-key dependent refuses the truncate");

        // The handlers' throws and PostgreSQL's rejections: a recording with no
        // consent id (and a later fact on its stream), a recording time that is
        // not a timestamp, a withdrawal naming only its consent (which the
        // consent group applies and the current state cannot place), a padded
        // consent's withdrawal time that is not a timestamp and a user subject
        // with only an account id. Each quarantines its stream in the group it
        // fails, while another stream keeps moving.
        await recorded(undefined, { subjectType: "user", userId: "usr_q1" }, stream("con_q1"));
        await recorded("con_q1", { subjectType: "user", userId: "usr_q1" });
        await recorded("con_q2", { userId: "usr_q2", recordedAt: "not a time" });
        await withdrawn("con_3", { withdrawnAt: "2026-12-09T00:00:00.000Z" });
        await withdrawn(" con_4 ", { accountId: "acc_4", policyKey: "marketing", withdrawnAt: "soon" });
        await recorded("con_q5", { subjectType: "user", accountId: "acc_q5" });
        await recorded("con_7", { userId: "usr_7", recordedAt: "2026-12-10T00:00:00.000Z" });
        for (const g of groupNames) {
          note(g, "d", await probe(g));
          await ts(g, "d");
        }
        await parity();
        expect((await rows("consent", native)).find((c) => c.consent_id === "con_3")).toMatchObject({
          status: "withdrawn",
        });
        for (const g of groupNames) {
          note(
            g,
            "d-blocked",
            JSON.stringify(
              (await quarantineDetail(g, native)).blocked.map((b) => [b.stream_id, b.deferred_event_count]),
            ),
          );
          // An operator's retry on each side re-applies the same fact, which
          // still fails; retry counts match too.
          note(g, "d-retry", await probe(g, { retry: stream("con_4") }));
          note(g, "d-retry-none", await probe(g, { retry: stream("none_blocked") }));
          const retried = await record.ran(`d-retry ${g}`, () =>
            leased(g, otherControl, "consent-incumbent", async (ctx) =>
              String((await incumbent(g, inc, source).runner.retryBlockedStream(stream("con_4"), ctx)).state),
            ),
          );
          note(g, "d-retry-incumbent", retried);
        }
        await parity();
        console.info("d: handler throws and PostgreSQL rejections quarantine the same streams; retries match");

        // A lost recovery marker with blocked streams in the history: both
        // truncate and replay and complete no rebuild.
        for (const g of groupNames) {
          for (const db of [native, inc])
            await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key(g)]);
          note(g, "e-steps", await recoverUntilSettled(probe, g));
          note(g, "e-incumbent", await incumbentSync(g, "e"));
          const stalledGeneration = { state: "rebuilding", rebuilding: true, projection_revision: 1 };
          expect(await generation(g, native)).toEqual(stalledGeneration);
          expect(await generation(g, inc)).toEqual(stalledGeneration);
        }
        // Each side took one operator retry above, so retry counts match too.
        await parity();
        console.info("e: truncate and replay with blocked streams stalls the rebuild on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      const common = (blocked: string, group: string) => [
        "empty=applied 0 0",
        // The stream and type filters pass over two facts.
        "a=applied 11 9",
        ...(record.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 13 1",
        "r=applied 13 11",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 13 0",
        "g-steps=reset,completed",
        "g-after=applied 13 0",
        "h-rebuild=recovery stalled",
        "d=applied 20 7",
        "d-blocked=" + blocked,
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Blocked streams remain after the replay, so neither side completes it.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'identity." + group + "' cannot complete rebuild with blocked streams.",
      ];
      expect(receipts).toEqual({
        consent: common(
          '[["identity.consent-con_4",0],["identity.consent-con_q1",1],["identity.consent-con_q2",0],["identity.consent-con_q5",0]]',
          groups.consent.identity,
        ),
        current: common(
          '[["identity.consent-con_3",0],["identity.consent-con_4",0],["identity.consent-con_q1",1],["identity.consent-con_q2",0],["identity.consent-con_q5",0]]',
          groups.current.identity,
        ),
      });
      await record.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
