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
import { MARKET_ESTIMATE_LAUNCH_POLICY_VALUE } from "../domain/estimate-policy";
import { buildPricingMarketEstimateProjectionHandlers } from "./projection";

const name = "market_estimate_runner_parity";
const identity = "pricing-market-price-estimate-projection";
const key = identity + ":pricing:v1";
const leaseName = "projection-group:pricing." + identity;
const eventTypes = ["pricing.market-price.estimated"];
const closer = "pricing.market-estimates-closer";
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
  // closer reads sales, signals and its policy, moves its cursor and appends.
  await native.query(`GRANT SELECT,INSERT,UPDATE ON pricing_market_price_estimates TO market_estimate_target_writer;
        GRANT SELECT ON pricing_market_trades,pricing_tcgplayer_price_signals,platform_policy_documents TO market_estimate_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON pricing_market_estimate_closer_cursors TO market_estimate_target_writer;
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
/** The worker's own scheduled runner of the closer, over this target and control plane. */
function incumbentCloser(target: PgTransactionalPool, control: PgTransactionalPool) {
  const runners = createPricingMaintenanceRunners({
    services: { pricing: pricing(target) },
    config: { marketRollupsCloserIntervalMs: closerIntervalMs },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never).filter((runner) => runner.name === closer);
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

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; closer?: number };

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
        const closedBy = async (db = inc, c = otherControl) => {
          const started = () => all(c, "SELECT last_started_at::text FROM platform_scheduled_runners");
          const before = JSON.stringify(await started());
          const run = () => incumbentCloser(db, c).runOnce({} as never);
          try {
            const { processed } = await leased(c, "closer-incumbent", run, "job:" + closer);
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
        const closerParity = async () => {
          for (const db of [native, inc]) await project(db);
          expect(await closed(native)).toEqual(await closed(inc));
          const schedules = (db: PgQueryable) =>
            all(
              db,
              `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval
                FROM platform_scheduled_runners ORDER BY 1`,
            );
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
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
