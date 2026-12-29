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
import { PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE } from "../../price-signals/domain/provider-observation-policy";
import { MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE } from "../../market-trades/domain/stat-hygiene-policy";
import { DEMAND_CURVE_LAUNCH_POLICY_VALUE } from "../domain/demand-curve-policy";
import { MARKET_ESTIMATE_LAUNCH_POLICY_VALUE } from "../domain/estimate-policy";
import { buildPricingMarketEstimateProjectionHandlers } from "./projection";

const name = "market_estimate_runner_parity";
const identity = "pricing-market-price-estimate-projection";
const key = identity + ":pricing:v1";
const leaseName = "projection-group:pricing." + identity;
const eventTypes = ["pricing.market-price.estimated"];
const closer = "pricing.market-estimates-closer";
const curveCloser = "pricing.demand-curve-closer";
const closerIntervalMs = 300_000;
const dayMs = 86_400_000;
const roles = [
  "market_estimate_source_reader",
  "market_estimate_target_writer",
  "market_estimate_lease_writer",
] as const;
const schemas = [
  "market_estimate_events",
  "market_estimate_native",
  "market_estimate_control",
  "market_estimate_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PRICING_MARKET_ESTIMATE_RUNNER_URL,
    marker = process.env.PRICING_MARKET_ESTIMATE_RUNNER_MARKER,
    binary = process.env.PRICING_MARKET_ESTIMATE_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_MARKET_ESTIMATE_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/market_estimate_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/market_estimate_runner_parity$/u.test(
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
    throw new Error("invalid market price estimate runner fixture");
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
          [name, "market-estimate-runner-parity:" + marker, roles, major],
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
    "GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO market_estimate_source_reader",
  );
  // A pass upserts estimates; the group's reset truncates nothing.
  // The reset clears the subscription's ledger, checkpoint and marker. The
  // closers read their evidence and policies, move their cursors and append.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON pricing_market_price_estimates TO market_estimate_target_writer;
        GRANT SELECT ON pricing_market_trades,pricing_tcgplayer_price_signals,platform_policy_documents TO market_estimate_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON pricing_market_estimate_closer_cursors TO market_estimate_target_writer;
        GRANT SELECT ON pricing_external_market_captures,pricing_external_sale_observations,pricing_external_weekly_sale_buckets,pricing_external_listing_snapshots,pricing_external_listing_ask_depth TO market_estimate_target_writer;
        GRANT SELECT ON pricing_market_listing_inputs,pricing_inventory_item_inputs,pricing_inventory_hold_inputs TO market_estimate_target_writer;
        GRANT SELECT,INSERT,UPDATE ON pricing_demand_curve_versions,pricing_demand_curve_closer_cursors TO market_estimate_target_writer;
        GRANT INSERT ON pricing_demand_curve_points TO market_estimate_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_store_streams TO market_estimate_target_writer;
        GRANT SELECT,INSERT ON event_store_events TO market_estimate_target_writer;
        GRANT USAGE,SELECT ON SEQUENCE event_store_events_global_position_seq TO market_estimate_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_cascade_progress TO market_estimate_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_poison_events,event_projection_blocked_streams TO market_estimate_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO market_estimate_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO market_estimate_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO market_estimate_lease_writer`);
  return { source, native, control, inc, otherControl, passwords };
}

const pricing = (target: PgTransactionalPool) =>
  pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
/** The worker's own scheduled runner of a closer, over this target and control plane. */
function incumbentCloser(target: PgTransactionalPool, control: PgTransactionalPool, name: string) {
  const runners = pricingModule.workerJobFactories
    .createPricingMaintenanceRunners({
      services: { pricing: pricing(target) },
      config: { marketRollupsCloserIntervalMs: closerIntervalMs },
      controlPlane: createPostgresPlatformControlPlane(control),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as never)
    .filter((runner) => runner.name === name);
  expect(runners.map(({ kind, leaseName }) => ({ kind, leaseName }))).toEqual([{ kind: "job", leaseName: undefined }]);
  return runners[0]!;
}
// The worker builds Pricing's own market price estimate subscription from its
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
  // Pricing declares no group for this projection, so the runtime builds a
  // local one from its handler set: no owned tables and no reset strategy.
  expect("buildProjectionGroups" in pricingModule).toBe(false);
  expect((pricingModule.projectionGroups ?? []).filter((g) => g.projectionName === identity)).toEqual([]);
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: "pricing",
        pool: target,
        services,
        projectionHandlerSets: [set],
        module: { ...pricingModule, eventSubscriptions: [], buildProjectionGroups: () => [] },
      },
    ],
    [runner],
  );
  expect(group).toMatchObject({ projectionRevision: 1, ownedTables: [], hasCustomReset: false });
  expect(group!.resetStrategy).toBeUndefined();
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
  if (!result.acquired) throw new Error("incumbent could not acquire the market price estimate lease");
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
// Every column, timestamps as the server renders them.
async function rows(db: PgQueryable) {
  return (
    await db.query(
      `SELECT catalog_catalog_item_id,product_id,estimate_version,window_started_at::text AS window_started_at,
        window_ended_at::text AS window_ended_at,amount,currency_code,band_low_amount,band_high_amount,confidence,
        platform_verified_trade_count,platform_trade_count,external_comp_count,previous_amount,
        estimated_at::text AS estimated_at,fresh_until::text AS fresh_until,disclosure,updated_at::text AS updated_at
        FROM pricing_market_price_estimates ORDER BY catalog_catalog_item_id,product_id`,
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
// What the closer records and keeps. Times are the pass's own, so each is
// compared with its neighbours.
async function closed(db: PgQueryable) {
  const recent = (column: string, as: string) => `${column} BETWEEN now()-interval '30 minutes' AND now() AS ${as}`;
  const time = (member: string) => `(payload#>>'{${member}}')::timestamptz`;
  return {
    estimates: await all(
      db,
      `SELECT catalog_catalog_item_id,product_id,estimate_version,amount,currency_code,band_low_amount,band_high_amount,confidence,
        platform_verified_trade_count,platform_trade_count,external_comp_count,previous_amount,disclosure,
        (window_ended_at-window_started_at)::text AS lookback,window_ended_at=estimated_at AS ended_now,${recent("estimated_at", "estimated")},
        CASE WHEN fresh_until>now() THEN (fresh_until-estimated_at)::text ELSE 'expired' END AS fresh,
        updated_at=estimated_at AS untouched,updated_at=fresh_until AS moved_to_expiry,${recent("updated_at", "updated")}
        FROM pricing_market_price_estimates ORDER BY 1,2`,
    ),
    facts: await all(
      db,
      `SELECT to_jsonb(e)-'event_id'-'occurred_at'-'recorded_at'-'payload' AS event,payload-'window'-'estimatedAt'-'freshUntil' AS payload,
        event_id LIKE 'evt\\_%' AS own_id,${recent("occurred_at", "occurred")},${recent("recorded_at", "recorded")},
        ${recent(time("estimatedAt"), "estimated")},${time("estimatedAt")}<=occurred_at AS estimated_before,
        (${time("freshUntil")}-${time("estimatedAt")})::text AS fresh,(${time("window,endedAt")}-${time("window,startedAt")})::text AS lookback,
        ARRAY(SELECT char_length(payload#>>path::text[]) FROM unnest(ARRAY['{estimatedAt}','{freshUntil}','{window,startedAt}','{window,endedAt}']) AS path) AS spelled
        FROM event_store_events e ORDER BY global_position`,
    ),
    streams: await all(db, "SELECT stream_id,current_version FROM event_store_streams ORDER BY 1"),
    cursors: await all(
      db,
      `SELECT closer_name,after_catalog_item_id,after_product_id,${recent("updated_at", "updated")} FROM pricing_market_estimate_closer_cursors`,
    ),
  };
}

/** What the demand curve closer records and keeps, beside the figures that decay with the time of a pass. */
async function curved(db: PgQueryable) {
  const recent = (column: string, as: string) => `${column} BETWEEN now()-interval '30 minutes' AND now() AS ${as}`;
  const ofCurves = "stream_id LIKE 'pricing.demand-curve-%'";
  const decaying = (rows: Record<string, unknown>[]) => rows.map((row) => row.decaying as (number | null)[]);
  const points = await all(
    db,
    `SELECT catalog_item_id,product_id,version,percentile,price_amount,competing_seller_count,store_win_share,qualifying_sale_count,
      history_capped,hopeless,supply_status,ARRAY[buyer_arrival_interval_days,median_sell_days]::float8[] AS decaying
      FROM pricing_demand_curve_points ORDER BY 1,2,3,4`,
  );
  const facts = await all(
    db,
    `SELECT to_jsonb(e)-'event_id'-'occurred_at'-'recorded_at'-'payload' AS event,
      payload-'builtAt'-'fastestMedianSellDays'-'marketMedianSellDays' AS payload,
      ARRAY[payload->>'fastestMedianSellDays',payload->>'marketMedianSellDays']::float8[] AS decaying,
      event_id LIKE 'evt\\_%' AS own_id,${recent("occurred_at", "occurred")},${recent("recorded_at", "recorded")},
      ${recent("(payload->>'builtAt')::timestamptz", "built")},(payload->>'builtAt')::timestamptz<=occurred_at AS built_before,
      char_length(payload->>'builtAt') AS spelled
      FROM event_store_events e WHERE ${ofCurves} ORDER BY global_position`,
  );
  const without = (rows: Record<string, unknown>[]) => rows.map(({ decaying: _, ...row }) => row);
  return {
    decaying: [...decaying(points), ...decaying(facts)].flat(),
    exact: {
      versions: await all(
        db,
        `SELECT catalog_item_id,product_id,version,provider_condition,provider_variant,provider_language,fingerprint,model_version,
          policy_revision_id,ladder_method,anchor_condition,exposure_start_reason,sales_coverage,supply_status,
          own_seller_exclusion_applied,currency_code,${recent("built_at", "built")},superseded_at IS NOT NULL AS superseded,
          superseded_at>built_at AS superseded_after,fresh_until>=built_at+interval '1 hour' AS fresh,
          fresh_until-built_at IN (interval '24 hours',interval '48 hours') AS never_refreshed
          FROM pricing_demand_curve_versions ORDER BY 1,2,3`,
      ),
      points: without(points),
      facts: without(facts),
      streams: await all(db, `SELECT stream_id,current_version FROM event_store_streams WHERE ${ofCurves} ORDER BY 1`),
      cursors: await all(
        db,
        `SELECT closer_name,after_priority,after_catalog_item_id,after_product_id,generation,${recent("updated_at", "updated")}
          FROM pricing_demand_curve_closer_cursors`,
      ),
    },
  };
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; closer?: number; curves?: number };

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "market-estimate-runner-"));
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
        if (!(await done)) throw new Error("market price estimate runner exited without receipt");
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
  "replays stored market price estimate facts natively and publishes estimates with the incumbent's rows, ledger, quarantine, facts, replay and handback",
  async () => {
    if (!config) throw new Error("missing market price estimate fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const fixture = await setup(pools.admin, config.marker, config.major);
      const { source, native, control, inc, otherControl } = fixture;
      const store = createPostgresEventStore({ pool: source });
      const context = {
        tenantId: "tnt_market_estimate_fixture",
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
      const stream = (product: string) => "pricing.market-price-estimate-" + product;
      const estimate = (
        product: string,
        version: unknown,
        over: Record<string, unknown> = {},
        streamId = stream(product),
      ) =>
        appendTo(streamId, "pricing.market-price.estimated", {
          catalogItemId: "cat_" + product,
          productId: product,
          estimateVersion: version,
          window: { startedAt: "2026-11-01T00:00:00Z", endedAt: "2026-12-01T00:00:00Z" },
          amount: "12.50",
          currencyCode: "usd",
          band: { lowAmount: "10.00", highAmount: "15.00" },
          confidence: "medium",
          inputs: { platformVerifiedTradeCount: 2, platformTradeCount: 5, externalCompCount: 0 },
          previousAmount: null,
          estimatedAt: "2026-12-01T00:00:00Z",
          freshUntil: "2026-12-08T00:00:00Z",
          disclosure: "public",
          ...over,
        } as JsonObject);
      const ts = (db = inc, c = otherControl, owner = "market-estimate-incumbent") =>
        leased(c, owner, (ctx) => incumbent(db, source).runner.runOnce({ ...ctx, settleIdleCheckpoints: true }));
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "market-estimate-setup", (ctx) => rebuildProjectionGroup(incumbent(db, source).group, ctx));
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
      const version = (product: string) =>
        rows(native).then((all) => all.find((r) => r.product_id === product)?.estimate_version);

      await withProbe(config, fixture.passwords, async (probe) => {
        note("empty", await probe());
        // A product's first estimate, then its second with a previous amount
        // and a band of numbers, then a stale replay of version 1 that the
        // estimate guard skips. Another product: a radix version, no band,
        // a band without its high member on a third, numeric and boolean
        // members, offsets and fractions in times. A fact outside the prefix
        // and another type pass by.
        await estimate("prd_1", "1");
        await estimate("prd_1", "2", {
          previousAmount: "12.50",
          amount: 13.25,
          band: { lowAmount: 11, highAmount: 15.5 },
        });
        await estimate("prd_1", "1", { amount: "99.00" });
        await estimate("prd_2", " 0x10 ", {
          band: undefined,
          window: { startedAt: "2026-11-01T00:00:00.123+02:00", endedAt: "2026-12-01T00:00:00.5-05:30" },
          inputs: { platformVerifiedTradeCount: "3", platformTradeCount: 7, externalCompCount: 12 },
        });
        await estimate("prd_3", 4, { band: { lowAmount: "1.00" }, disclosure: "account", confidence: "low" });
        await estimate("prd_z", "1", {}, "pricings.market-price-estimate-prd_z");
        await appendTo(stream("prd_1"), "pricing.market-price.viewed", { productId: "prd_1" });
        note("a", await probe());
        await ts();
        await parity();
        expect(
          (await rows(native)).map((r) => [
            r.product_id,
            r.estimate_version,
            r.amount,
            r.band_low_amount,
            r.band_high_amount,
            r.previous_amount,
          ]),
        ).toEqual([
          ["prd_1", "2", "13.25", "11.00", "15.50", "12.50"],
          ["prd_2", "16", "12.50", null, null, null],
          ["prd_3", "4", "12.50", "1.00", null, null],
        ]);
        console.info("a: estimates, the estimate guard, numbers, radix versions, bands and filters");

        // Hand the leased checkpoint to the incumbent on the native target and back.
        await estimate("prd_2", "17");
        const before = await token(control);
        note("b-incumbent", String((await ts(native, control, "market-estimate-incumbent")).processed));
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(before!));
        expect(await checkpoint(native)).toMatchObject({ owner: "market-estimate-incumbent" });
        await estimate("prd_2", "18");
        const handedBack = await token(control);
        note("b-native", await probe());
        expect(BigInt((await token(control))!)).toBeGreaterThan(BigInt(handedBack!));
        expect(await checkpoint(native)).toMatchObject({ owner: "market-estimate-native" });
        await ts();
        await parity();
        expect(await version("prd_2")).toBe("18");
        console.info("b: handback to the incumbent and back on one fenced target with increasing tokens");

        // A lost recovery marker makes the native step replay over the kept
        // rows (the group's reset clears no table) and settle revision 1, as
        // the incumbent's own sync does on its target. A stray row on each
        // side survives, and the estimate guard keeps every replayed row.
        for (const db of [native, inc]) {
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
          await db.query(
            `INSERT INTO pricing_market_price_estimates (catalog_catalog_item_id,product_id,estimate_version,window_started_at,window_ended_at,amount,currency_code,confidence,estimated_at,fresh_until,disclosure,updated_at)
              VALUES ('cat_stray','prd_stray',1,'2026-11-01T00:00:00Z','2026-12-01T00:00:00Z',1,'usd','low','2026-12-01T00:00:00Z','2026-12-08T00:00:00Z','internal','2026-12-01T00:00:00Z')`,
          );
        }
        const kept = await rows(native);
        note("f-steps", await recoverUntilSettled(probe));
        let settled = "completed";
        await leased(otherControl, "market-estimate-incumbent", (ctx) =>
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

        // The handler's throws: a null window (whose stream defers a later
        // estimate) and missing inputs. PostgreSQL's rejections: a window that
        // is a string (NULL times), versions it cannot read as bigint, an
        // amount past numeric(12,2), an unknown confidence, a fractional
        // count and a NULL currency. Each quarantines its stream while
        // prd_1 keeps moving.
        await estimate("q1", "1", { window: null });
        await estimate("q1", "2");
        await estimate("q2", "1", { inputs: undefined });
        await estimate("q3", "1", { window: "w" });
        await estimate("q4", "abc");
        await estimate("q5", "1e21");
        await estimate("q6", "1", { amount: 1e10 });
        await estimate("q7", "1", { confidence: "certain" });
        await estimate("q8", "1", {
          inputs: { platformVerifiedTradeCount: 0, platformTradeCount: 1.5, externalCompCount: 0 },
        });
        await estimate("q9", "1", { currencyCode: null });
        await estimate("prd_1", "3");
        note("d", await probe());
        await ts();
        await parity();
        expect(await version("prd_1")).toBe("3");
        note(
          "d-blocked",
          JSON.stringify((await quarantineDetail(native)).blocked.map((b) => [b.stream_id, b.deferred_event_count])),
        );
        // An operator's retry on each side re-applies the same fact, which
        // still fails; retry counts match too.
        note("d-retry", await probe({ retry: stream("q4") }));
        note("d-retry-none", await probe({ retry: stream("none_blocked") }));
        const retried = await leased(otherControl, "market-estimate-incumbent", (ctx) =>
          incumbent(inc, source).runner.retryBlockedStream(stream("q4"), ctx),
        );
        note("d-retry-incumbent", String(retried.state));
        await parity();
        console.info("d: the handler's throws and PostgreSQL rejections quarantine the same streams; retries match");

        // An array or object bound directly: the native runner stalls the
        // group without writing. The incumbent sends an array as a PostgreSQL
        // array literal and an object as its JSON text; the native runner
        // resumes past each after the handback and both sides match.
        for (const [label, product, over] of [
          ["c", "prd_c", { productId: ["prd_c"] }],
          ["o", "prd_o", { window: { startedAt: { at: "2026-11-01T00:00:00Z" }, endedAt: "2026-12-01T00:00:00Z" } }],
        ] as const) {
          const ledgerBefore = await ledger(native);
          const blockedBefore = (await quarantineDetail(native)).blocked;
          const at = await estimate(product, "1", over);
          note(label + "-native", await probe());
          expect((await checkpoint(native)).pos).toBe(String(at - 1));
          const stalled = await ledger(native);
          expect(stalled.slice(0, ledgerBefore.length)).toEqual(ledgerBefore);
          expect(stalled.slice(ledgerBefore.length)).toMatchObject([
            { global_position: String(at), status: "transient" },
          ]);
          expect((await quarantineDetail(native)).blocked).toEqual(blockedBefore);
          note(label + "-incumbent", String((await ts(native, control, "market-estimate-incumbent")).processed));
          note(label + "-resume", await probe());
          await ts();
          await parity();
          const written = (await rows(native)).find((r) => r.catalog_catalog_item_id === "cat_" + product);
          note(label + "-row", written ? String(written.product_id) : "none");
        }
        console.info("c, o: array and object binds stall the native group; the incumbent applies them on handback");

        // A lost recovery marker with blocked streams and the stalled facts in
        // the history: both replay and complete no rebuild.
        for (const db of [native, inc])
          await db.query("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [key]);
        note("e-steps", await recoverUntilSettled(probe));
        let incumbentRebuild = "completed";
        await leased(otherControl, "market-estimate-incumbent", (ctx) =>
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

        // The scheduled closer, over sales and signals of its own on each side.
        const onBoth = async (sql: string, values: readonly unknown[] = []) => {
          for (const db of [native, inc]) await db.query(sql, values);
        };
        const start = Date.now();
        const ago = (days: number) => new Date(start - days * dayMs).toISOString();
        let order = 0;
        type Sale = readonly [
          buyer: string,
          price: number | string,
          daysAgo: number,
          over?: { seller?: string; verified?: boolean; excluded?: boolean; at?: string },
        ];
        const traded = async (product: string, sales: readonly Sale[], catalogItem = "cat_m") => {
          for (const [buyer, price, daysAgo, over = {}] of sales)
            await onBoth(
              `INSERT INTO pricing_market_trades
                (order_id,line_id,seller_account_id,buyer_account_id,catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,sold_at,verified,excluded,exclusion_reason,updated_at)
                VALUES ($1,'line_1',$2,$3,$4,$5,$6,'USD',1,'listing',$7,$8,$9,CASE WHEN $9 THEN 'refunded' END,now())`,
              [
                `ord_m${++order}`,
                over.seller ?? "acc_seller",
                buyer,
                catalogItem,
                product,
                price,
                over.at ?? ago(daysAgo),
                over.verified ?? false,
                over.excluded ?? false,
              ],
            );
        };
        const signalled = (
          product: string,
          reference: string,
          price: number | null,
          daysAgo: number,
          status = "current",
          staleInDays = 5,
        ) =>
          onBoth(
            `INSERT INTO pricing_tcgplayer_price_signals
              (signal_id,external_key,catalog_item_id,catalog_product_key,status,market_price_amount,observed_at,stale_after,source_payload,updated_at)
              VALUES ($1,$2,'cat_m',$3,$4,$5,$6,$7,'{}',now())`,
            [`sig_m${++order}`, reference, product, status, price, ago(daysAgo), ago(-staleInDays)],
          );
        /** What Pricing's own projection makes of the facts a side has recorded. */
        const project = async (db: PgTransactionalPool) => {
          const [type] = eventTypes as [string];
          const project = buildPricingMarketEstimateProjectionHandlers(db)[type]!;
          for (const { payload } of await all(db, "SELECT payload FROM event_store_events ORDER BY global_position"))
            await project({ data: payload } as never);
        };
        const closedBy = async (db = inc, c = otherControl, name = closer) => {
          const started = () =>
            all(c, `SELECT last_started_at::text FROM platform_scheduled_runners WHERE runner_name='${name}'`);
          const before = JSON.stringify(await started());
          const run = () => incumbentCloser(db, c, name).runOnce({} as never);
          try {
            const { processed } = await leased(c, "closer-incumbent", run, "job:" + name);
            return JSON.stringify(await started()) === before ? "not due" : String(processed);
          } catch {
            return "threw";
          }
        };
        const closeNatively = () => probe({ closer: closerIntervalMs });
        const comeDue = async () => {
          for (const c of [control, otherControl])
            await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        };
        const schedules = (db: PgQueryable) =>
          all(
            db,
            `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval
              FROM platform_scheduled_runners WHERE last_started_at>now()-interval '30 minutes' ORDER BY 1`,
          );
        const closerParity = async () => {
          for (const db of [native, inc]) await project(db);
          expect(await closed(native)).toEqual(await closed(inc));
          expect(await schedules(control)).toEqual(await schedules(otherControl));
        };
        const stored = async () => {
          const { estimates, facts, cursors } = await closed(native);
          const fresh = estimates.filter((row) => row.fresh !== "expired").length;
          const cursor = cursors.map((row) => ` after ${row.after_product_id}`).join("");
          return `fresh ${fresh} of ${estimates.length} facts ${facts.length}${cursor}`;
        };
        const passes = async (tag: string) => {
          await comeDue();
          note(tag, [await closeNatively(), await closedBy(), await stored()].join(" | "));
          await closerParity();
        };
        const published = async (product: string) =>
          JSON.stringify(
            (
              await all(
                native,
                `SELECT product_id,concat_ws(' ','v'||estimate_version,amount,'in',band_low_amount||'-'||band_high_amount,confidence,
                  platform_verified_trade_count||'/'||platform_trade_count||'/'||external_comp_count,'was',previous_amount) AS estimate
                  FROM pricing_market_price_estimates ORDER BY catalog_catalog_item_id,product_id`,
              )
            )
              .filter((row) => String(row.product_id).startsWith(product))
              .map((row) => `${row.product_id}: ${row.estimate}`),
          );
        const dials = async (value?: unknown) => {
          await onBoth("DELETE FROM platform_policy_documents");
          if (value !== undefined)
            await onBoth(
              `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
                VALUES ('dials','pricing.market-estimate','pricing','fixture','active',$1::text::jsonb,'2026-12-01Z','2026-12-01Z','2026-12-01Z')`,
              [JSON.stringify(value)],
            );
        };

        await onBoth("DELETE FROM pricing_market_price_estimates");
        // Sales of every source: a pair's repeated trades, of which the latest
        // stands, and the verified one of two at one time; one buyer of several
        // sellers past the share cap; an outlier; a sale to come and one whose
        // price is not a number.
        await traded("p_mixed", [
          ["acc_a", 10, 3],
          ["acc_a", 11.25, 1],
          ["acc_a", 99, 5],
          ["acc_b", 12, 2, { verified: true }],
          ["acc_b", 13, 2],
          ["acc_c", 9.5, 0.5, { seller: "acc_s1" }],
          ["acc_c", 9.75, 0.25, { seller: "acc_s2" }],
          ["acc_c", 9.8, 0.1, { seller: "acc_s3", verified: true }],
          ["acc_d", 4000, 4],
          ["acc_e", 11.5, -0.05],
          ["acc_f", "NaN", 1],
          ["acc_g", 500, 1, { excluded: true }],
          ["acc_h", 500, 91],
        ]);
        await signalled("p_mixed", "ref_1", 10.4, 1);
        await signalled("p_mixed", "ref_2", 14.99, 6);
        // Enough buyers for high confidence.
        await traded(
          "p_many",
          Array.from(
            { length: 24 },
            (_, i): Sale => [`acc_m${i}`, 5 + i * 0.37, i / 2 + 0.1, { verified: i % 3 === 0 }],
          ),
        );
        // Signals alone: one superseded by a newer price of its reference.
        await signalled("p_signals", "ref_3", 3.1, 1);
        await signalled("p_signals", "ref_4", 3.4, 2);
        await signalled("p_signals", "ref_5", 8.8, 4);
        await signalled("p_signals", "ref_5", 3.7, 3);
        // Below the gate: a reference that turned stale, one that lost its
        // price, one past its own time, and too few of the rest.
        await signalled("p_stale", "ref_6", 7, 5);
        await signalled("p_stale", "ref_6", 7, 1, "stale");
        await signalled("p_stale", "ref_7", 7, 5);
        await signalled("p_stale", "ref_7", null, 1, "missing-price");
        await signalled("p_stale", "ref_8", 7, 9, "current", -1);
        await signalled("p_stale", "ref_9", 7, 1);
        await traded("p_stale", [["acc_a", 7, 1]]);
        await traded("p_free", [
          ["acc_a", 0, 1],
          ["acc_b", 0, 1],
          ["acc_c", 0, 1],
        ]);
        // Three buyers whose sales weigh next to nothing beside the newest.
        await traded("p_faded", [
          ["acc_a", 20, 0],
          ["acc_b", 21, 85],
          ["acc_c", 22, 88],
        ]);
        await traded("p_old", [["acc_a", 5, 91]]);
        // The stream keeps an id's spaces; the fact, and so the row, does not.
        const spaced: Sale[] = [
          ["acc_a", 30, 1],
          ["acc_b ", 31, 2],
          ["acc_c", 33, 3],
        ];
        await traded(" p spaced ", spaced, "cat_m ");

        const contended = async () => note("m-contended", await closeNatively());
        await leased(control, "another-worker", contended, "job:" + closer);
        await passes("m-first");
        note("m-estimates", await published(""));
        note("m-waits", [await closeNatively(), await closedBy()].join(" | "));

        // The trimmed row has no sales under its own id, so it expires, and is
        // no candidate after that. Nothing else changed.
        await passes("m-unchanged");
        await passes("m-unchanged-again");

        // Shorter freshness republishes everything, with the members a policy
        // stored before they existed left out; dials the policy refuses end
        // the pass, and without any the launch values are back.
        const {
          minimumEffectiveSampleSize: _effective,
          outlierPriceRatio: _outlier,
          maximumParticipantWeightShare: _share,
          ...early
        } = MARKET_ESTIMATE_LAUNCH_POLICY_VALUE;
        await dials({ ...early, freshForHours: 24 });
        await passes("m-dials");
        await dials({ ...early, estimatePercentile: 10 });
        await passes("m-refused");
        await dials({
          ...early,
          decayHalfLifeDays: 2,
          estimatePercentile: 35,
          sourceWeights: { platformVerifiedTrade: 0.9, platformTrade: 0.55, externalComp: 0.2 },
          minimumEffectiveSampleSize: 1,
          outlierPriceRatio: 2.5,
          maximumParticipantWeightShare: 1,
          confidenceSampleSizes: { medium: 3, high: 6 },
        });
        await passes("m-other-dials");
        note("m-other-estimates", await published(""));
        await dials();
        await passes("m-launch-again");

        // An estimate of the day before is published again as it is.
        await passes("m-settled");
        await onBoth(
          `UPDATE event_store_events SET payload=payload||jsonb_build_object(
            'estimatedAt',to_char(((payload->>'estimatedAt')::timestamptz-interval '1 day') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'freshUntil',to_char(((payload->>'freshUntil')::timestamptz-interval '1 day') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            WHERE stream_id='pricing.market-price-estimate-p_many'`,
        );
        await passes("m-next-day");
        await traded("p_signals", [["acc_a", 5.55, 0]]);
        await passes("m-sale");
        note("m-sale-estimate", await published("p_signals"));

        // Without its sales an estimate expires once, then is left alone.
        await onBoth("DELETE FROM pricing_market_trades WHERE product_id='p_many'");
        await passes("m-gone");
        await passes("m-gone-again");

        // From a cursor, only the products after it.
        await onBoth(
          "INSERT INTO pricing_market_estimate_closer_cursors VALUES ('market-price-estimate-closer','cat_m','p_mixed',now())",
        );
        await traded("p_mixed", [["acc_i", 12, 0]]);
        await passes("m-resumed");
        await passes("m-restarted");

        // More products than one pass considers.
        await onBoth(
          `INSERT INTO pricing_market_trades
            (order_id,line_id,seller_account_id,buyer_account_id,catalog_catalog_item_id,product_id,unit_price_amount,quantity,sale_channel,sold_at,updated_at)
            SELECT 'ord_n'||n,'line_1','acc_seller','acc_a','cat_n','p_n'||lpad(n::text,4,'0'),5,1,'listing',$1,now() FROM generate_series(1,520) AS n`,
          [ago(1)],
        );
        await passes("m-page");
        await passes("m-next-page");
        await onBoth("DELETE FROM pricing_market_trades WHERE catalog_catalog_item_id='cat_n'");

        // During a handover one of the two runs each interval, and each goes
        // on from what the other recorded.
        await traded("p_mixed", [["acc_j", 12.5, 0]]);
        await comeDue();
        note("m-handed-over", [await closedBy(native, control), await closeNatively(), await closedBy()].join(" | "));
        await closerParity();
        await traded("p_mixed", [["acc_k", 13.5, 0]]);
        await comeDue();
        note("m-handed-back", [await closeNatively(), await closedBy(native, control), await closedBy()].join(" | "));
        await closerParity();

        // A sale without its buyer, or of no date, ends the pass at its
        // product; what came before it is published.
        for (const [tag, sale] of [
          ["m-no-buyer", [" ", 5, 1]],
          ["m-no-date", ["acc_a", 5, 0, { at: "infinity" }]],
        ] as const satisfies readonly (readonly [string, Sale])[]) {
          await traded("p_mixed", [["acc_l" + tag, 14.5, 0]]);
          await traded("p_z", [sale]);
          await passes(tag);
          await onBoth("DELETE FROM pricing_market_trades WHERE product_id='p_z'");
        }

        // A pass that uses up its time leaves the cursor on the last product it
        // finished, and the next one takes the rest. The incumbent has no such
        // limit.
        await dials({ ...early, freshForHours: 24 });
        await native.query(`CREATE FUNCTION slow_fact() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(11); RETURN NEW; END';
          CREATE TRIGGER slow_fact BEFORE INSERT ON event_store_events FOR EACH ROW EXECUTE FUNCTION slow_fact()`);
        await comeDue();
        note("m-cut-short", [await closeNatively(), await stored()].join(" | "));
        await native.query("DROP TRIGGER slow_fact ON event_store_events; DROP FUNCTION slow_fact()");
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("m-the-rest", [await closeNatively(), await closedBy()].join(" | "));
        await closerParity();

        // Nothing left to consider.
        await onBoth("DELETE FROM pricing_market_trades");
        await onBoth("DELETE FROM pricing_tcgplayer_price_signals");
        await passes("m-last");
        await passes("m-empty");
        console.info("m: the market estimates closer");

        // The demand curve closer, over a provider's captures and the
        // platform's own trades. A catalog item's evidence comes from its
        // latest capture, so each case has an item of its own.
        const insert = (table: string, row: Record<string, unknown>) => {
          const columns = Object.keys(row);
          return onBoth(
            `INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(",")})`,
            Object.values(row),
          );
        };
        const day = (daysAgo: number) => ago(daysAgo).slice(0, 10);
        const captured = (id: string, item: string, daysAgo: number, over: Record<string, unknown> = {}) =>
          insert("pricing_external_market_captures", {
            capture_id: id,
            provider_key: "tcgplayer",
            catalog_item_id: item,
            external_key: `product:${item}`,
            signal_pass_started_at: ago(daysAgo + 0.01),
            signal_policy_revision_id: "signals-1",
            products_per_pass: 1,
            capture_started_at: ago(daysAgo),
            capture_completed_at: ago(daysAgo - 0.001),
            captures_per_pass: 3,
            currency: "usd",
            authenticated_request: false,
            recorded_signal_count: 1,
            unresolved_signal_count: 0,
            outcome_kind: "recorded",
            rejected_row_count: 0,
            sales_status: "observed",
            sales_coverage: "complete",
            listings_status: "observed",
            listings_coverage: "complete",
            ...over,
          });
        type Tuple = readonly [condition: string, variant?: string, language?: string];
        const nearMint: Tuple = ["Near Mint"];
        const bound = (
          item: string,
          capture: string,
          product: string | null,
          [condition, variant = "Normal", language = "English"]: Tuple = nearMint,
          over: Record<string, unknown> = {},
        ) =>
          insert("pricing_external_weekly_sale_buckets", {
            provider_key: "tcgplayer",
            external_key: `sku:${item}:${condition}:${variant}:${language}`,
            catalog_item_id: item,
            catalog_product_key: product,
            week_start: day(7),
            provider_condition: condition,
            provider_variant: variant,
            provider_language: language,
            transaction_count: 2,
            quantity_sold: 3,
            low_sale_amount: "9.50",
            high_delivered_amount: "12.25",
            last_capture_id: capture,
            last_observed_at: ago(2),
            updated_at: ago(2),
            ...over,
          });
        const observed = (
          capture: string,
          fingerprint: string,
          price: number,
          daysAgo: number,
          [condition, variant = "Normal", language = "English"]: Tuple = nearMint,
          over: Record<string, unknown> = {},
        ) =>
          insert("pricing_external_sale_observations", {
            capture_id: capture,
            sale_fingerprint: fingerprint,
            observed_occurrence_count: 1,
            provider_condition: condition,
            provider_variant: variant,
            provider_language: language,
            listing_type: "ListingWithoutPhotos",
            sold_at: ago(daysAgo),
            quantity: 1,
            unit_price: price,
            order_shipping: 0,
            ...over,
          });
        const listed = async (
          item: string,
          capture: string,
          daysAgo: number,
          asks: readonly (readonly [seller: number, condition: string, amount: number, coverage?: string])[],
          variant = "Normal",
        ) => {
          await insert("pricing_external_listing_snapshots", {
            provider_key: "tcgplayer",
            catalog_item_id: item,
            provider_variant: variant,
            provider_language: "English",
            provider_condition: "Near Mint",
            observed_on: day(daysAgo),
            distinct_seller_count: asks.length,
            cheapest_delivered_amount: "9.99",
            last_capture_id: capture,
            last_observed_at: ago(daysAgo),
            updated_at: ago(daysAgo),
          });
          for (const [seller, condition, amount, coverage = "complete"] of asks)
            await insert("pricing_external_listing_ask_depth", {
              capture_id: capture,
              anonymous_capture_seller_ordinal: seller,
              provider_condition: condition,
              delivered_amount: amount,
              coverage,
            });
        };
        const curveNatively = () => probe({ curves: closerIntervalMs });
        const curvedBy = (db = inc, c = otherControl) => closedBy(db, c, curveCloser);
        const curveParity = async () => {
          const [ours, theirs] = [await curved(native), await curved(inc)];
          expect(ours.exact).toEqual(theirs.exact);
          // The two passes run seconds apart, and these figures decay by the time.
          expect(ours.decaying).toHaveLength(theirs.decaying.length);
          for (const [i, figure] of ours.decaying.entries()) {
            const other = theirs.decaying[i];
            if (figure === null || other === null) expect(figure).toBe(other);
            else expect(Math.abs(figure - other!) / other!).toBeLessThan(1e-3);
          }
          expect(await schedules(control)).toEqual(await schedules(otherControl));
        };
        const curves = async () => {
          const { versions, facts, cursors } = (await curved(native)).exact;
          const served = versions.filter((row) => !row.superseded).length;
          const cursor = cursors.map((row) => ` after ${row.after_priority}${row.after_product_id}`).join("");
          return `served ${served} of ${versions.length} facts ${facts.length}${cursor}`;
        };
        const draws = async (tag: string) => {
          await comeDue();
          note(tag, [await curveNatively(), await curvedBy(), await curves()].join(" | "));
          await curveParity();
        };
        const drawn = async (product = "") =>
          JSON.stringify(
            (
              await all(
                native,
                `SELECT concat_ws(' ',v.product_id||':','v'||v.version,split_part(v.ladder_method,'-',1),v.anchor_condition,v.exposure_start_reason,
                  v.sales_coverage,v.supply_status||CASE WHEN v.own_seller_exclusion_applied THEN ' without own' ELSE '' END,
                  string_agg(p.price_amount||'/'||p.qualifying_sale_count||'/'||coalesce(p.competing_seller_count::text,'-'),' ' ORDER BY p.percentile)) AS curve
                  FROM pricing_demand_curve_versions v JOIN pricing_demand_curve_points p USING(catalog_item_id,product_id,version)
                  WHERE v.superseded_at IS NULL AND p.percentile IN (5,50,95) AND v.product_id LIKE '${product}%'
                  GROUP BY v.catalog_item_id,v.product_id,v.version ORDER BY v.catalog_item_id,v.product_id`,
              )
            ).map((row) => row.curve),
          );
        const ruled = async (documents: Record<string, unknown> = {}, id = "rules") => {
          await onBoth("DELETE FROM platform_policy_documents");
          for (const [policy, value] of Object.entries(documents))
            await onBoth(
              `INSERT INTO platform_policy_documents (document_id,policy_key,context_name,schema_summary,status,value,effective_from,created_at,updated_at)
                VALUES ($1,$2,'pricing','fixture','active',$3::text::jsonb,'2026-12-01T01:02:03.456Z','2026-12-01Z','2026-12-01Z')`,
              [`${id}-${policy}`, `pricing.${policy}`, JSON.stringify(value)],
            );
        };

        await ruled();
        // Its own ladder from the sales of three conditions, of which two
        // captures saw one sale, asks of sellers it competes with, and trades.
        await captured("cap_a1", "v_a", 3, { sales_coverage: "request-cap-truncated", listings_coverage: "unknown" });
        await captured("cap_a2", "v_a", 0.5, {
          observation_policy_revision_id: "observe-1",
          history_status: "observed",
          history_coverage: "observed",
          own_seller_exclusion_applied: true,
        });
        await bound("v_a", "cap_a2", "vp_ladder");
        await bound("v_a", "cap_a2", "vp_ladder_lp", ["Lightly Played"]);
        await bound("v_a", "cap_a2", null, ["Damaged"]);
        for (let i = 0; i < 12; i++)
          await observed("cap_a2", `sale_a${i}`, 20 / (1 + (i % 3)) + (i % 4) / 10, 0.6 + i * 2.7, [
            ["Near Mint", "Lightly Played", "Moderately Played"][i % 3]!,
          ]);
        await observed("cap_a1", "sale_a0", 20, 0.6, nearMint, { observed_occurrence_count: 3 });
        await observed("cap_a2", "sale_foil", 90, 1, ["Near Mint", "Foil"]);
        await observed("cap_a2", "sale_unknown", 90, 1, ["Unopened"]);
        await listed("v_a", "cap_a1", 3, [[1, "Near Mint", 1]]);
        await listed("v_a", "cap_a2", 0.5, [
          [1, "Near Mint", 19.5],
          [1, "Near Mint", 19.9],
          [2, "Lightly Played", 9.75],
          [3, "Damaged", 30],
          [4, "Unopened", 1],
        ]);
        await traded(
          "vp_ladder",
          [
            ["acc_a", 21, 4],
            ["acc_a", 22.5, 2],
            ["acc_b", 19, 6, { verified: true }],
            ["acc_c", 500, 1, { excluded: true }],
          ],
          "v_a",
        );
        // Prices of other conditions, where its own sales tell nothing, and
        // shipping added only from the threshold for free shipping.
        await captured("cap_b", "v_b", 1, { listings_coverage: "ceiling-truncated" });
        await bound("v_b", "cap_b", "vp_sibling", ["Moderately Played"]);
        await bound("v_b", "cap_b", "vp_sibling_nm", nearMint, { provider_market_amount: "40.00" });
        await bound("v_b", "cap_b", null, ["Lightly Played"], { provider_market_amount: "25.00", week_start: day(14) });
        await listed("v_b", "cap_b", 1, [[1, "Near Mint", 11]]);
        await observed("cap_b", "sale_b1", 5, 1, ["Moderately Played"], { quantity: 4, order_shipping: 1.99 });
        await observed("cap_b", "sale_b2", 4.99, 2, ["Moderately Played"], { quantity: 2, order_shipping: 1.99 });
        await observed("cap_b", "sale_b3", 6.25, 3, ["Moderately Played"], { listing_type: "ListingWithPhotos" });
        await observed("cap_b", "sale_b4", 6.5, 4, ["Moderately Played"], { listing_type: "All" });
        await observed("cap_b", "sale_b5", 900, 4, ["Moderately Played"], { listing_type: "Auction" });
        await observed("cap_b", "sale_b6", 0, 4, ["Moderately Played"]);
        // Trades alone, under each state of the provider's listings: turned
        // off, not reached, of another variant, partly read, and read empty.
        const three = [
          ["acc_a", 10, 1],
          ["acc_b", 12, 2, { verified: true }],
          ["acc_c", 11, 3],
        ] as const satisfies readonly Sale[];
        for (const [i, [supply, over, asks, variant]] of (
          [
            ["disabled", { listings_status: "disabled", listings_coverage: null }],
            ["unread", { listings_status: "unavailable", listings_coverage: null }],
            ["unasked", { listings_status: null, listings_coverage: null, sales_status: null, sales_coverage: null }],
            ["foil", {}, [[1, "Near Mint", 5]], "Foil"],
            ["partial", {}, [[1, "Near Mint", 5, "page-budget-truncated"]]],
            ["empty", {}],
          ] as const satisfies readonly (readonly [
            string,
            Record<string, unknown>,
            (readonly (readonly [number, string, number, string?])[])?,
            string?,
          ])[]
        ).entries()) {
          await captured(`cap_c${i}`, `v_c${i}`, 1, over);
          await bound(`v_c${i}`, `cap_c${i}`, `vp_${supply}`);
          if (asks) await listed(`v_c${i}`, `cap_c${i}`, 1, asks, variant);
          await traded(`vp_${supply}`, three, `v_c${i}`);
        }
        // More sales than a curve takes: the newest.
        await captured("cap_d", "v_d", 1);
        await bound("v_d", "cap_d", "vp_capped");
        for (let i = 0; i < 9; i++)
          await observed("cap_d", `sale_d${(i * 4) % 9}`, 8 + i / 4, 1 + i, nearMint, {
            observed_occurrence_count: 14,
          });
        // No curve: two currencies, asks of another than the sales', an unknown
        // condition, too few sales, and two products under one tuple.
        await captured("cap_e1", "v_e1", 1, { currency: "eur" });
        await bound("v_e1", "cap_e1", "vp_currencies");
        await observed("cap_e1", "sale_e", 10, 1);
        await traded("vp_currencies", three, "v_e1");
        await captured("cap_e2", "v_e2", 1, { currency: "eur" });
        await bound("v_e2", "cap_e2", "vp_foreign_asks");
        await listed("v_e2", "cap_e2", 1, [[1, "Near Mint", 5]]);
        await traded("vp_foreign_asks", three, "v_e2");
        await captured("cap_e3", "v_e3", 1);
        await bound("v_e3", "cap_e3", "vp_unknown", ["Unopened"]);
        await traded("vp_unknown", three, "v_e3");
        await captured("cap_e4", "v_e4", 1);
        await bound("v_e4", "cap_e4", "vp_thin");
        await traded("vp_thin", three.slice(1), "v_e4");
        await captured("cap_e5", "v_e5", 1);
        await bound("v_e5", "cap_e5", "vp_twice");
        await bound("v_e5", "cap_e5", "vp_twice_other", nearMint, { external_key: "sku:v_e5:other" });
        await traded("vp_twice", three, "v_e5");
        // Offered, stocked or held products come first.
        await insert("pricing_market_listing_inputs", {
          listing_id: "lst_v",
          seller_account_id: "acc_s",
          catalog_catalog_item_id: "v_d",
          product_id: "vp_capped",
          price_amount: 5,
          quantity_cap: 1,
          status: "active",
          updated_at: ago(1),
          last_stream_version: 1,
        });
        for (const [item, product, quantity] of [
          ["v_c5", "vp_empty", 2],
          ["v_c4", "vp_partial", 0],
        ] as const)
          await insert("pricing_inventory_item_inputs", {
            item_id: `inv_${product}`,
            seller_account_id: "acc_s",
            catalog_catalog_item_id: item,
            product_id: product,
            total_quantity: quantity,
            updated_at: ago(1),
            last_stream_version: 1,
          });
        await insert("pricing_inventory_hold_inputs", {
          hold_id: "hld_v",
          item_id: "inv_vp_partial",
          seller_account_id: "acc_s",
          quantity: 1,
          status: "active",
          updated_at: ago(1),
          last_stream_version: 1,
        });

        await leased(
          control,
          "another-worker",
          async () => note("v-contended", await curveNatively()),
          "job:" + curveCloser,
        );
        await draws("v-first");
        note("v-curves", await drawn());
        note("v-waits", [await curveNatively(), await curvedBy()].join(" | "));
        // The same evidence only keeps the curves fresh for longer.
        await draws("v-unchanged");

        // A new sale changes a curve, and one left without its sales ends. The
        // next evidence starts another version after it.
        await observed("cap_a2", "sale_new", 25, 0.55);
        await onBoth("DELETE FROM pricing_market_trades WHERE product_id='vp_empty'");
        await draws("v-changed");
        await traded("vp_empty", three, "v_c5");
        await draws("v-returned");
        note("v-returned-curves", await drawn("vp_e"));

        // The provider renames the tuple of a served curve. The new one builds
        // on, whether it comes before the old one or after it, and the old one
        // ends nothing but its own curve.
        const renamed = (from: string, to: string) =>
          onBoth(
            "UPDATE pricing_external_weekly_sale_buckets SET provider_variant=$2 WHERE catalog_product_key='vp_disabled' AND provider_variant=$1",
            [from, to],
          );
        await renamed("Normal", "Foil");
        await draws("v-renamed-before");
        await draws("v-renamed-settled");
        await renamed("Foil", "Reverse");
        await draws("v-renamed-after");
        await draws("v-renamed-settled-again");
        note("v-renamed-curve", await drawn("vp_disabled"));

        // Another revision builds every curve again, by all of its dials, and
        // so does the same one under another id. A refused one ends the pass.
        const { freshForHours: _fresh, ...older } = DEMAND_CURVE_LAUNCH_POLICY_VALUE;
        const rules = {
          "demand-curve": {
            ...older,
            conditionOrder: ["Near Mint", "Lightly Played", "Moderately Played", "Damaged"],
            decayHalfLifeDays: 3.5,
            historyDays: 60,
            salesLimit: 20,
            hopelessHorizonDays: 2,
            minimumObservationsPerCondition: 3,
            percentiles: [5, 40, 50, 95],
            siblingRatioReachLimit: 4,
            zipfExponentBounds: { minimum: 0.25, maximum: 0.75 },
          },
          "market-estimate": {
            ...MARKET_ESTIMATE_LAUNCH_POLICY_VALUE,
            sourceWeights: { platformVerifiedTrade: 0.9, platformTrade: 0.55, externalComp: 0.2 },
            minimumEffectiveSampleSize: 1,
            maximumParticipantWeightShare: 0.6,
          },
          "market-stat-hygiene": {
            ...MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE,
            minimumTradeSample: 2,
            outlierTrimPercentile: 20,
          },
          "provider-observation": { ...PROVIDER_OBSERVATION_LAUNCH_POLICY_VALUE, freeShippingThreshold: "4.99" },
        };
        await ruled(rules);
        await draws("v-ruled");
        note("v-ruled-curves", await drawn());
        await ruled(rules, "again");
        await draws("v-ruled-again");
        await ruled({ "demand-curve": { ...older, percentiles: [50, 5] } });
        await draws("v-refused");
        await ruled({ "demand-curve": { ...DEMAND_CURVE_LAUNCH_POLICY_VALUE, freshForHours: 24 } });
        await draws("v-short-lived");

        // More products than one pass considers. The next starts after them.
        await onBoth(
          `INSERT INTO pricing_external_weekly_sale_buckets
            (provider_key,external_key,catalog_item_id,catalog_product_key,week_start,provider_condition,provider_variant,provider_language,
             transaction_count,quantity_sold,last_capture_id,last_observed_at,updated_at)
            SELECT 'tcgplayer','sku:w'||n,'w_'||n,'wp_'||lpad(n::text,4,'0'),$1::date,'Near Mint','Normal','English',1,1,'cap_a2',$2,$2
            FROM generate_series(1,500) AS n`,
          [day(1), ago(1)],
        );
        // The last product of the page has another tuple, which is not left out.
        await bound("w_85", "cap_a2", "wp_0085", ["Near Mint", "Reverse"]);
        await draws("v-page");
        await draws("v-next-page");
        await onBoth("DELETE FROM pricing_external_weekly_sale_buckets WHERE catalog_item_id LIKE 'w\\_%'");

        // During a handover each goes on from the other's curves and cursor.
        await traded("vp_foil", [["acc_d", 12.5, 0]], "v_c3");
        await comeDue();
        note("v-handed-over", [await curvedBy(native, control), await curveNatively(), await curvedBy()].join(" | "));
        await curveParity();
        await traded("vp_foil", [["acc_e", 13.5, 0]], "v_c3");
        await comeDue();
        note("v-handed-back", [await curveNatively(), await curvedBy(native, control), await curvedBy()].join(" | "));
        await curveParity();

        // A version that its stream does not know ends the pass at its product.
        await captured("cap_f", "v_f", 1);
        await bound("v_f", "cap_f", "vp_orphan");
        await traded("vp_orphan", three, "v_f");
        await onBoth(
          `INSERT INTO pricing_demand_curve_versions
            (catalog_item_id,product_id,version,provider_condition,provider_variant,provider_language,fingerprint,model_version,policy_revision_id,
             ladder_method,exposure_start_reason,sales_coverage,supply_status,built_at,superseded_at,fresh_until)
            VALUES ('v_f','vp_orphan',1,'Near Mint','Normal','English','orphan','m','r','l','e','s','observed',$1,now(),$1)`,
          [ago(0.001)],
        );
        await traded("vp_foil", [["acc_f", 14.5, 0]], "v_c3");
        await draws("v-orphan");
        await onBoth("DELETE FROM pricing_demand_curve_versions WHERE product_id='vp_orphan'");

        // A pass that uses up its time leaves the cursor on the last product it
        // finished, here before the one with a tuple left. The incumbent has no
        // such limit.
        await bound("v_d", "cap_d", "vp_capped", ["Near Mint", "Reverse"]);
        await ruled();
        await native.query(`CREATE FUNCTION slow_fact() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(11); RETURN NEW; END';
          CREATE TRIGGER slow_fact BEFORE INSERT ON event_store_events FOR EACH ROW EXECUTE FUNCTION slow_fact()`);
        await comeDue();
        note("v-cut-short", [await curveNatively(), await curves()].join(" | "));
        await native.query("DROP TRIGGER slow_fact ON event_store_events; DROP FUNCTION slow_fact()");
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        note("v-the-rest", [await curveNatively(), await curvedBy()].join(" | "));
        // The product before which it stopped came twice, which only keeps its
        // curve fresh. Another pass does that for every curve on both sides.
        await onBoth("DELETE FROM pricing_demand_curve_closer_cursors");
        await draws("v-settled");

        // Without its evidence every curve ends, and then nothing is left.
        await onBoth("DELETE FROM pricing_external_weekly_sale_buckets");
        await draws("v-last");
        await draws("v-empty");

        // An answer that contradicts itself. Its listings give way to the newest good ones that are still fresh, with
        // their currency and own-seller mark, and its sales do not count. Each part is judged apart.
        const contradicted = async (
          name: string,
          newest: Record<string, unknown>,
          older: Record<string, unknown> = {},
          olderDaysAgo = 0.501,
        ) => {
          const [item, now, before] = [`u_${name}`, `cap_u_${name}`, `cap_u_${name}_older`];
          await captured(before, item, olderDaysAgo, older);
          await captured(now, item, 0.5, { own_seller_exclusion_applied: true, ...newest });
          await bound(item, now, `up_${name}`);
          return { item, now, before };
        };
        const asked = (capture: string, amount: number) =>
          insert("pricing_external_listing_ask_depth", {
            capture_id: capture,
            anonymous_capture_seller_ordinal: 1,
            provider_condition: "Near Mint",
            delivered_amount: amount,
            coverage: "complete",
          });
        for (const [name, newest, older, olderDaysAgo] of [
          ["same_day", { listings_coverage: "inconsistent", currency: "eur" }, {}, undefined],
          ["unread", { listings_status: "unavailable", listings_coverage: "unknown" }, {}, undefined],
          ["fresh", { listings_coverage: "unknown" }, {}, 1.9],
          ["stale", { listings_coverage: "unknown" }, {}, 2.1],
          ["no_better", { listings_coverage: "unknown" }, { listings_coverage: "inconsistent" }, undefined],
          ["unlisted", { listings_coverage: "unknown" }, { listings_status: "unavailable" }, undefined],
          ["off", { listings_status: "disabled", listings_coverage: null }, {}, undefined],
        ] as const satisfies readonly (readonly [
          string,
          Record<string, unknown>,
          Record<string, unknown>,
          number | undefined,
        ])[]) {
          const { item, now, before } = await contradicted(name, newest, older, olderDaysAgo);
          await listed(item, before, olderDaysAgo ?? 0.501, [[1, "Near Mint", 9]]);
          await asked(now, 3);
          await traded(`up_${name}`, three, item);
        }
        for (const [name, coverage] of [
          ["sales_inconsistent", "inconsistent"],
          ["sales_unknown", "unknown"],
          ["sales_unsaid", null],
        ] as const) {
          const { item, now, before } = await contradicted(name, { sales_coverage: coverage });
          for (const [i, price] of [10, 11, 12].entries()) await observed(before, `sale_${name}${i}`, price, 1 + i);
          for (const [i, price] of [30, 31, 32].entries()) await observed(now, `sale_${name}_not${i}`, price, 1 + i);
        }
        await draws("u-contradicted");
        note("u-curves", await drawn("up_"));
        await draws("u-unchanged");
        console.info("v: the demand curve closer");
      });
      console.info("receipts", JSON.stringify(receipts));
      // Each receipt is checkpoint and processed count; a refused page is a stall.
      expect(receipts).toEqual([
        "empty=applied 0 0",
        // The prefix and type filters pass over two facts.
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
        // Nine throws and rejections, the deferred estimate and prd_1.
        "d=applied 20 11",
        'd-blocked=[["pricing.market-price-estimate-q1",1],["pricing.market-price-estimate-q2",0],["pricing.market-price-estimate-q3",0],["pricing.market-price-estimate-q4",0],["pricing.market-price-estimate-q5",0],["pricing.market-price-estimate-q6",0],["pricing.market-price-estimate-q7",0],["pricing.market-price-estimate-q8",0],["pricing.market-price-estimate-q9",0]]',
        "d-retry=still blocked",
        "d-retry-none=already resolved",
        "d-retry-incumbent=still-blocked",
        "c-native=page refused",
        "c-incumbent=1",
        "c-resume=applied 21 0",
        // The incumbent stores the array literal node-postgres sends as the id.
        'c-row={"prd_c"}',
        "o-native=page refused",
        "o-incumbent=1",
        "o-resume=applied 22 0",
        // PostgreSQL reads a time out of the object's JSON text.
        "o-row=prd_o",
        // The native replay stops at the array fact; the incumbent at the blocked streams.
        "e-steps=reset,recovery database error",
        "e-incumbent=Projection group 'pricing.pricing-market-price-estimate-projection' cannot complete rebuild with blocked streams.",
        'e-generation={"state":"rebuilding","rebuilding":true,"projection_revision":1}',
        // Due, ran and published natively, how many the incumbent published, and what is stored.
        "m-contended=contended",
        "m-first=ran 7 7 5 | 5 | fresh 0 of 0 facts 5",
        // Version, amount and band, confidence, then verified, other and external comparables.
        'm-estimates=["p_faded: v1 20.50 in 20.00-21.33 low 0/3/0 was","p_many: v1 7.80 in 5.75-10.62 high 8/16/0 was","p_mixed: v1 11.14 in 9.76-11.86 low 2/5/2 was","p_signals: v1 3.22 in 3.10-3.50 low 0/0/3 was","p spaced: v1 30.55 in 30.00-31.86 low 0/3/0 was"]',
        "m-waits=not due | not due",
        "m-unchanged=ran 8 8 0 | 0 | fresh 4 of 5 facts 5",
        "m-unchanged-again=ran 7 7 0 | 0 | fresh 4 of 5 facts 5",
        "m-dials=ran 7 7 5 | 5 | fresh 4 of 5 facts 10",
        "m-refused=closer refused | threw | fresh 5 of 5 facts 10",
        "m-other-dials=ran 8 8 5 | 5 | fresh 4 of 5 facts 15",
        'm-other-estimates=["p_faded: v3 20.00 in 20.00-20.00 medium 0/3/0 was 20.50","p_many: v3 5.49 in 5.00-7.93 high 8/16/0 was 7.80","p_mixed: v3 9.77 in 9.62-11.46 high 2/5/2 was 11.14","p_signals: v3 3.10 in 3.10-3.44 medium 0/0/3 was 3.22","p spaced: v3 30.00 in 30.00-31.23 medium 0/3/0 was 30.55"]',
        "m-launch-again=ran 8 8 5 | 5 | fresh 4 of 5 facts 20",
        "m-settled=ran 8 8 0 | 0 | fresh 4 of 5 facts 20",
        "m-next-day=ran 7 7 1 | 1 | fresh 4 of 5 facts 21",
        "m-sale=ran 7 7 1 | 1 | fresh 4 of 5 facts 22",
        'm-sale-estimate=["p_signals: v5 3.42 in 3.10-4.32 low 0/1/3 was 3.22"]',
        "m-gone=ran 7 7 0 | 0 | fresh 3 of 5 facts 22",
        "m-gone-again=ran 6 6 0 | 0 | fresh 3 of 5 facts 22",
        "m-resumed=ran 3 3 0 | 0 | fresh 3 of 5 facts 22",
        "m-restarted=ran 6 6 1 | 1 | fresh 3 of 5 facts 23",
        "m-page=ran 500 500 0 | 0 | fresh 3 of 5 facts 23 after p_n0494",
        "m-next-page=ran 26 26 0 | 0 | fresh 3 of 5 facts 23",
        "m-handed-over=1 | not due | 1",
        "m-handed-back=ran 6 6 1 | not due | 1",
        "m-no-buyer=closer refused | threw | fresh 3 of 5 facts 26",
        "m-no-date=closer refused | threw | fresh 3 of 5 facts 27",
        "m-cut-short=ran 6 4 3 | fresh 3 of 5 facts 30 after p_signals",
        "m-the-rest=ran 2 2 1 | 4",
        "m-last=ran 4 4 0 | 0 | fresh 0 of 5 facts 31",
        "m-empty=ran 0 0 0 | 0 | fresh 0 of 5 facts 31",
        // The curves: ran with its due, finished and changed items, the incumbent's changes, then what is stored.
        "v-contended=contended",
        "v-first=ran 15 15 11 | 11 | served 11 of 11 facts 11",
        'v-curves=["vp_ladder: v1 time history-window truncated observed without own 19.00/16/0 20.00/13/2 21.94/1/2","vp_ladder_lp: v1 time history-window truncated observed without own 9.98/13/2 10.10/12/2 10.25/3/2","vp_sibling: v1 sibling Lightly Played history-window complete truncated 4.99/4/- 5.41/3/- 6.44/1/-","vp_sibling_nm: v1 sibling history-window complete truncated 7.98/4/- 8.66/3/- 10.31/1/-","vp_disabled: v1 neutral history-window complete disabled 10.00/3/- 10.42/2/- 11.84/1/-","vp_unread: v1 neutral history-window complete unavailable 10.00/3/- 10.42/2/- 11.84/1/-","vp_unasked: v1 neutral history-window complete unavailable 10.00/3/- 10.42/2/- 11.84/1/-","vp_foil: v1 neutral history-window complete unavailable 10.00/3/- 10.42/2/- 11.84/1/-","vp_partial: v1 neutral history-window complete truncated 10.00/3/- 10.42/2/- 11.84/1/-","vp_empty: v1 neutral history-window complete observed 10.00/3/0 10.42/2/0 11.84/1/0","vp_capped: v1 neutral sales-cap complete observed 8.00/98/0 8.50/70/0 9.50/14/0"]',
        "v-waits=not due | not due",
        "v-unchanged=ran 15 15 0 | 0 | served 11 of 11 facts 11",
        // Two curves built again and one ended.
        "v-changed=ran 15 15 3 | 3 | served 10 of 13 facts 13",
        "v-returned=ran 15 15 1 | 1 | served 11 of 14 facts 14",
        'v-returned-curves=["vp_empty: v2 neutral history-window complete observed 10.00/3/0 10.42/2/0 11.84/1/0"]',
        "v-renamed-before=ran 16 16 1 | 1 | served 11 of 15 facts 15",
        "v-renamed-settled=ran 15 15 0 | 0 | served 11 of 15 facts 15",
        // The old tuple ends its curve before the new one builds.
        "v-renamed-after=ran 16 16 2 | 2 | served 11 of 16 facts 16",
        "v-renamed-settled-again=ran 15 15 0 | 0 | served 11 of 16 facts 16",
        'v-renamed-curve=["vp_disabled: v3 neutral history-window complete disabled 10.00/3/- 10.42/2/- 11.84/1/-"]',
        // The lower minimum lets one more product have a curve.
        "v-ruled=ran 15 15 12 | 12 | served 12 of 28 facts 28",
        'v-ruled-curves=["vp_ladder: v3 time history-window truncated observed without own 16.86/8/1 19.37/4/1 20.00/4/2","vp_ladder_lp: v3 time history-window truncated observed without own 10.01/7/1 11.89/4/2 11.89/4/2","vp_sibling: v2 sibling Lightly Played history-window complete truncated 5.50/4/- 5.81/3/- 6.43/1/-","vp_sibling_nm: v2 sibling history-window complete truncated 8.80/4/- 9.29/3/- 10.29/1/-","vp_disabled: v4 neutral history-window complete disabled 10.00/3/- 10.75/2/- 11.89/1/-","vp_unread: v2 neutral history-window complete unavailable 10.00/3/- 10.75/2/- 11.89/1/-","vp_unasked: v2 neutral history-window complete unavailable 10.00/3/- 10.75/2/- 11.89/1/-","vp_foil: v2 neutral history-window complete unavailable 10.00/3/- 10.75/2/- 11.89/1/-","vp_partial: v2 neutral history-window complete truncated 10.00/3/- 10.75/2/- 11.89/1/-","vp_empty: v3 neutral history-window complete observed 10.00/3/0 10.75/2/0 11.89/1/0","vp_capped: v2 neutral sales-cap complete observed 8.00/20/0 8.00/20/0 8.25/6/0","vp_thin: v1 neutral history-window complete observed 11.00/2/0 11.17/1/0 11.92/1/0"]',
        "v-ruled-again=ran 15 15 12 | 12 | served 12 of 40 facts 40",
        "v-refused=closer refused | threw | served 12 of 40 facts 40",
        "v-short-lived=ran 15 15 12 | 12 | served 11 of 51 facts 51",
        "v-page=ran 501 501 0 | 0 | served 11 of 51 facts 51 after 1wp_0085",
        "v-next-page=ran 15 15 0 | 0 | served 11 of 51 facts 51 after 0",
        "v-handed-over=1 | not due | 1",
        "v-handed-back=ran 15 15 1 | not due | 1",
        // The products before the refused one keep their curves.
        "v-orphan=closer refused | threw | served 11 of 55 facts 54 after 0",
        // The offered and stocked products, which come first.
        "v-cut-short=ran 17 3 3 | served 11 of 57 facts 57 after 0vp_empty",
        "v-the-rest=ran 15 15 9 | 12",
        "v-settled=ran 17 17 0 | 0 | served 12 of 66 facts 66",
        "v-last=ran 12 12 12 | 12 | served 0 of 66 facts 66",
        "v-empty=ran 0 0 0 | 0 | served 0 of 66 facts 66",
        "u-contradicted=ran 10 10 10 | 10 | served 10 of 76 facts 76",
        'u-curves=["up_fresh: v1 neutral history-window complete observed 10.00/3/1 10.42/2/1 11.84/1/1","up_no_better: v1 neutral history-window complete unavailable without own 10.00/3/- 10.42/2/- 11.84/1/-","up_off: v1 neutral history-window complete disabled without own 10.00/3/- 10.42/2/- 11.84/1/-","up_sales_inconsistent: v1 neutral history-window complete observed without own 10.00/3/0 10.40/2/0 11.83/1/0","up_sales_unknown: v1 neutral history-window complete observed without own 10.00/3/0 10.40/2/0 11.83/1/0","up_sales_unsaid: v1 neutral history-window complete observed without own 10.00/3/0 10.40/2/0 11.83/1/0","up_same_day: v1 neutral history-window complete observed 10.00/3/1 10.42/2/1 11.84/1/1","up_stale: v1 neutral history-window complete unavailable without own 10.00/3/- 10.42/2/- 11.84/1/-","up_unlisted: v1 neutral history-window complete unavailable without own 10.00/3/- 10.42/2/- 11.84/1/-","up_unread: v1 neutral history-window complete observed 10.00/3/1 10.42/2/1 11.84/1/1"]',
        "u-unchanged=ran 10 10 0 | 0 | served 10 of 76 facts 76",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
