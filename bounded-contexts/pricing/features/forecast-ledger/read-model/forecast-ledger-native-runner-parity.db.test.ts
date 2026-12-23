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
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as pricingModule } from "../../../index";
import { createPricingMaintenanceRunners } from "../../../support/runtime-support/worker-jobs";
import { insertForecastLedgerEntries } from "./queries";

const name = "pricing_forecast_ledger_runner_parity";
const identity = "pricing-forecast-ledger-projection";
const key = identity + ":pricing:v1";
const leaseName = "projection-group:pricing." + identity;
const eventTypes = ["pricing.repricing-policy.evaluated"];
const grading = "pricing.forecast-grading";
const gradingIntervalMs = 300_000;
const dayMs = 86_400_000;

const roles = [
  "forecast_ledger_source_reader",
  "forecast_ledger_target_writer",
  "forecast_ledger_lease_writer",
] as const;
const schemas = [
  "forecast_ledger_events",
  "forecast_ledger_native",
  "forecast_ledger_control",
  "forecast_ledger_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PRICING_FORECAST_LEDGER_RUNNER_URL,
    marker = process.env.PRICING_FORECAST_LEDGER_RUNNER_MARKER,
    binary = process.env.PRICING_FORECAST_LEDGER_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_FORECAST_LEDGER_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_forecast_ledger_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_forecast_ledger_runner_parity$/u.test(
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
    throw new Error("invalid forecast ledger runner fixture");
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
          [name, "forecast-ledger-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO forecast_ledger_source_reader",
  );
  // A pass only inserts entries; replay-only recovery truncates nothing.
  // The reset clears the subscription's ledger, checkpoint and marker. The
  // grading reads sales and stock, replaces its grades and appends its facts.
  await native.query(`GRANT SELECT,INSERT ON pricing_forecast_ledger_entries TO forecast_ledger_target_writer;
        GRANT SELECT ON pricing_market_listing_inputs,pricing_market_trades,pricing_own_sale_observations,platform_policy_documents TO forecast_ledger_target_writer;
        GRANT SELECT,INSERT,DELETE ON pricing_forecast_grades TO forecast_ledger_target_writer;
        GRANT SELECT,INSERT,UPDATE ON pricing_forecast_grading_inputs,event_store_streams TO forecast_ledger_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO forecast_ledger_target_writer;
        GRANT USAGE,SELECT ON SEQUENCE event_store_events_global_position_seq TO forecast_ledger_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO forecast_ledger_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO forecast_ledger_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO forecast_ledger_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO forecast_ledger_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO forecast_ledger_lease_writer`);
  return { source, native, control, inc, otherControl, passwords };
}

const pricing = (target: PgTransactionalPool) =>
  pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
/** The worker's own scheduled runner of the forecast grading, over this target and control plane. */
function incumbentGrading(target: PgTransactionalPool, control: PgTransactionalPool) {
  const runners = createPricingMaintenanceRunners({
    services: { pricing: pricing(target) },
    config: { marketRollupsCloserIntervalMs: gradingIntervalMs },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never).filter((runner) => runner.name === grading);
  expect(runners.map(({ kind, leaseName }) => ({ kind, leaseName }))).toEqual([{ kind: "job", leaseName: undefined }]);
  return runners[0]!;
}
// The worker builds Pricing's own forecast ledger subscription from its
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
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 1 });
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
  if (!result.acquired) throw new Error("incumbent could not acquire the forecast ledger lease");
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
      "SELECT entry_id,global_position,evaluation_id,seller_account_id,catalog_catalog_item_id,product_id,listing_id,role,goal_id,goal_version,curve_version,price_amount,quantity,priced_at::text AS priced_at,forecasts FROM pricing_forecast_ledger_entries ORDER BY entry_id",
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

const all = async (db: PgQueryable, sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;
/** Both runtimes take their powers from different libraries, which differ in the last bits. */
const rounded = (value: unknown): unknown => {
  if (typeof value === "number") return Number(value.toPrecision(12));
  if (Array.isArray(value)) return value.map(rounded);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([member, of]) => [member, rounded(of)]));
};
// What the grading keeps and records. Times are the pass's own, so each is
// compared with its neighbours.
async function grades(db: PgQueryable) {
  const recent = (column: string) => `${column} BETWEEN now()-interval '30 minutes' AND now() AS ${column}`;
  return rounded({
    inputs: await all(
      db,
      `SELECT goal_id,goal_version,role,closed_on::text,rules_version,input_version,${recent("graded_at")},${recent("checked_at")}
        FROM pricing_forecast_grading_inputs ORDER BY 1,2,3,4`,
    ),
    grades: await all(
      db,
      `SELECT goal_id,goal_version,role,forecast_kind,model,horizon_days,closed_on::text,rules_version,input_version,grade,${recent("graded_at")}
        FROM pricing_forecast_grades ORDER BY 1,2,3,4,5,6,7`,
    ),
    facts: await all(
      db,
      `SELECT to_jsonb(e)-'event_id'-'occurred_at'-'recorded_at'-'payload' AS event,payload-'gradedAt' AS payload,
        event_id LIKE 'evt\\_%' AS own_id,(payload->>'gradedAt')::timestamptz=occurred_at AS graded,${recent("occurred_at")},${recent("recorded_at")}
        FROM event_store_events e ORDER BY global_position`,
    ),
    streams: await all(db, "SELECT stream_id,current_version FROM event_store_streams ORDER BY 1"),
  });
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; grading?: number };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "forecast-ledger-runner-"));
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
        if (!(await done)) throw new Error("forecast ledger runner exited without receipt");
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
  "replays stored repricing evaluations natively into the Forecast Ledger and grades its forecasts with the incumbent's rows, ledger, quarantine, grades, facts, replay and handback",
  async () => {
    if (!config) throw new Error("missing forecast ledger fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_forecast_ledger_fixture",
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
      const evaluated = (
        evaluationId: string,
        listings: unknown,
        payload: Record<string, unknown> = {},
        streamId = stream("pol_1"),
      ) =>
        appendTo(streamId, "pricing.repricing-policy.evaluated", {
          evaluationId,
          sellerAccountId: "acc_1",
          catalogItemId: "ci_1",
          productId: "p_1",
          evaluatedAt: "2026-12-01T10:00:00Z",
          listings,
          ...payload,
        } as JsonObject);
      const goal = (goalId = "g_1", goalVersion: unknown = 1, curveVersion: unknown = 7) => ({
        goalId,
        goalVersion,
        curveVersion,
      });
      const priced = (listingId: unknown, trace: Record<string, unknown> = {}) => ({
        listingId,
        quantity: 2,
        outcome: "changed",
        skipReason: null,
        targetPriceAmount: "10.00",
        anchor: { goal: goal() },
        forecasts: { "sell-through": { p: 0.25, days: 14 } },
        ...trace,
      });
      const shadow = (goalId: unknown, anchorIndex: unknown, extra: Record<string, unknown> = {}) => ({
        goalId,
        goalVersion: 1,
        curveVersion: null,
        anchorIndex,
        skipped: null,
        targetPriceAmount: "9.50",
        ...extra,
      });
      const ts = (db = inc, c = otherControl, owner = "forecast-ledger-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "forecast-ledger-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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
        // An emitted price with two shadows, one passed over; a price held
        // within tolerance with no quantity or forecasts; a skip and a
        // notification, which price nothing; a trace that is a string. Then
        // values that need quoting or JavaScript's rendering: a comma, braces,
        // quotes and a backslash in ids, a numeric target and a text curve
        // version, a null anchor index, zero quantity, JSON numbers in
        // forecasts and a zone-less and an offset time. A repeated evaluation
        // and a duplicate entry within one evaluation change nothing; an
        // evaluation pricing nothing writes nothing. A fact outside the prefix
        // and another type are passed over.
        await evaluated("ev_1", [
          priced("lst_1", {
            quantity: 3,
            shadow: [shadow("g_2", 0), shadow("g_3", 1, { skipped: "no-anchor", targetPriceAmount: null })],
          }),
          priced("lst_2", {
            outcome: "skipped",
            skipReason: "within-tolerance",
            quantity: undefined,
            forecasts: undefined,
          }),
          priced("lst_3", { outcome: "skipped", skipReason: "halted" }),
          priced("lst_4", { outcome: "notify-only" }),
          "lst_5",
        ]);
        await evaluated(
          'ev,{2}"\\',
          [
            priced('lst "q"\\{,}', {
              targetPriceAmount: 3.1,
              quantity: 0,
              anchor: { goal: goal("g_1", 2, null) },
              forecasts: { mean: 1.5e21, label: 'say "hi"', n: [1, null] },
              shadow: [shadow("g_4", null, { goalVersion: 3, forecasts: null })],
            }),
            priced("lst_6", { anchor: { goal: goal("g_5", 1, "12") }, targetPriceAmount: "4", shadow: null }),
          ],
          { evaluatedAt: "2026-12-02 08:30:00" },
        );
        await evaluated("ev_1", [priced("lst_1", { targetPriceAmount: "99.00" })], {}, stream("pol_2"));
        await evaluated("ev_3", [priced("lst_7"), priced("lst_7", { targetPriceAmount: "11.00" })], {
          evaluatedAt: "2026-12-03T10:00:00.5+02:00",
        });
        await evaluated("ev_4", []);
        await evaluated("ev_z", [priced("lst_z")], {}, "pricings.repricing-policy-pol_z");
        await appendTo(stream("pol_1"), "pricing.repricing-policy.created", { policyId: "pol_1" });
        note("a", await probe());
        await ts();
        await parity();
        const a = await rows(native);
        expect(a.map((r) => r.entry_id).sort()).toEqual(
          [
            'ev,{2}"\\:lst "q"\\{,}:incumbent:g_1@2',
            'ev,{2}"\\:lst "q"\\{,}:shadow:g_4@3:',
            'ev,{2}"\\:lst_6:incumbent:g_5@1',
            "ev_1:lst_1:incumbent:g_1@1",
            "ev_1:lst_1:shadow:g_2@1:0",
            "ev_1:lst_2:incumbent:g_1@1",
            "ev_3:lst_7:incumbent:g_1@1",
          ].sort(),
        );
        console.info("a: incumbent and shadow entries, quoting, rendering, repeats and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await evaluated("ev_5", [priced("lst_8")]);
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "forecast-ledger-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "forecast-ledger-incumbent" });
        await evaluated("ev_6", [priced("lst_9", { shadow: [shadow("g_2", 4)] })]);
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "forecast-ledger-native" });
        await ts();
        await parity();
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (replay-only clears no table) and settle revision 1, as the
        // incumbent's own sync does on its target. A stray row on each side
        // survives, and every replayed entry stays as first written.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            "INSERT INTO pricing_forecast_ledger_entries (entry_id,global_position,evaluation_id,seller_account_id,catalog_catalog_item_id,product_id,listing_id,role,goal_id,goal_version,price_amount,priced_at,forecasts) VALUES ('stray',1,'ev_s','acc_1','ci_1','p_1','lst_s','incumbent','g_1',1,1,'2026-12-01T00:00:00Z','{}')",
          );
        }
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "forecast-ledger-incumbent", (ctx) =>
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

        // The derivation's throws and PostgreSQL's rejections: no listings
        // (and a later fact on that stream), a null trace, a shadow that is a
        // string, a null shadow, a price with no target (undefined is not
        // null, so it binds NULL), a fractional goal version, an unparseable
        // time, a negative quantity and a goal that is `true`, whose undefined
        // id binds NULL. Each quarantines its stream and defers
        // later facts, while another stream keeps moving.
        await evaluated("ev_q1", undefined, {}, stream("pol_q1"));
        await evaluated("ev_q1b", [priced("lst_1")], {}, stream("pol_q1"));
        await evaluated("ev_q2", [priced("lst_1"), null], {}, stream("pol_q2"));
        await evaluated("ev_q3", [priced("lst_1", { shadow: "g_2" })], {}, stream("pol_q3"));
        await evaluated("ev_q4", [priced("lst_1", { shadow: [null] })], {}, stream("pol_q4"));
        await evaluated("ev_q5", [priced("lst_1", { targetPriceAmount: undefined })], {}, stream("pol_q5"));
        await evaluated("ev_q6", [priced("lst_1", { anchor: { goal: goal("g_1", 1.5) } })], {}, stream("pol_q6"));
        await evaluated("ev_q7", [priced("lst_1")], { evaluatedAt: "soon" }, stream("pol_q7"));
        await evaluated("ev_q8", [priced("lst_1", { quantity: -1 })], {}, stream("pol_q8"));
        await evaluated("ev_q9", [priced("lst_1", { anchor: { goal: true } })], {}, stream("pol_q9"));
        await evaluated("ev_7", [priced("lst_10")]);
        note("d", await probe());
        await ts();
        await parity();
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("pol_q6") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "forecast-ledger-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("pol_q6"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An object rendered into the entry id and bound as the goal id, and
        // an array bound as a bigint element: the native runner stalls the
        // group without writing, and the incumbent applies each on handback.
        for (const [label, evaluationId, trace] of [
          ["o", "ev_o", priced("lst_o", { anchor: { goal: goal({ a: 1 } as never) } })],
          ["c", "ev_c", priced("lst_c", { anchor: { goal: goal("g_1", 1, [5]) } })],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await evaluated(evaluationId, [trace]);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          // The stall quarantines no stream and writes no entry.
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          expect((await rows(native)).map((r) => r.evaluation_id)).not.toContain(evaluationId);
          note(label + "-incumbent", String((await ts(native, control, "forecast-ledger-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          const written = (await rows(native)).find((r) => r.evaluation_id === evaluationId);
          note(
            label + "-row",
            written ? JSON.stringify([written.entry_id, written.goal_id, written.curve_version]) : "none",
          );
        }
        console.info("o, c: object and array binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "forecast-ledger-incumbent", (ctx) =>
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

        // The scheduled grading of the ledger's forecasts, over entries, sales
        // and stock of its own on each side.
        const onBoth = async (sql: string, values: readonly unknown[] = []) => {
          for (const db of [native, inc]) await db.query(sql, values);
        };
        const midnight = Math.floor(Date.now() / dayMs) * dayMs;
        const back = (days: number) => new Date(midnight - days * dayMs).toISOString();
        const days = (first: number, last: number) => Array.from({ length: first - last + 1 }, (_, i) => first - i);
        type Entry = Parameters<typeof insertForecastLedgerEntries>[1][number];
        let position = 100;
        const add = async (
          listingId: string,
          on: readonly number[],
          forecasts: unknown,
          scope: Pick<Entry, "goalVersion" | "role"> = { goalVersion: 1, role: "incumbent" },
          quantity: number | null = 1,
          sides = [native, inc],
        ) => {
          position += 1;
          for (const db of sides)
            await insertForecastLedgerEntries(
              db,
              on.map((day) => ({
                entryId: `w_${day}:${listingId}:${scope.role}:g_w@${scope.goalVersion}`,
                evaluationId: `w_${day}`,
                sellerAccountId: "acc_w",
                catalogItemId: "ci_w",
                productId: "p_w",
                listingId,
                goalId: "g_w",
                ...scope,
                curveVersion: 1,
                priceAmount: "5.00",
                quantity,
                pricedAt: back(day),
                forecasts: forecasts as Entry["forecasts"],
              })),
              String(position),
            );
        };
        const ownSale = (id: string, item: string, daysAgo: number, applied = 1) =>
          onBoth(
            `INSERT INTO pricing_own_sale_observations
              (sale_event_id,seller_account_id,inventory_item_id,catalog_catalog_item_id,product_id,source,offline_channel,applied_quantity,recorded_at,updated_at)
              VALUES ($1,'acc_w',$2,'ci_w','p_w','offline','in-store',$3,$4,$4)`,
            [id, item, applied, back(daysAgo)],
          );
        const graded = async (db = inc, c = otherControl) => {
          const started = () => all(c, "SELECT last_started_at::text FROM platform_scheduled_runners");
          const before = JSON.stringify(await started());
          const run = () => incumbentGrading(db, c).runOnce({} as never);
          try {
            const { processed } = await leased(c, "grading-incumbent", run, "job:" + grading);
            return JSON.stringify(await started()) === before ? "not due" : String(processed);
          } catch {
            return "threw";
          }
        };
        const stored = async (db: PgQueryable) => {
          const [counts] = await all(
            db,
            `SELECT (SELECT count(*) FROM pricing_forecast_grades) AS grades,
              (SELECT count(*) FROM event_store_events WHERE event_type='pricing.forecast.graded') AS facts`,
          );
          return `grades ${counts!.grades} facts ${counts!.facts}`;
        };
        const gradingParity = async () => {
          expect(await grades(native)).toEqual(await grades(inc));
          const schedules = (db: PgQueryable) =>
            all(
              db,
              `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval
                FROM platform_scheduled_runners ORDER BY 1`,
            );
          expect(await schedules(control)).toEqual(await schedules(otherControl));
        };
        const comeDue = async () => {
          for (const c of [control, otherControl])
            await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        };
        /** As if every scope was last checked more than an hour ago. */
        const age = () =>
          onBoth("UPDATE pricing_forecast_grading_inputs SET checked_at=checked_at-interval '61 minutes'");
        const gradeNatively = () => probe({ grading: gradingIntervalMs });
        const passes = async (tag: string) => {
          await comeDue();
          note(tag, [await gradeNatively(), await graded(), await stored(native)].join(" | "));
          await gradingParity();
        };
        const members = async () =>
          JSON.stringify(
            (
              await all(
                native,
                `SELECT concat_ws(' ',role,'v'||goal_version,forecast_kind,model,horizon_days||'d',grade->>'count') AS cohort,
                  round((grade->>'count')::numeric*(grade->>'soldShare')::numeric) AS sold
                  FROM pricing_forecast_grades ORDER BY role,goal_version,forecast_kind,model,horizon_days`,
              )
            ).map((row) => `${row.cohort}/${row.sold}`),
          );
        const dials = async (value?: unknown) => {
          await onBoth("DELETE FROM platform_policy_documents");
          if (value !== undefined)
            await onBoth(
              `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
                VALUES ('dials','pricing.forecast-ledger','pricing','fixture','active',$1::text::jsonb,'2026-12-01Z','2026-12-01Z','2026-12-01Z')`,
              [JSON.stringify(value)],
            );
        };

        await onBoth("DELETE FROM pricing_forecast_ledger_entries");
        // Twelve listings priced for six weeks, more than a cohort's deciles,
        // half of them under a second kind whose model needs quoting. Of
        // these 01 sells on the tape, 02's trade was refunded, 03 sells
        // offline, 04's offline sale applied to nothing and 05 sells after the
        // longest horizon. 13 stops being priced in stock, 14 out of stock
        // within the grace of the longest horizon only, 15 changes model
        // midway, 16 has no traced quantity, 17 starts out of stock, 18
        // records no forecast it was priced on and 19 was never listed.
        const listings = days(18, 1).map((n) => "lst_w" + String(19 - n).padStart(2, "0"));
        const out = new Set(["lst_w14"]);
        await onBoth(
          `INSERT INTO pricing_market_listing_inputs
            (listing_id,seller_account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,price_currency_code,quantity_cap,status,updated_at,last_stream_version)
            SELECT listing_id,'acc_w','inv_'||listing_id,'ci_w','p_w',5,'USD',cap,status,now(),1
            FROM unnest($1::text[],$2::integer[],$3::text[]) AS listing(listing_id,cap,status)`,
          [
            listings,
            listings.map((listing) => (out.has(listing) ? 0 : 1)),
            listings.map((listing) => (out.has(listing) ? "withdrawn" : "active")),
          ],
        );
        for (const [index, listing] of listings.slice(0, 12).entries())
          await add(listing, days(42, 1), {
            curve: { medianSellDays: 3.7 * (index + 1), model: "builder-v1" },
            ...(index % 2 === 0
              ? { "buyer-choice": { medianSellDays: 40 / (index + 3), model: 'cohort "é", 1' } }
              : {}),
          });
        const curve = (medianSellDays: number, model = "builder-v1") => ({ curve: { medianSellDays, model } });
        await add("lst_w13", days(42, 35), curve(9));
        await add("lst_w14", days(42, 17), curve(11.5));
        await add("lst_w15", days(42, 24), curve(20));
        await add("lst_w15", days(23, 1), curve(21, "builder-v2"));
        await add("lst_w16", days(42, 1), curve(10), undefined, null);
        await add("lst_w17", days(42, 30), curve(6), undefined, 0);
        await add("lst_w17", days(29, 1), curve(6));
        await add("lst_w18", days(42, 1), {});
        await add("lst_w19", days(42, 1), curve(33));
        const shadowed = { goalVersion: 2, role: "shadow" as const };
        await add("lst_w01", days(42, 1), curve(12.25), shadowed);
        await add("lst_w02", days(42, 20), curve(80), shadowed);
        // An entry of today and one from before the window are not read.
        await add("lst_w03", [0, 57], curve(1), { goalVersion: 3, role: "incumbent" });
        await onBoth(
          `INSERT INTO pricing_market_trades
            (order_id,line_id,inventory_item_id,seller_account_id,buyer_account_id,catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,sold_at,excluded,exclusion_reason,updated_at)
            VALUES ('ord_1','line_1','inv_lst_w01','acc_w','acc_b','ci_w','p_w',5,'USD',1,'listing',$1,false,NULL,$1),
              ('ord_2','line_1','inv_lst_w02','acc_w','acc_b','ci_w','p_w',5,'USD',1,'listing',$1,true,'refunded',$1)`,
          [back(30)],
        );
        await ownSale("sale_3", "inv_lst_w03", 20);
        await ownSale("sale_4", "inv_lst_w04", 20, 0);
        await ownSale("sale_5", "inv_lst_w05", 2);

        const contended = async () => note("w-contended", await gradeNatively());
        await leased(control, "another-worker", contended, "job:" + grading);
        await passes("w-first");
        note("w-members", await members());
        note("w-waits", [await gradeNatively(), await graded()].join(" | "));

        // Within the hour nothing is read again, whatever changed; after it an
        // unchanged scope is only checked, and a sale regrades its own scope.
        await ownSale("sale_6", "inv_lst_w06", 25);
        await passes("w-hour");
        await age();
        await passes("w-sale");
        await age();
        await passes("w-unchanged");
        await onBoth("UPDATE pricing_market_listing_inputs SET quantity_cap=0 WHERE listing_id='lst_w13'");
        await age();
        await passes("w-stock");

        // Changed rules regrade at once; dials the policy refuses end the pass.
        await dials({ graceDays: 0, horizonsDays: [7, 28], adoptionHorizonDays: 28 });
        await passes("w-rules");
        note("w-rules-members", await members());
        await dials({ graceDays: 14 });
        await passes("w-refused");
        await dials();
        await passes("w-launch-again");

        // The facts were recorded and the pass ended before the cache moved:
        // the grades come back and no fact is recorded twice.
        for (const table of ["pricing_forecast_grades", "pricing_forecast_grading_inputs"])
          await onBoth("DELETE FROM " + table);
        await passes("w-recorded-already");

        // During a handover one of the two runs each interval, and each goes
        // on from what the other recorded.
        await ownSale("sale_7", "inv_lst_w07", 25);
        await age();
        await comeDue();
        note("w-handed-over", [await graded(native, control), await gradeNatively(), await graded()].join(" | "));
        await gradingParity();
        await ownSale("sale_8", "inv_lst_w08", 25);
        await age();
        await comeDue();
        note("w-handed-back", [await gradeNatively(), await graded(native, control), await graded()].join(" | "));
        await gradingParity();

        // A forecast without a model or without days ends the native pass
        // before it writes anything for the scope. The incumbent skips one
        // without days, and records a fact for one without a model that its
        // cache then refuses.
        for (const [tag, forecasts] of [
          ["w-no-model", { curve: { medianSellDays: 5 } }],
          ["w-no-days", { curve: { model: "builder-v1" } }],
        ] as const) {
          const kept = await grades(native);
          await add("lst_w20", [40], forecasts, undefined, 1, [native]);
          await native.query("UPDATE pricing_forecast_grading_inputs SET rules_version='another'");
          const waiting = await grades(native);
          await comeDue();
          note(tag, await gradeNatively());
          expect(await grades(native)).toEqual(waiting);
          await native.query("DELETE FROM pricing_forecast_ledger_entries WHERE listing_id='lst_w20'");
          await native.query(
            "UPDATE pricing_forecast_grading_inputs i SET rules_version=(SELECT rules_version FROM pricing_forecast_grades g WHERE g.goal_version=i.goal_version LIMIT 1)",
          );
          expect(await grades(native)).toEqual(kept);
        }
        console.info("w: the forecast grading");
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
  "a=applied 7 5",
  "b-incumbent=1",
  "b-native=applied 9 1",
  "f-steps=reset,completed",
  "f-incumbent=completed",
  'f-generation={"state":"active","rebuilding":false,"projection_revision":1}',
  "f-current=current",
  "f-after=applied 9 0",
  "g-steps=reset,completed",
  "g-after=applied 9 0",
  // Four throws and five PostgreSQL rejections, and a moving stream;
  // q1's second evaluation is deferred behind its refusal.
  "d=applied 20 11",
  'd-blocked=[["pricing.repricing-policy-pol_q1",1],["pricing.repricing-policy-pol_q2",0],["pricing.repricing-policy-pol_q3",0],["pricing.repricing-policy-pol_q4",0],["pricing.repricing-policy-pol_q5",0],["pricing.repricing-policy-pol_q6",0],["pricing.repricing-policy-pol_q7",0],["pricing.repricing-policy-pol_q8",0],["pricing.repricing-policy-pol_q9",0]]',
  "d-retry=still blocked",
  "d-retry-none=already resolved",
  "d-retry-incumbent=still-blocked",
  // Each stall is a refused page on the native side.
  "o-native=page refused",
  "o-incumbent=1",
  "o-resume=applied 21 0",
  // The incumbent renders the object into the id and binds its JSON text.
  'o-row=["ev_o:lst_o:incumbent:[object Object]@1","{\\"a\\":1}","7"]',
  "c-native=page refused",
  "c-incumbent=1",
  "c-resume=applied 22 0",
  // The incumbent binds the nested literal, which unnest flattens into its one element.
  'c-row=["ev_c:lst_c:incumbent:g_1@1","g_1","5"]',
  "e-steps=reset,recovery database error",
  "e-incumbent=Projection group 'pricing.pricing-forecast-ledger-projection' cannot complete rebuild with blocked streams.",
  'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
  // Due, ran and graded natively, how many the incumbent graded, and what is stored.
  "w-contended=contended",
  "w-first=ran 2 2 2 | 2 | grades 11 facts 11",
  // Each cohort, its size and how many of it sold.
  'w-members=["incumbent v1 buyer-choice cohort \\"é\\", 1 14d 6/1","incumbent v1 buyer-choice cohort \\"é\\", 1 21d 6/1","incumbent v1 buyer-choice cohort \\"é\\", 1 28d 6/2","incumbent v1 curve builder-v1 14d 16/2","incumbent v1 curve builder-v1 21d 16/1","incumbent v1 curve builder-v1 28d 16/3","incumbent v1 curve builder-v2 14d 1/0","incumbent v1 curve builder-v2 21d 1/0","shadow v2 curve builder-v1 14d 1/0","shadow v2 curve builder-v1 21d 2/1","shadow v2 curve builder-v1 28d 1/1"]',
  "w-waits=not due | not due",
  "w-hour=ran 2 2 0 | 0 | grades 11 facts 11",
  "w-sale=ran 2 2 1 | 1 | grades 11 facts 19",
  "w-unchanged=ran 2 2 0 | 0 | grades 11 facts 19",
  "w-stock=ran 2 2 1 | 1 | grades 11 facts 27",
  "w-rules=ran 2 2 2 | 2 | grades 7 facts 34",
  'w-rules-members=["incumbent v1 buyer-choice cohort \\"é\\", 1 7d 6/0","incumbent v1 buyer-choice cohort \\"é\\", 1 28d 6/2","incumbent v1 curve builder-v1 7d 14/0","incumbent v1 curve builder-v1 28d 17/5","incumbent v1 curve builder-v2 7d 1/0","shadow v2 curve builder-v1 7d 1/0","shadow v2 curve builder-v1 28d 1/1"]',
  "w-refused=grading refused | threw | grades 7 facts 34",
  // These inputs were graded under the launch rules before.
  "w-launch-again=ran 2 2 2 | 2 | grades 11 facts 34",
  "w-recorded-already=ran 2 2 2 | 2 | grades 11 facts 34",
  "w-handed-over=1 | not due | 1",
  "w-handed-back=ran 2 2 1 | not due | 1",
  "w-no-model=grading refused",
  "w-no-days=grading refused",
];
