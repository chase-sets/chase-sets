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
import { module as orderingModule } from "../../../index";

const name = "postage_policy_runner_parity";
const identity = "ordering-postage-policy-projection";
const key = identity + ":ordering:v1";
const leaseName = "projection-group:ordering." + identity;
const eventTypes = [
  "ordering.postage-policy.activated",
  "ordering.postage-policy.created",
  "ordering.postage-policy.retired",
  "ordering.postage-policy.revised",
];
const roles = ["postage_policy_source_reader", "postage_policy_target_writer", "postage_policy_lease_writer"] as const;
const schemas = [
  "postage_policy_events",
  "postage_policy_native",
  "postage_policy_control",
  "postage_policy_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.ORDERING_POSTAGE_POLICY_RUNNER_URL,
    marker = process.env.ORDERING_POSTAGE_POLICY_RUNNER_MARKER,
    binary = process.env.ORDERING_POSTAGE_POLICY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.ORDERING_POSTAGE_POLICY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/postage_policy_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/postage_policy_runner_parity$/u.test(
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
    throw new Error("invalid postage policy runner fixture");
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
          [name, "postage-policy-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(orderingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO postage_policy_source_reader",
  );
  // A pass upserts pages and appends history; replay-only recovery truncates
  // nothing. The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON ordering_postage_policy_pages,ordering_postage_policy_history TO postage_policy_target_writer;
        GRANT USAGE ON SEQUENCE ordering_postage_policy_history_history_id_seq TO postage_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO postage_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO postage_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO postage_policy_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO postage_policy_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Ordering's own postage policy subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = orderingModule.createServices(createProjectionAwarePool(target), {
    inventoryCleanupAuthority: { kind: "not-mounted" },
  });
  const sets = orderingModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect([...set.eventTypes!].sort()).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("ordering", target, source, {
    subscriptionName: "ordering." + identity,
    handlerKind: "projection",
    sourceContextName: "ordering",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes,
    streamPrefixes: ["ordering."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 1,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("ordering", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Ordering builds its groups from context.json, overriding only another group's reset.
  const groups = orderingModule.buildProjectionGroups().filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  expect(groups[0]!.reset).toBeUndefined();
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "ordering",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...orderingModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the postage policy lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='ordering' AND subscription_version=1`,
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
// Every column, timestamps and payloads as the server renders them. History
// keeps its order but not its serial ids, which failed attempts also consume.
async function rows(db: PgQueryable) {
  const pages = await db.query(
    `SELECT policy_id,label,status,policy_version,payload::text AS payload,effective_from::text AS effective_from,
      effective_until::text AS effective_until,activation_reason,created_by_user_id,created_at::text AS created_at,
      updated_at::text AS updated_at,activated_at::text AS activated_at,retired_at::text AS retired_at
      FROM ordering_postage_policy_pages ORDER BY policy_id`,
  );
  const history = await db.query(
    `SELECT policy_id,event_type,actor_user_id,reason,status,policy_version,payload::text AS payload,
      effective_from::text AS effective_from,effective_until::text AS effective_until,recorded_at::text AS recorded_at
      FROM ordering_postage_policy_history ORDER BY history_id`,
  );
  return { pages: pages.rows, history: history.rows };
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
  const dir = await mkdtemp(join(tmpdir(), "postage-policy-runner-"));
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
        if (!(await done)) throw new Error("postage policy runner exited without receipt");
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
  "replays stored postage policy facts natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing postage policy fixture");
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
        tenantId: "tnt_postage_policy_fixture",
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
      const stream = (id: string) => "ordering.postage-policy-" + id;
      const policy = (version: unknown, extra: Record<string, unknown> = {}) => ({
        policyVersion: version,
        parcelIncludedOunces: 3,
        tareOunces: 1.0,
        flags: { fragile: { extraOunces: 0.5 } },
        ...extra,
      });
      const created = (id: string, over: Record<string, unknown> = {}) =>
        appendTo(stream(id), "ordering.postage-policy.created", {
          policyId: id,
          label: "Policy " + id,
          status: "draft",
          payload: policy(id + "-v1"),
          effectiveFrom: "2026-12-01T10:00:00Z",
          effectiveUntil: null,
          createdByUserId: "usr_creator",
          ...over,
        } as JsonObject);
      const revised = (id: string, over: Record<string, unknown> = {}) =>
        appendTo(stream(id), "ordering.postage-policy.revised", {
          policyId: id,
          label: "Policy " + id + " revised",
          payload: policy(id + "-v2"),
          effectiveFrom: "2026-12-02T10:00:00Z",
          effectiveUntil: "2027-01-01T00:00:00Z",
          revisedByUserId: "usr_reviser",
          ...over,
        } as JsonObject);
      const activated = (id: string, over: Record<string, unknown> = {}) =>
        appendTo(stream(id), "ordering.postage-policy.activated", {
          policyId: id,
          activatedByUserId: "usr_activator",
          activationReason: "launch " + id,
          ...over,
        } as JsonObject);
      const retired = (id: string, over: Record<string, unknown> = {}) =>
        appendTo(stream(id), "ordering.postage-policy.retired", {
          policyId: id,
          retiredByUserId: "usr_retirer",
          retirementReason: "replaced " + id,
          ...over,
        } as JsonObject);
      const pass = async (db: PgTransactionalPool, c: PgTransactionalPool) =>
        (
          await leased(c, "postage-policy-incumbent", (ctx) =>
            incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }),
          )
        ).processed;
      const ts = (label: string) => recorded.ran(label, () => pass(inc, otherControl));
      const rebuilt = (db: PgTransactionalPool, c: PgTransactionalPool) =>
        leased(c, "postage-policy-setup", async (ctx) => {
          await rebuildProjectionGroup(incumbent(db, source).group, ctx);
        });
      await recorded.ran("setup", () => rebuilt(inc, otherControl));
      if (!recorded.alone) await rebuilt(native, control);
      const synced = (label: string) =>
        recorded
          .ran(label, () =>
            leased(otherControl, "postage-policy-incumbent", async (ctx) => {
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
        // pol_a is created with numbers JSON.parse reads as doubles, revised and
        // activated: the activation history reads the page, its microsecond
        // time truncated to the millisecond as node-postgres's Date is. pol_b
        // starts at an offset with an end and is retired. pol_c is created
        // twice (the upsert keeps its activation columns), then activated
        // without a reason. A transition on a missing page updates nothing and
        // writes no history; a revision of one writes history anyway. A
        // number and a boolean bind as their text. A fact outside
        // the prefix and another type pass by.
        await created("pol_a", {
          payload: policy("pol_a-v1", {
            big: 12345678901234567890,
            tiny: 0.1 + 0.2,
            huge: 1e21,
            negativeZero: -0,
            text: 'é\u2028"',
            list: [1.5, null, true],
          }),
          effectiveFrom: "2026-12-01T10:00:00.123456+02:00",
        });
        await created("pol_b", {
          effectiveFrom: "2026-12-01T10:00:00.2919-05:30",
          effectiveUntil: "2027-06-30T23:59:59.999999Z",
        });
        await revised("pol_a", { effectiveFrom: "2026-12-02T10:00:00.000999Z" });
        await activated("pol_a");
        await retired("pol_b");
        await created("pol_c", { label: 42, status: true });
        await activated("pol_c", { activationReason: null });
        await created("pol_c", { label: "Policy pol_c", payload: policy(7) });
        await activated("pol_x");
        await retired("pol_y");
        await revised("pol_z");
        await appendTo("orderings.postage-policy-q", "ordering.postage-policy.created", { policyId: "q" });
        await appendTo(stream("pol_a"), "ordering.postage-policy.cloned", { policyId: "pol_a" });
        note("a", await probe());
        await ts("a");
        await parity();
        const { pages, history } = await rows(native);
        expect(pages.map((p) => [p.policy_id, p.status, p.policy_version, p.activation_reason])).toEqual([
          ["pol_a", "active", "pol_a-v2", "launch pol_a"],
          ["pol_b", "retired", "pol_b-v1", null],
          // The second creation's upsert resets the status but keeps activated_at.
          ["pol_c", "draft", "7", null],
        ]);
        expect(history.map((r) => [r.policy_id, r.event_type, r.status, r.policy_version, r.effective_from])).toEqual([
          ["pol_a", "created", "draft", "pol_a-v1", "2026-12-01 08:00:00.123456+00"],
          ["pol_b", "created", "draft", "pol_b-v1", "2026-12-01 15:30:00.2919+00"],
          ["pol_a", "revised", "draft", "pol_a-v2", "2026-12-02 10:00:00.000999+00"],
          ["pol_a", "activated", "active", "pol_a-v2", "2026-12-02 10:00:00+00"],
          ["pol_b", "retired", "retired", "pol_b-v1", "2026-12-01 15:30:00.291+00"],
          ["pol_c", "created", "draft", "pol_c-v1", "2026-12-01 10:00:00+00"],
          ["pol_c", "activated", "active", "pol_c-v1", "2026-12-01 10:00:00+00"],
          ["pol_c", "created", "draft", "7", "2026-12-01 10:00:00+00"],
          ["pol_z", "revised", "draft", "pol_z-v2", "2026-12-02 10:00:00+00"],
        ]);
        expect(history[0]!.payload).toBe(
          '{"big": 12345678901234567000, "huge": 1000000000000000000000, "list": [1.5, null, true], "text": "é\u2028\\"", "tiny": 0.30000000000000004, "flags": {"fragile": {"extraOunces": 0.5}}, "tareOunces": 1, "negativeZero": 0, "policyVersion": "pol_a-v1", "parcelIncludedOunces": 3}',
        );
        console.info("a: create, revise, activate, retire, read-back times and payloads, binds and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await retired("pol_a");
        const before = await token(control);
        if (recorded.alone) await probe();
        else {
          note("b-incumbent", String(await pass(native, control)));
          expect(await checkpoint(native)).toMatchObject({ owner: "postage-policy-incumbent" });
        }
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        await activated("pol_b");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "postage-policy-native" });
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

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. The replay re-applies every
        // fact, so history rows repeat on both sides as they do today.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await synced("f"));
        await parity();
        const replayed = await rows(native);
        note("f-history", kept.history.length + "->" + replayed.history.length);
        note("f-generation", JSON.stringify(await generation(native)));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        note("g-after", await probe());
        await recorded.ran("g", () => rebuilt(inc, otherControl));
        await parity();
        console.info("g: operator rebuild");

        // The handler's throws and PostgreSQL's rejections, each on its own
        // stream: an absent and a null payload (reading policyVersion throws;
        // the first stream defers a later valid fact), a payload without a
        // version, a null label, 31 February, and an activation without an
        // actor, whose page update rolls back with its history. Each
        // quarantines its stream while pol_a keeps moving.
        const q = (id: string) => "pol_" + id;
        await appendTo(stream(q("q1")), "ordering.postage-policy.created", { policyId: q("q1"), label: "x" });
        await created(q("q1"));
        await created(q("q2"), { payload: null });
        await created(q("q3"), { payload: { parcelIncludedOunces: 3 } });
        await created(q("q4"), { label: null });
        await created(q("q5"), { effectiveFrom: "2026-02-31T10:00:00Z" });
        await created(q("q6"));
        await activated(q("q6"), { activatedByUserId: null });
        await revised("pol_a", { label: "Policy pol_a later" });
        note("d", await probe());
        await ts("d");
        await parity();
        expect((await rows(native)).pages.find((p) => p.policy_id === q("q6"))!.status).toBe("draft");
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream(q("q5")) }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        note(
          "d-retry-incumbent",
          await recorded.ran("d-retry", () =>
            leased(otherControl, "postage-policy-incumbent", async (ctx) =>
              String((await incumbent(inc, source).runner.retryBlockedStream(stream(q("q5")), ctx)).state),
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
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The prefix and type filters pass over two facts.
        "a=applied 13 11",
        ...(recorded.alone ? [] : ["b-incumbent=1"]),
        "b-native=applied 15 1",
        "r=applied 15 13",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        // Replay-only recovery appends every history row again, as the incumbent does.
        "f-history=11->22",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 15 0",
        "g-steps=reset,completed",
        "g-after=applied 15 0",
        // Six throws and rejections, a deferred fact, and the valid revision of pol_a.
        "d=applied 24 9",
        'd-blocked=[["ordering.postage-policy-pol_q1",1],["ordering.postage-policy-pol_q2",0],["ordering.postage-policy-pol_q3",0],["ordering.postage-policy-pol_q4",0],["ordering.postage-policy-pol_q5",0],["ordering.postage-policy-pol_q6",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        // Replay stops at the first blocked stream on each side.
        "e-steps=reset,recovery stalled",
        "e-incumbent=Projection group 'ordering.ordering-postage-policy-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
      await recorded.finish(eventTypes);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
