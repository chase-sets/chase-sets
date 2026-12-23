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
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as pricingModule } from "../../../index";
import { createPricingMaintenanceRunners } from "../../../support/runtime-support/worker-jobs";
import { compactListingOutcomeFacts } from "./listing-outcomes";

const name = "pricing_repricing_evaluation_runner_parity";
const identity = "pricing-repricing-evaluation-projection";
const key = identity + ":pricing:v1";
const leaseName = "projection-group:pricing." + identity;
const eventTypes = ["pricing.repricing-policy.evaluated"];
const digest = "pricing.repricing-activity-digest";
const digestIntervalMs = 300_000;

const roles = [
  "repricing_evaluation_source_reader",
  "repricing_evaluation_target_writer",
  "repricing_evaluation_lease_writer",
] as const;
const schemas = [
  "repricing_evaluation_events",
  "repricing_evaluation_native",
  "repricing_evaluation_control",
  "repricing_evaluation_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PRICING_REPRICING_EVALUATION_RUNNER_URL,
    marker = process.env.PRICING_REPRICING_EVALUATION_RUNNER_MARKER,
    binary = process.env.PRICING_REPRICING_EVALUATION_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_REPRICING_EVALUATION_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_repricing_evaluation_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_repricing_evaluation_runner_parity$/u.test(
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
    throw new Error("invalid repricing evaluation runner fixture");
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
          [name, "repricing-evaluation-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO repricing_evaluation_source_reader",
  );
  // A pass adds evaluations and facts and locks and updates outcomes;
  // replay-only recovery truncates nothing.
  // The reset clears the subscription's ledger, checkpoint and marker. The digest
  // keeps its windows, deletes facts and appends its requests.
  await native.query(`GRANT SELECT,INSERT ON pricing_repricing_policy_evaluations,pricing_repricing_listing_outcome_facts TO repricing_evaluation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON pricing_repricing_listing_outcomes TO repricing_evaluation_target_writer;
        GRANT DELETE ON pricing_repricing_listing_outcome_facts TO repricing_evaluation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON pricing_repricing_digest_windows,event_store_streams TO repricing_evaluation_target_writer;
        GRANT SELECT,INSERT ON pricing_repricing_digest_window_members,event_store_events TO repricing_evaluation_target_writer;
        GRANT USAGE,SELECT ON SEQUENCE event_store_events_global_position_seq TO repricing_evaluation_target_writer;
        GRANT SELECT ON platform_policy_documents TO repricing_evaluation_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO repricing_evaluation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO repricing_evaluation_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO repricing_evaluation_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO repricing_evaluation_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO repricing_evaluation_lease_writer`);
  return { source, native, control, inc, otherControl, passwords };
}

const pricing = (target: PgTransactionalPool) =>
  pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
/** The worker's own scheduled runner of the daily digest, over this target and control plane. */
function incumbentDigest(target: PgTransactionalPool, control: PgTransactionalPool) {
  const runners = createPricingMaintenanceRunners({
    services: { pricing: pricing(target) },
    config: { marketRollupsCloserIntervalMs: digestIntervalMs },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never).filter((runner) => runner.name === digest);
  expect(runners.map(({ kind, leaseName }) => ({ kind, leaseName }))).toEqual([{ kind: "job", leaseName: undefined }]);
  return runners[0]!;
}
// The worker builds Pricing's own repricing evaluation subscription from its
// handler set; the runner reads its source from a separate schema here so the
// native side can hold a read-only source role.
function incumbent(target: PgTransactionalPool, source: PgTransactionalPool) {
  const services = pricing(target);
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
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 2 });
  return { runner, group: group! };
}

async function leased<T>(
  control: PgQueryable,
  owner: string,
  work: (context: ProjectionRunContext) => Promise<T>,
  lease = leaseName,
) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: lease, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the repricing evaluation lease");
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
const tables = [
  "pricing_repricing_policy_evaluations",
  "pricing_repricing_listing_outcome_facts",
  "pricing_repricing_listing_outcomes",
] as const;
// Every column of every row as the server renders it.
async function rows(db: PgQueryable) {
  const stored: Record<string, string[]> = {};
  for (const table of tables)
    stored[table] = (await db.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t ORDER BY 1`)).rows.map(
      (r) => r.row,
    );
  return stored;
}
async function outcome(db: PgQueryable, listingId: string) {
  return (
    await db.query(
      "SELECT evaluation_id,floor_binding,floor_binding_since::text,frozen_until::text,compacted_through_evaluation_id,shipping_application FROM pricing_repricing_listing_outcomes WHERE listing_id=$1",
      [listingId],
    )
  ).rows[0];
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

const all = async (db: PgQueryable, sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;
const today = "(now() AT TIME ZONE 'UTC')::date";
// What the digest keeps and requests. Times are the pass's own and days move
// with the clock, so each is compared with its neighbours and as days back.
async function digests(db: PgQueryable) {
  return {
    windows: await all(
      db,
      `SELECT ${today}-window_day AS ago,kind,assigned_floor,emitted_at IS NOT NULL AS emitted,updated_at=COALESCE(emitted_at,captured_at) AS updated,
        captured_at BETWEEN now()-interval '10 minutes' AND now() AS recent FROM pricing_repricing_digest_windows ORDER BY window_day`,
    ),
    members: await all(
      db,
      `SELECT global_position,${today}-window_day AS ago FROM pricing_repricing_digest_window_members ORDER BY 1`,
    ),
    requests: await all(
      db,
      `SELECT (to_jsonb(e)-'event_id'-'occurred_at'-'recorded_at')::text AS event,event_id LIKE 'evt\\_%' AS own_id,occurred_at<=recorded_at AS after,
        recorded_at BETWEEN now()-interval '10 minutes' AND now() AS recent
        FROM event_store_events e WHERE event_type='pricing.repricing-activity.digest-requested' ORDER BY global_position`,
    ),
    streams: await all(db, "SELECT stream_id,current_version FROM event_store_streams ORDER BY 1"),
  };
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; digest?: number };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "repricing-evaluation-runner-"));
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
        if (!(await done)) throw new Error("repricing evaluation runner exited without receipt");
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
  "replays stored repricing evaluations and requests their daily digests natively with the incumbent's rows, ledger, quarantine, compaction, replay and handback",
  async () => {
    if (!config) throw new Error("missing repricing evaluation fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_repricing_evaluation_fixture",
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
      const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}T10:00:00.000Z`;
      const evaluated = (
        evaluationId: unknown,
        n: number,
        listings: unknown,
        payload: Record<string, unknown> = {},
        streamId = stream("pol_1"),
      ) =>
        appendTo(streamId, "pricing.repricing-policy.evaluated", {
          schemaVersion: 1,
          evaluationId,
          policyId: "pol_1",
          policyRevision: "1",
          sellerAccountId: "acc_1",
          catalogItemId: "ci_1",
          productId: "p_1",
          trigger: { kind: "daily-drift-sweep", eventId: "evt_t", signalVersion: "7", occurredAt: day(n) },
          listingsEvaluated: 1,
          listingsChanged: 1,
          listingsSkipped: 0,
          listings,
          signalToEvaluationLatencyMs: 125,
          evaluatedAt: day(n),
          ...payload,
        } as JsonObject);
      const trace = (listingId: unknown, floor: unknown, extra: Record<string, unknown> = {}) => ({
        listingId,
        currentPriceAmount: "10.00",
        targetPriceAmount: "9.00",
        ruleIndex: 0,
        anchor: null,
        exhaustedAnchors: [],
        clamps: { floor, ceiling: false, maxMove: false },
        flags: [],
        outcome: "changed",
        skipReason: null,
        ...extra,
      });
      const held = { outcome: "skipped", skipReason: "within-tolerance", targetPriceAmount: "10.00" };
      const snapped = (outcome: string, extra: Record<string, unknown> = {}) => ({
        shippingThresholdSnap: { outcome, thresholdAmount: "9.00" },
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "repricing-evaluation-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "repricing-evaluation-setup", (ctx) =>
          rebuildProjectionGroup(incumbent(db, source).group, ctx),
        );
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantineDetail(native)).toEqual(await quarantineDetail(inc));
      }
      // The digest's compaction of every fact before a day, on both targets.
      const compact = async (before: number) => {
        const deleted: number[] = [];
        for (const db of [native, inc])
          deleted.push(
            await withPgTransaction(db, (tx) =>
              compactListingOutcomeFacts(tx, { retainFrom: day(before), digestedSql: "true" }),
            ),
          );
        expect(deleted[0]).toBe(deleted[1]);
        return String(deleted[0]);
      };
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
        // A price held at the floor with an applied shipping comparison beside
        // a frozen skip; the next day's skip, which keeps the run and the
        // comparison; an older evaluation arriving late; a repeated evaluation
        // that names a new listing; an evaluation without listings; ids that
        // need quoting, a numeric listing id and revision, a zone-less time, a
        // numeric and a missing comparison member; and an equal-time change
        // whose id sorts last. A fact outside the prefix and another type are
        // passed over.
        await evaluated("ev_1", 2, [
          trace("lst_1", true, snapped("snapped", { priceCurrencyCode: "USD" })),
          trace("lst_2", false, { ...held, frozenUntil: "2026-11-09T00:00:00+02:00" }),
        ]);
        await evaluated("ev_2", 3, [trace("lst_1", true, held)]);
        await evaluated("ev_0", 1, [trace("lst_1", false), trace("lst_3", true, held)]);
        await evaluated(
          "ev_1",
          4,
          [trace("lst_1", false), trace("lst_4", true)],
          { policyRevision: "9" },
          stream("pol_2"),
        );
        await evaluated("ev_4", 4, []);
        await evaluated(
          'ev,{5}"\\',
          4,
          [
            trace('lst "q"\\{,}', "true", { targetPriceAmount: 9.1, ...snapped("left"), forecasts: { mean: 1.5e21 } }),
            trace(77, false, { shippingThresholdSnap: 1 }),
            trace("lst_2", true),
          ],
          { policyRevision: 4, listingsEvaluated: "3", evaluatedAt: "2026-11-04 08:30:00" },
        );
        await evaluated("ev_6", 3, [trace("lst_3", false), trace("lst_4", true, { frozenUntil: "" + day(20) })]);
        await evaluated("ev_7", 3, [trace("lst_3", true, snapped("snapped"))]);
        await evaluated("ev_z", 5, [trace("lst_z", true)], {}, "pricings.repricing-policy-pol_z");
        await appendTo(stream("pol_1"), "pricing.repricing-policy.created", { policyId: "pol_1" });
        note("a", await probe());
        await ts();
        await parity();
        for (const listing of ["lst_1", "lst_2", "lst_3", "lst_4", 'lst "q"\\{,}', "77"])
          note("a-" + listing, JSON.stringify(await outcome(native, listing)));
        console.info("a: floor runs, freezes, shipping comparisons, late and repeated evaluations, rendering");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await evaluated("ev_8", 5, [trace("lst_1", true)]);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "repricing-evaluation-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "repricing-evaluation-incumbent" });
        await evaluated("ev_9", 6, [trace("lst_1", true, held), trace("lst_5", true)]);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "repricing-evaluation-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // The digest compacts the older facts into the outcome rows. A late
        // evaluation at or before a listing's boundary then adds its fact and
        // leaves the outcome alone, while a newer one carries the compacted
        // run at the floor on and another ends it.
        note("h-compacted", await compact(6));
        await parity();
        await evaluated("ev_late", 1, [trace("lst_1", false), trace("lst_3", false)]);
        await evaluated("ev_10", 7, [trace("lst_1", true, held)]);
        await evaluated("ev_11", 8, [trace("lst_3", false, snapped("snapped"))]);
        note("h", await probe());
        await ts();
        await parity();
        for (const listing of ["lst_1", "lst_3"]) note("h-" + listing, JSON.stringify(await outcome(native, listing)));
        console.info("h: late and new evaluations over compacted facts");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 2, as the
        // incumbent's own sync does on its target. A stray row on each side
        // survives, the compacted facts come back, and every evaluation and
        // outcome stays as it was; the next compaction clears the facts again.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO pricing_repricing_policy_evaluations VALUES ('stray','pol_s','1','acc_1','ci_1','p_1','daily-drift-sweep','evt_s','1',0,0,0,'[]',0,'2026-11-01T00:00:00Z')",
          );
        }
        const kept = await rows(native);
        const unchanged = async () => {
          const now = await rows(native);
          expect(now.pricing_repricing_policy_evaluations).toEqual(kept.pricing_repricing_policy_evaluations);
          expect(now.pricing_repricing_listing_outcomes).toEqual(kept.pricing_repricing_listing_outcomes);
          return String(now.pricing_repricing_listing_outcome_facts!.length);
        };
        note("f-kept", await unchanged());
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "repricing-evaluation-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, source).group, ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        note("f-incumbent", settled);
        await parity();
        note("f-replayed", await unchanged());
        note("f-generation", JSON.stringify(await generation(native)));
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: replay in place settles revision 2 over compacted rows");

        // An operator's rebuild replays even a current group over its rows.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        expect(await rows(native)).toEqual(await rows(inc));
        note("g-replayed", await unchanged());
        note("g-after", await probe());
        note("g-compacted", await compact(6));
        await parity();
        console.info("g: operator rebuild and the next compaction");

        // The daily activity digest: a job on a schedule. It reads a fact, its
        // evaluation and its day in one store, so each target gets a copy of the
        // facts. A day settles ten minutes after UTC midnight, and the receipts
        // are those of a run that starts later than that.
        const onBoth = async (sql: string, values: readonly unknown[] = []) => {
          for (const db of [native, inc]) await db.query(sql, values);
        };
        const back = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
        /** The source's next facts take positions above those the stores append at. */
        const room = () =>
          source.query(
            "SELECT setval('event_store_events_global_position_seq',(last_value/100+1)*100) FROM event_store_events_global_position_seq",
          );
        /** Copies the facts since the last copy to both stores, each recorded at noon as many days back as it says. */
        const share = async (recorded: Record<string, number> = {}) => {
          await onBoth(
            `INSERT INTO event_store_streams SELECT * FROM ${schemas[0]}.event_store_streams
              ON CONFLICT (stream_id) DO UPDATE SET current_version=EXCLUDED.current_version`,
          );
          await onBoth(
            `INSERT INTO event_store_events SELECT (jsonb_populate_record(e,CASE WHEN $1::jsonb ? (e.payload->>'evaluationId')
                THEN jsonb_build_object('recorded_at',(${today}-($1::jsonb->>(e.payload->>'evaluationId'))::int+time '12:00') AT TIME ZONE 'UTC')
                ELSE '{}' END)).*
              FROM ${schemas[0]}.event_store_events e
              WHERE global_position>(SELECT COALESCE(max(global_position),0) FROM event_store_events)`,
            [JSON.stringify(recorded)],
          );
          await onBoth(
            "SELECT setval('event_store_events_global_position_seq',max(global_position)) FROM event_store_events",
          );
          await room();
        };
        const project = async () => {
          await probe();
          await ts();
        };
        const warnings: unknown[] = [];
        const warn = vi.spyOn(console, "warn").mockImplementation((...told) => void warnings.push(told));
        const started = async (c: PgQueryable) =>
          JSON.stringify(await all(c, "SELECT last_started_at::text FROM platform_scheduled_runners"));
        const digested = async (db = inc, c = otherControl) => {
          const before = await started(c);
          warnings.length = 0;
          const run = () => incumbentDigest(db, c).runOnce({} as never);
          try {
            await leased(c, "digest-incumbent", run, "job:" + digest);
          } catch {
            return "threw";
          }
          if ((await started(c)) === before) return "not due";
          return warnings.length === 0 ? "done" : "late";
        };
        const comeDue = async () => {
          for (const c of [control, otherControl])
            await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        };
        // Days back and their floors, those not requested yet, the requests and the facts kept.
        const summary = async (db: PgQueryable) => {
          const { windows, requests } = await digests(db);
          const days = windows.map(
            (w) => `${w.kind === "baseline" ? "b" : ""}${w.ago}@${w.assigned_floor}${w.emitted ? "" : "?"}`,
          );
          const facts = (await rows(db)).pricing_repricing_listing_outcome_facts!.length;
          return `${days.join(" ")} requests ${requests.length} facts ${facts}`;
        };
        const digestParity = async () => {
          await parity();
          expect(await digests(native)).toEqual(await digests(inc));
          const schedules = (db: PgQueryable) =>
            all(
              db,
              `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval
                FROM platform_scheduled_runners ORDER BY 1`,
            );
          expect(await schedules(control)).toEqual(await schedules(otherControl));
        };
        const passes = async (tag: string) => {
          await comeDue();
          note(tag, [await probe({ digest: digestIntervalMs }), await digested(), await summary(native)].join(" | "));
          await digestParity();
        };
        /** As if no pass had closed the last two days yet. */
        const reopen = async () => {
          for (const table of ["pricing_repricing_digest_window_members", "pricing_repricing_digest_windows"])
            await onBoth(`DELETE FROM ${table} WHERE window_day>=${today}-2`);
        };
        const dials = async (value?: unknown) => {
          await onBoth("DELETE FROM platform_policy_documents");
          if (value !== undefined)
            await onBoth(
              `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
                VALUES ('dials','pricing.repricing-management','pricing','fixture','active',$1::text::jsonb,'2026-12-01Z','2026-12-01Z','2026-12-01Z')`,
              [JSON.stringify(value)],
            );
        };
        const patient = { digestLagWarnHours: 48 };
        const moved = (evaluationId: string, seller: string, policyId: string, days: number, listings: unknown) =>
          evaluated(
            evaluationId,
            1,
            listings,
            { sellerAccountId: "acc_" + seller, policyId, evaluatedAt: back(days) },
            stream(policyId),
          );

        // The facts of the phases before are dated, so they would come due for
        // compaction as the year goes on.
        await onBoth("DELETE FROM pricing_repricing_listing_outcome_facts");
        await dials(patient);
        const contended = async () => note("w-contended", await probe({ digest: digestIntervalMs }));
        await leased(control, "another-worker", contended, "job:" + digest);
        // The first pass takes every fact so far as digested, old ones included.
        await moved("ev_w01", "a", "pol_wa", 100, [trace("lst_w0", true)]);
        await moved("ev_w02", "a", "pol_wa", 99, [trace("lst_w0", true, held)]);
        await project();
        await share();
        await passes("w-baseline");
        note("w-waits", [await probe({ digest: digestIntervalMs }), await digested()].join(" | "));

        // Five days at once: every count, two policies and two sellers, a fact
        // that came after a later day's, a day whose evaluation has no
        // listings, a day without any and facts of today, which stay whatever
        // their age.
        await onBoth("UPDATE pricing_repricing_digest_windows SET window_day=window_day-5");
        const frozen = { flags: ["spiral-breaker"], frozenUntil: day(20) };
        await moved("ev_w1", "a", "pol_wa", 98, [trace("lst_w1", true)]);
        await moved("ev_w2", "a", "pol_wa2", 97, [
          trace("lst_w1", false, { clamps: { floor: false, ceiling: true, maxMove: true } }),
          trace("lst_w2", true, { outcome: "skipped", skipReason: "budget-exhausted" }),
        ]);
        await moved("ev_w3", "b", "pol_wb", 97, [
          trace("lst_w3", false, { outcome: "pause-requested" }),
          trace("lst_w4", false, { ...held, ...frozen }),
          trace("lst_w5", false, frozen),
        ]);
        await moved("ev_w4", "b", "pol_wb", 96, [trace("lst_w3", true)]);
        await moved("ev_w5", "c", "pol_wc", 97, [trace("lst_w6", false)]);
        await moved("ev_w6", "a", "pol_wa", 96, []);
        await moved("ev_w7", "a", "pol_wa", 95, [trace("lst_w1", true, held)]);
        await moved("ev_w8", "a", "pol_wa", 94, [trace("lst_w7", false)]);
        await moved("ev_w9", "a", "pol_wa", 93, [trace("lst_w7", true)]);
        await project();
        await share({ ev_w1: 5, ev_w2: 5, ev_w3: 5, ev_w4: 3, ev_w5: 6, ev_w6: 4, ev_w7: 1, ev_w8: 0, ev_w9: 0 });
        await passes("w-days");
        note(
          "w-requests",
          JSON.stringify(
            await all(
              native,
              `SELECT ${today}-(payload->>'day')::date AS ago,stream_id='pricing.repricing-activity-digest-'||(payload->>'digestId')
                  AND payload->>'digestId'=(payload->>'sellerAccountId')||'-'||(payload->>'day') AS named,
                for_account_id AS seller,payload-'day'-'digestId'-'sellerAccountId' AS counts
                FROM event_store_events WHERE event_type='pricing.repricing-activity.digest-requested' ORDER BY global_position`,
            ),
          ),
        );
        await passes("w-nothing-new");

        // A pass that ended before it marked its day asked already: only the
        // seller without a request gets one.
        await reopen();
        await moved("ev_w10", "d", "pol_wd", 92, [trace("lst_w8", true)]);
        await project();
        await share({ ev_w10: 1 });
        await passes("w-asked-already");

        // A day waits for its evaluations, and the day after it for that day.
        // Once it is late the native pass fails where the incumbent warns.
        await reopen();
        await moved("ev_w11", "e", "pol_we", 91, [trace("lst_w9", true)]);
        await share({ ev_w11: 2 });
        await passes("w-behind");
        await dials();
        await passes("w-late");
        await project();
        await passes("w-caught-up");
        await reopen();
        await onBoth(
          "UPDATE pricing_repricing_policy_evaluations SET evaluation_id='gone' WHERE evaluation_id='ev_w11'",
        );
        await passes("w-missing");
        await onBoth(
          "UPDATE pricing_repricing_policy_evaluations SET evaluation_id='ev_w11' WHERE evaluation_id='gone'",
        );
        await passes("w-found");

        // Dials the policy refuses end the pass before it does anything.
        await reopen();
        await dials({ digestSettleMinutes: 0 });
        await passes("w-refused");
        await dials(patient);
        await passes("w-corrected");

        // The incumbent goes on from a day a native pass held, and during a
        // handover one of them runs each interval.
        await reopen();
        await moved("ev_w12", "f", "pol_wf", 91, [trace("lst_w9", false)]);
        await share({ ev_w12: 1 });
        await comeDue();
        note("w-held", [await probe({ digest: digestIntervalMs }), await summary(native)].join(" | "));
        note("w-incumbent-waits", await digested(native, control));
        await project();
        await comeDue();
        note("w-goes-on", [await digested(native, control), await digested(), await summary(native)].join(" | "));
        note("w-native-waits", await probe({ digest: digestIntervalMs }));
        await digestParity();
        warn.mockRestore();
        console.info("w: the daily activity digest");

        // The handler's throw and PostgreSQL's rejections: no trigger (and a
        // later fact on that stream), a trigger without members, listings
        // absent, null and an object, a null listing, no floor clamp, one
        // listing named twice, an unparseable time, a fractional count, a
        // floor and a freeze that do not parse, a listing without an id, and
        // an object listing id whose facts PostgreSQL refuses first. Each
        // quarantines its stream and defers later facts, while another stream
        // keeps moving.
        await evaluated("ev_q1", 9, [trace("lst_1", true)], { trigger: null }, stream("pol_q01"));
        await evaluated("ev_q1b", 9, [trace("lst_1", true)], {}, stream("pol_q01"));
        await evaluated("ev_q2", 9, [], { trigger: "sweep" }, stream("pol_q02"));
        await evaluated("ev_q3", 9, undefined, {}, stream("pol_q03"));
        await evaluated("ev_q4", 9, null, {}, stream("pol_q04"));
        await evaluated("ev_q5", 9, { listingId: "lst_1" }, {}, stream("pol_q05"));
        await evaluated("ev_q6", 9, [trace("lst_1", true), null], {}, stream("pol_q06"));
        await evaluated("ev_q7", 9, [trace("lst_1", undefined)], {}, stream("pol_q07"));
        await evaluated("ev_q8", 9, [trace("lst_1", true), trace("lst_1", false)], {}, stream("pol_q08"));
        await evaluated("ev_q9", 9, [trace("lst_1", true)], { evaluatedAt: "soon" }, stream("pol_q09"));
        await evaluated("ev_q10", 9, [trace("lst_1", true)], { listingsChanged: 1.5 }, stream("pol_q10"));
        await evaluated("ev_q11", 9, [trace("lst_1", "maybe")], {}, stream("pol_q11"));
        await evaluated("ev_q12", 9, [trace("lst_1", true, { frozenUntil: "later" })], {}, stream("pol_q12"));
        await evaluated("ev_q13", 9, [trace(undefined, true)], {}, stream("pol_q13"));
        await evaluated("ev_q14", 9, [trace({ a: 1 }, null)], {}, stream("pol_q14"));
        await evaluated("ev_12", 9, [trace("lst_6", false)]);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("pol_q08") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "repricing-evaluation-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("pol_q08"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: the throw and PostgreSQL's rejections quarantine the same streams; retries match");

        // An object revision, an array policy id and an object listing id
        // whose facts PostgreSQL takes: the native runner stalls the group
        // without writing, and the incumbent applies each on handback.
        for (const [label, evaluationId, listing, payload] of [
          ["o", "ev_o", "lst_o", { policyRevision: { a: 1 } }],
          ["p", "ev_p", "lst_p", { policyId: ["pol_1", null] }],
          ["l", "ev_l", { b: 1 }, {}],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const rowsBefore = await rows(native);
          const at = await evaluated(evaluationId, 10, [trace(listing, true)], payload);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and writes no row.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect(await rows(native)).toEqual(rowsBefore);
          note(label + "-incumbent", String((await ts(native, control, "repricing-evaluation-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          const written = await native.query(
            "SELECT policy_id,policy_revision,(SELECT listing_id FROM pricing_repricing_listing_outcome_facts WHERE evaluation_id=$1) AS listing_id FROM pricing_repricing_policy_evaluations WHERE evaluation_id=$1",
            [evaluationId],
          );
          note(label + "-row", JSON.stringify(written.rows));
        }
        console.info("o, p, l: object and array binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "repricing-evaluation-incumbent", (ctx) =>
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
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

const RECEIPTS = [
  "empty=applied 0 0",
  // A fact outside the prefix and another type are passed over.
  "a=applied 10 8",
  // The skip keeps the run at the floor and the comparison the change before it applied.
  'a-lst_1={"evaluation_id":"ev_2","floor_binding":true,"floor_binding_since":"2026-11-02 10:00:00+00","frozen_until":null,"compacted_through_evaluation_id":null,"shipping_application":{"decision":"snapped","policyId":"pol_1","appliedAt":"2026-11-02T10:00:00+00:00","priceAmount":"9.00","currencyCode":"USD","evaluationId":"ev_1","sellerAccountId":"acc_1"}}',
  'a-lst_2={"evaluation_id":"ev,{5}\\"\\\\","floor_binding":true,"floor_binding_since":"2026-11-04 08:30:00+00","frozen_until":null,"compacted_through_evaluation_id":null,"shipping_application":null}',
  // Of two evaluations at one time the later id wins.
  'a-lst_3={"evaluation_id":"ev_7","floor_binding":true,"floor_binding_since":"2026-11-03 10:00:00+00","frozen_until":null,"compacted_through_evaluation_id":null,"shipping_application":{"decision":"snapped","policyId":"pol_1","appliedAt":"2026-11-03T10:00:00+00:00","priceAmount":"9.00","currencyCode":null,"evaluationId":"ev_7","sellerAccountId":"acc_1"}}',
  'a-lst_4={"evaluation_id":"ev_1","floor_binding":true,"floor_binding_since":"2026-11-03 10:00:00+00","frozen_until":null,"compacted_through_evaluation_id":null,"shipping_application":null}',
  'a-lst "q"\\{,}={"evaluation_id":"ev,{5}\\"\\\\","floor_binding":true,"floor_binding_since":"2026-11-04 08:30:00+00","frozen_until":null,"compacted_through_evaluation_id":null,"shipping_application":{"decision":"left","policyId":"pol_1","appliedAt":"2026-11-04T08:30:00+00:00","priceAmount":"9.1","currencyCode":null,"evaluationId":"ev,{5}\\"\\\\","sellerAccountId":"acc_1"}}',
  'a-77={"evaluation_id":"ev,{5}\\"\\\\","floor_binding":false,"floor_binding_since":null,"frozen_until":null,"compacted_through_evaluation_id":null,"shipping_application":{"decision":null,"policyId":"pol_1","appliedAt":"2026-11-04T08:30:00+00:00","priceAmount":"9.00","currencyCode":null,"evaluationId":"ev,{5}\\"\\\\","sellerAccountId":"acc_1"}}',
  "b-incumbent=1",
  "b-native=applied 12 1",
  // Every older fact but each listing's newest.
  "h-compacted=8",
  "h=applied 15 3",
  // The run is carried over the boundary; a late evaluation below it changes nothing.
  'h-lst_1={"evaluation_id":"ev_10","floor_binding":true,"floor_binding_since":"2026-11-02 10:00:00+00","frozen_until":null,"compacted_through_evaluation_id":"ev_8","shipping_application":null}',
  'h-lst_3={"evaluation_id":"ev_11","floor_binding":false,"floor_binding_since":null,"frozen_until":null,"compacted_through_evaluation_id":"ev_6","shipping_application":{"decision":"snapped","policyId":"pol_1","appliedAt":"2026-11-08T10:00:00+00:00","priceAmount":"9.00","currencyCode":null,"evaluationId":"ev_11","sellerAccountId":"acc_1"}}',
  "f-kept=11",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  // The compacted facts and the late evaluations' come back until the next compaction.
  "f-replayed=19",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":2}',
  "f-current=current",
  "f-after=applied 15 0",
  "g-steps=reset,completed",
  "g-replayed=19",
  "g-after=applied 15 0",
  "g-compacted=11",
  // The digest's receipts are due, ran and acted, how the incumbent's pass ended, then each day back with the
  // position it was assigned through, a question mark while its digests are not requested, and what is stored.
  "w-contended=contended",
  "w-baseline=ran 3 3 2 | done | b1@17 requests 0 facts 1",
  "w-waits=not due | not due",
  // The fact of four days back follows one of three days back, so both days start from the floor below the two.
  "w-days=ran 12 12 11 | done | b6@17 5@103 4@103 3@106 2@106 1@107 requests 5 facts 9",
  // No request for a day without listings or without facts.
  'w-requests=[{"ago":5,"named":true,"seller":"acc_a","counts":{"floorClamped":2,"schemaVersion":1,"ceilingClamped":1,"maxMoveClamped":1,"budgetExhausted":1,"listingsChanged":2,"withinTolerance":0,"policiesEvaluated":2,"spiralBreakerTrips":0,"pausedForMissingInput":0}},{"ago":5,"named":true,"seller":"acc_b","counts":{"floorClamped":0,"schemaVersion":1,"ceilingClamped":0,"maxMoveClamped":0,"budgetExhausted":0,"listingsChanged":1,"withinTolerance":1,"policiesEvaluated":1,"spiralBreakerTrips":1,"pausedForMissingInput":1}},{"ago":5,"named":true,"seller":"acc_c","counts":{"floorClamped":0,"schemaVersion":1,"ceilingClamped":0,"maxMoveClamped":0,"budgetExhausted":0,"listingsChanged":1,"withinTolerance":0,"policiesEvaluated":1,"spiralBreakerTrips":0,"pausedForMissingInput":0}},{"ago":3,"named":true,"seller":"acc_b","counts":{"floorClamped":1,"schemaVersion":1,"ceilingClamped":0,"maxMoveClamped":0,"budgetExhausted":0,"listingsChanged":1,"withinTolerance":0,"policiesEvaluated":1,"spiralBreakerTrips":0,"pausedForMissingInput":0}},{"ago":1,"named":true,"seller":"acc_a","counts":{"floorClamped":1,"schemaVersion":1,"ceilingClamped":0,"maxMoveClamped":0,"budgetExhausted":0,"listingsChanged":0,"withinTolerance":1,"policiesEvaluated":1,"spiralBreakerTrips":0,"pausedForMissingInput":0}}]',
  "w-nothing-new=ran 2 2 0 | done | b6@17 5@103 4@103 3@106 2@106 1@107 requests 5 facts 9",
  "w-asked-already=ran 6 6 4 | done | b6@17 5@103 4@103 3@106 2@106 1@107 requests 6 facts 10",
  "w-behind=ran 6 6 2 | done | b6@17 5@103 4@103 3@106 2@106? 1@107? requests 6 facts 10",
  // The day before last is late once six hours have passed, at any time of this one.
  "w-late=digest refused | late | b6@17 5@103 4@103 3@106 2@106? 1@107? requests 6 facts 10",
  "w-caught-up=ran 4 4 2 | done | b6@17 5@103 4@103 3@106 2@106 1@107 requests 7 facts 11",
  "w-missing=digest refused | late | b6@17 5@103 4@103 3@106 2@106? 1@107? requests 7 facts 11",
  "w-found=ran 4 4 2 | done | b6@17 5@103 4@103 3@106 2@106 1@107 requests 7 facts 11",
  "w-refused=digest refused | threw | b6@17 5@103 4@103 3@106 requests 7 facts 11",
  "w-corrected=ran 6 6 4 | done | b6@17 5@103 4@103 3@106 2@106 1@107 requests 7 facts 11",
  "w-held=ran 6 6 3 | b6@17 5@103 4@103 3@106 2@106 1@107? requests 7 facts 11",
  "w-incumbent-waits=not due",
  "w-goes-on=done | done | b6@17 5@103 4@103 3@106 2@106 1@107 requests 8 facts 11",
  "w-native-waits=not due",
  // A throw and thirteen PostgreSQL rejections, and a moving stream; q01's second
  // evaluation is deferred behind its refusal.
  "d=applied 516 16",
  'd-blocked=[["pricing.repricing-policy-pol_q01",1],["pricing.repricing-policy-pol_q02",0],["pricing.repricing-policy-pol_q03",0],["pricing.repricing-policy-pol_q04",0],["pricing.repricing-policy-pol_q05",0],["pricing.repricing-policy-pol_q06",0],["pricing.repricing-policy-pol_q07",0],["pricing.repricing-policy-pol_q08",0],["pricing.repricing-policy-pol_q09",0],["pricing.repricing-policy-pol_q10",0],["pricing.repricing-policy-pol_q11",0],["pricing.repricing-policy-pol_q12",0],["pricing.repricing-policy-pol_q13",0],["pricing.repricing-policy-pol_q14",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  // Each stall is a refused page on the native side.
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 517 0",
  // The incumbent binds the object's JSON text.
  'o-row=[{"policy_id":"pol_1","policy_revision":"{\\"a\\":1}","listing_id":"lst_o"}]',
  "p-native=page refused",
  "p-incumbent=1",
  "p-resume=applied 518 0",
  // The incumbent binds the array literal.
  'p-row=[{"policy_id":"{\\"pol_1\\",NULL}","policy_revision":"1","listing_id":"lst_p"}]',
  "l-native=page refused",
  "l-incumbent=1",
  "l-resume=applied 519 0",
  // The fact keeps jsonb's spelling of the id, which the bound text does not match.
  'l-row=[{"policy_id":"pol_1","policy_revision":"1","listing_id":"{\\"b\\": 1}"}]',
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'pricing.pricing-repricing-evaluation-projection' cannot complete rebuild with blocked streams.",
  'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":2}',
];
