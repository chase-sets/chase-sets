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
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as pricingModule } from "../../../index";

const name = "repricing_policy_runner_parity";
const identity = "pricing-repricing-policy-projection";
const key = identity + ":pricing:v1";
const leaseName = "projection-group:pricing." + identity;
const eventTypes = [
  "pricing.repricing-policy.created",
  "pricing.repricing-policy.deleted",
  "pricing.repricing-policy.paused",
  "pricing.repricing-policy.resumed",
  "pricing.repricing-policy.revised",
];
const roles = [
  "repricing_policy_source_reader",
  "repricing_policy_target_writer",
  "repricing_policy_lease_writer",
] as const;
const schemas = [
  "repricing_policy_events",
  "repricing_policy_native",
  "repricing_policy_control",
  "repricing_policy_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PRICING_REPRICING_POLICY_RUNNER_URL,
    marker = process.env.PRICING_REPRICING_POLICY_RUNNER_MARKER,
    binary = process.env.PRICING_REPRICING_POLICY_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_REPRICING_POLICY_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/repricing_policy_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/repricing_policy_runner_parity$/u.test(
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
    throw new Error("invalid repricing policy runner fixture");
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
          [name, "repricing-policy-runner-parity:" + marker, roles, major],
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
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(pricingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await source.query(
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO repricing_policy_source_reader",
  );
  // A pass inserts and updates policies; replay-only recovery truncates nothing.
  // The reset clears the subscription's ledger, checkpoint and marker.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON pricing_repricing_policies TO repricing_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO repricing_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO repricing_policy_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO repricing_policy_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO repricing_policy_lease_writer",
  );
  return { source, native, control, inc, otherControl, passwords };
}

// The worker builds Pricing's own repricing policy subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
  const sets = pricingModule.projectionHandlerSets!(services).filter((s) => s.projectionName === identity);
  expect(sets).toHaveLength(1);
  const set = sets[0]!;
  expect(Object.keys(set.handlers).sort()).toEqual(eventTypes);
  expect(set.inlineApply).not.toBe(true);
  // The handler set lists its handlers' types; the worker's local subscription
  // defaults the prefix to the context's own.
  expect(set.eventTypes).toEqual(eventTypes);
  expect(set.streamPrefixes).toBeUndefined();
  const runner = createSubscriptionRunner("pricing", target, source, {
    subscriptionName: "pricing." + identity,
    handlerKind: "projection",
    sourceContextName: "pricing",
    projectionName: identity,
    subscriptionVersion: 1,
    handlers: set.handlers,
    inlineApply: false,
    eventTypes: set.eventTypes,
    streamPrefixes: ["pricing."],
    errorPolicy: set.errorPolicy,
    batchSize: set.batchSize,
    checkpointBatchSize: set.checkpointBatchSize,
    order: 0,
  });
  expect(runner).toMatchObject({
    checkpointKey: localProjectionCheckpointKey("pricing", identity),
    errorPolicy: "strict-per-stream",
    checkpointBatchSize: 100,
  });
  expect(runner.checkpointKey).toBe(key);
  // Pricing declares its groups in context.json rather than building them.
  expect("buildProjectionGroups" in pricingModule).toBe(false);
  const groups = (pricingModule.projectionGroups ?? []).filter((g) => g.projectionName === identity);
  expect(groups).toHaveLength(1);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "pricing",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...pricingModule, eventSubscriptions: [], buildProjectionGroups: () => groups },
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
  if (!result.acquired) throw new Error("incumbent could not acquire the repricing policy lease");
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
        WHERE c.checkpoint_key=$1 AND projection_name=$2 AND source_context_name='pricing' AND subscription_version=1`,
    [key, identity],
  );
  return rows[0];
}
// Timestamps as the server renders them.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      "SELECT policy_id,seller_account_id,name,status,scope_kind,scope_category_ids,scope_listing_ids,excluded_listing_ids,rules,max_changes_per_day,created_at::text AS created_at,updated_at::text AS updated_at,authoring_intent FROM pricing_repricing_policies ORDER BY policy_id",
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
  const dir = await mkdtemp(join(tmpdir(), "repricing-policy-runner-"));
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
        if (!(await done)) throw new Error("repricing policy runner exited without receipt");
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
  "replays stored repricing policy facts natively with the incumbent's rows, ledger, quarantine, replay and handback",
  async () => {
    if (!config) throw new Error("missing repricing policy fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_repricing_policy_fixture",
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
      const stream = (policyId: string) => "pricing.repricing-policy-" + policyId;
      const created = (policyId: string, payload: Record<string, unknown> = {}, streamId = stream(policyId)) =>
        appendTo(streamId, "pricing.repricing-policy.created", {
          policyId,
          accountId: "acc_1",
          name: "Policy " + policyId,
          scope: { kind: "all-listings" },
          excludedListingIds: [],
          rules: [{ kind: "floor", amount: 1.5 }],
          maxChangesPerDay: 3,
          createdAt: "2026-12-01T10:00:00Z",
          ...payload,
        } as JsonObject);
      const revised = (policyId: string, payload: Record<string, unknown> = {}, streamId = stream(policyId)) =>
        appendTo(streamId, "pricing.repricing-policy.revised", {
          name: "Revised " + policyId,
          scope: { kind: "listing-set", listingIds: ["lst_1", "lst_2"] },
          excludedListingIds: ["lst_3"],
          rules: [],
          maxChangesPerDay: 5,
          revisedAt: "2026-12-02T10:00:00Z",
          ...payload,
        } as JsonObject);
      const status = (
        policyId: string,
        change: "paused" | "resumed" | "deleted",
        at: unknown,
        streamId = stream(policyId),
      ) =>
        appendTo(streamId, "pricing.repricing-policy." + change, {
          [change + "At"]: at,
        } as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "repricing-policy-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "repricing-policy-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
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

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A policy over every listing with an authoring intent; one over
        // categories whose ids need quoting, with a null and a number among
        // them, a falsy intent and JSON null rules; a revision to a listing
        // set; a pause, resume and deletion; a second creation of one policy,
        // which changes nothing; a revision of a policy never created, which
        // updates nothing; a creation on another Pricing stream, which reads no
        // stream id; a fact outside the prefix and another type.
        await created("pol_a", { authoringIntent: { goal: "match the floor", steps: [1, 2] } });
        await created("pol_b", {
          scope: { kind: "catalog-filter", categoryIds: ['cat "a"', "b\\c", null, 7] },
          authoringIntent: 0,
          rules: null,
        });
        await revised("pol_a");
        await status("pol_a", "paused", "2026-12-03T10:00:00Z");
        await status("pol_a", "resumed", "2026-12-04T10:00:00.5+02:00");
        await status("pol_b", "deleted", "2026-12-05T10:00:00Z");
        await created("pol_a", { name: "Ignored" });
        await revised("pol_x");
        await created("pol_c", {}, "pricing.repricing-policies-pol_c");
        await created("pol_z", {}, "pricings.repricing-policy-pol_z");
        await appendTo(stream("pol_a"), "pricing.repricing-policy.viewed", { policyId: "pol_a" });
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(
          a.map((r) => [r.policy_id, r.name, r.status, r.scope_kind, r.scope_category_ids, r.scope_listing_ids]),
        ).toEqual([
          ["pol_a", "Revised pol_a", "active", "listing-set", null, ["lst_1", "lst_2"]],
          ["pol_b", "Policy pol_b", "deleted", "catalog-filter", ['cat "a"', "b\\c", null, "7"], null],
          ["pol_c", "Policy pol_c", "active", "all-listings", null, null],
        ]);
        expect(a[0]).toMatchObject({ authoring_intent: null, rules: [] });
        expect(a[1]).toMatchObject({ authoring_intent: null, rules: null });
        expect(a[2]).toMatchObject({ authoring_intent: null, rules: [{ kind: "floor", amount: 1.5 }] });
        console.info("a: create, revise, pause, resume, delete, array quoting, intents and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await status("pol_c", "paused", "2026-12-06T10:00:00Z", "pricing.repricing-policy-pol_c");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "repricing-policy-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "repricing-policy-incumbent" });
        await revised("pol_c", { authoringIntent: { goal: "again" } });
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "repricing-policy-native" });
        await ts();
        await parity();
        expect((await rows(native)).find((r) => r.policy_id === "pol_c")).toMatchObject({
          status: "paused",
          authoring_intent: { goal: "again" },
        });
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. A stray row on each side
        // survives, and the replay converges every replayed row to what it was.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO pricing_repricing_policies (policy_id,seller_account_id,name,status,scope_kind,rules,max_changes_per_day,created_at,updated_at) VALUES ('pol_stray','acc_1','Stray','active','all-listings','[]',1,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')",
          );
        }
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "repricing-policy-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        expect(await rows(native)).toEqual(kept);
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 1 over the kept rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(kept);
        note("g-after", await probe());
        console.info("g: operator rebuild");

        // The handlers' throws and PostgreSQL's rejections: an unrecognized
        // scope (and a later fact on its stream), a creation with no scope, a
        // revision on a stream outside the policy prefix (whose id extraction
        // throws), a fractional daily limit for an integer column, a pause at
        // no parseable time and a creation with a malformed array literal for
        // its exclusions. Each quarantines its stream and defers later facts,
        // while another stream keeps moving.
        await created("pol_q1", { scope: { kind: "everything" } });
        await status("pol_q1", "paused", "2026-12-07T10:00:00Z");
        await created("pol_q2", { scope: undefined });
        await revised("pol_q3", {}, "pricing.repricing-policies-pol_q3");
        await created("pol_q4", { maxChangesPerDay: 1.5 });
        await status("pol_a", "paused", "soon");
        await created("pol_q5", { excludedListingIds: "lst_1" });
        await status("pol_c", "resumed", "2026-12-08T10:00:00Z");
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("pol_a") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "repricing-policy-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("pol_a"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: handler throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An object bound as text (a name) and an object inside an array (an
        // exclusion): the native runner stalls the group without writing, and
        // the incumbent applies each on handback.
        for (const [label, policyId, extra] of [
          ["o", "pol_o", { name: { en: "x" } }],
          ["c", "pol_c2", { excludedListingIds: [{ id: "lst_9" }] }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await created(policyId, extra);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and leaves the policy unwritten.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await rows(native)).map((r) => r.policy_id)).not.toContain(policyId);
          note(label + "-incumbent", String((await ts(native, control, "repricing-policy-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          const written = (await rows(native)).find((r) => r.policy_id === policyId);
          note(label + "-row", written ? JSON.stringify([written.name, written.excluded_listing_ids]) : "none");
        }
        console.info("o, c: object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "repricing-policy-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          incumbentRebuild = error instanceof Error ? error.message : "rejected";
        });
        note("e-incumbent", incumbentRebuild);
        note("e-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
        console.info("e: replay with blocked streams settles the same on both");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The stream and type filters pass over two facts.
        "a=applied 11 9",
        "b-incumbent=1",
        "b-native=applied 13 1",
        "f-steps=reset,completed",
        "f-incumbent=completed",
        'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
        "f-current=current",
        "f-after=applied 13 0",
        "g-steps=reset,completed",
        "g-after=applied 13 0",
        "d=applied 21 8",
        'd-blocked=[["pricing.repricing-policies-pol_q3",0],["pricing.repricing-policy-pol_a",0],["pricing.repricing-policy-pol_q1",1],["pricing.repricing-policy-pol_q2",0],["pricing.repricing-policy-pol_q4",0],["pricing.repricing-policy-pol_q5",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 22 0",
        // The incumbent writes the object's JSON text as the name.
        'o-row=["{\\"en\\":\\"x\\"}",[]]',
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 23 0",
        // And the object element's JSON text as an exclusion.
        'c-row=["Policy pol_c2",["{\\"id\\":\\"lst_9\\"}"]]',
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'pricing.pricing-repricing-policy-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
