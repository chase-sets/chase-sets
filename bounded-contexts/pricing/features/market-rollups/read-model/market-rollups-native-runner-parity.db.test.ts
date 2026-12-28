import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, it } from "vitest";
import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import {
  createPostgresPlatformControlPlane,
  platformControlPlaneSchemaSql,
} from "@chase-sets/platform-runtime/control-plane";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { module as pricingModule } from "../../../index";

const name = "pricing_market_rollups_runner_parity";
const job = "pricing.market-rollups-closer";
const intervalMs = 300_000;
const roles = ["market_rollups_target_writer", "market_rollups_lease_writer"] as const;
const schemas = [
  "market_rollups_native",
  "market_rollups_control",
  "market_rollups_incumbent",
  "incumbent_control",
] as const;

function configuration() {
  const url = process.env.PRICING_MARKET_ROLLUPS_RUNNER_URL,
    marker = process.env.PRICING_MARKET_ROLLUPS_RUNNER_MARKER,
    binary = process.env.PRICING_MARKET_ROLLUPS_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_MARKET_ROLLUPS_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_market_rollups_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_market_rollups_runner_parity$/u.test(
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
    throw new Error("invalid pricing market rollups runner fixture");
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
          [name, "pricing-market-rollups-runner-parity:" + marker, roles, major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
      // No statement may read a day in the session's zone.
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET TimeZone TO 'Pacific/Kiritimati'`);
      await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
    }
  });
  const [native, control, inc, otherControl] = schemas.map((schema) => schemaPool(raw, schema)) as [
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
    PgTransactionalPool,
  ];
  // Pricing's whole deployed schema, its migrations included.
  for (const target of [native, inc]) await bootstrapContextDatabase(pricingModule, target);
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  // The closer reads the tape, the listing and offer inputs, the linkage
  // clusters and its policy, and writes its four tables, the queue it drains
  // and the realtime outbox.
  await native.query(`GRANT SELECT ON pricing_market_trades,pricing_market_listing_inputs,pricing_buyer_offer_inputs,pricing_market_trade_linkage_clusters,platform_policy_documents,platform_policy_document_history TO market_rollups_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON pricing_daily_product_rollups,pricing_product_market_aggregates TO market_rollups_target_writer;
        GRANT SELECT,INSERT,UPDATE ON pricing_market_state_snapshots,pricing_platform_daily_rollups,realtime_projection_outbox TO market_rollups_target_writer;
        GRANT SELECT,DELETE ON pricing_market_trade_rollup_rederive_queue TO market_rollups_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON realtime_projection_outbox_topics,realtime_projection_topic_heads TO market_rollups_target_writer;
        GRANT USAGE ON SEQUENCE realtime_projection_outbox_outbox_id_seq TO market_rollups_target_writer`);
  await control.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO market_rollups_lease_writer;
        GRANT SELECT,INSERT,UPDATE ON platform_scheduled_runners TO market_rollups_lease_writer`);
  return { native, control, inc, otherControl, passwords };
}

/** The worker's own scheduled runner of the job, over this target and control plane. */
function incumbent(target: PgTransactionalPool, control: PgTransactionalPool) {
  const pricing = pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
  const runners = pricingModule.workerJobFactories.createPricingMarketRollupsCloserRunners({
    // New services each time, so no pass reads a policy an earlier one cached.
    services: { pricing },
    config: { marketRollupsCloserIntervalMs: intervalMs },
    controlPlane: createPostgresPlatformControlPlane(control),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as never);
  expect(runners.map(({ name, kind, leaseName }) => ({ name, kind, leaseName }))).toEqual([
    { name: job, kind: "job", leaseName: undefined },
  ]);
  return runners[0]!;
}

/** Work under the job's lease, as the worker takes it for a runner without a lease name of its own. */
async function leased<T>(control: PgQueryable, owner: string, work: () => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName: "job:" + job, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the closer's lease");
  return result.result;
}

const all = async (db: PgQueryable, sql: string, values: readonly unknown[] = []) =>
  (await db.query<Record<string, unknown>>(sql, values)).rows;
// Every column of the closer's rows but the time they were written, which must
// be the pass's own for the rows a pass writes and an older one for the rest.
const touched = "updated_at>now()-interval '10 minutes' AS touched";
const written = {
  daily: `SELECT catalog_catalog_item_id AS item,product_id,day::text AS day,currency_code,first_price_amount::text AS first,
        last_price_amount::text AS last,min_price_amount::text AS min,max_price_amount::text AS max,median_price_amount::text AS median,
        stat_hygiene_policy_revision_id AS revision,unit_volume,trade_count,verified_trade_count,${touched}
        FROM pricing_daily_product_rollups ORDER BY 1,2,3,4`,
  platform: `SELECT day::text AS day,gmv_amount::text AS gmv,trade_count,unit_volume,order_count,verified_trade_count,${touched}
        FROM pricing_platform_daily_rollups ORDER BY 1`,
  state: `SELECT catalog_catalog_item_id AS item,product_id,day::text AS day,active_listing_count,min_ask_amount::text AS min_ask,
        open_offer_count,max_bid_amount::text AS max_bid,spread_amount::text AS spread,${touched}
        FROM pricing_market_state_snapshots ORDER BY 1,2,3`,
  aggregates: `SELECT catalog_catalog_item_id AS item,product_id,currency_code,last_sold_at::text AS last_sold_at,last_sold_price_amount::text AS last_sold,
        median_price_30d::text AS median_30,volume_30d,trade_count_30d,median_price_90d::text AS median_90,volume_90d,trade_count_90d,
        sell_through_rate::text AS rate,${touched} FROM pricing_product_market_aggregates ORDER BY 1,2,3`,
  queue: `SELECT catalog_catalog_item_id AS item,product_id,day::text AS day,generation::int AS generation
        FROM pricing_market_trade_rollup_rederive_queue ORDER BY queued_at,1,2,3`,
} as const;
const rows = async (db: PgQueryable) => {
  const read: Record<string, Record<string, unknown>[]> = {};
  for (const [table, sql] of Object.entries(written)) read[table] = await all(db, sql);
  return read as Record<keyof typeof written, Record<string, unknown>[]>;
};
// A patch is placed at the millisecond of its pass, which differs between the two.
const outbox = (db: PgQueryable) =>
  all(
    db,
    `SELECT o.source_global_position=(extract(epoch FROM o.recorded_at)*1000)::bigint AS at_pass,o.projection_name,o.patch_key,o.topics,
        o.payload_json::jsonb::text AS payload,o.payload_kind,o.payload_context,o.payload_projection,o.payload_bytes,
        octet_length(o.payload_json)=o.payload_bytes AS measured,(o.expires_at-o.recorded_at)::text AS kept,
        ARRAY(SELECT t.topic FROM realtime_projection_outbox_topics t WHERE t.outbox_id=o.outbox_id ORDER BY t.topic) AS topic_rows,
        ARRAY(SELECT h.topic FROM realtime_projection_topic_heads h WHERE h.outbox_id=o.outbox_id ORDER BY h.topic) AS headed
        FROM realtime_projection_outbox o ORDER BY o.patch_key,o.source_global_position`,
  );
// The row count of every table: a pass that wrote anywhere else would show.
async function counts(db: PgQueryable) {
  const tables = await all(
    db,
    "SELECT c.relname AS name FROM pg_class c WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r' ORDER BY 1",
  );
  return all(
    db,
    tables
      .map(({ name }) => `SELECT '${String(name)}' AS name,count(*)::int AS count FROM "${String(name)}"`)
      .join(" UNION ALL "),
  );
}
const schedules = (db: PgQueryable) =>
  all(
    db,
    `SELECT runner_name,interval_ms,next_run_at-last_started_at=interval_ms*interval '1 millisecond' AS on_interval,
        last_completed_at>=last_started_at AS completed,updated_at>=last_started_at AS moved
        FROM platform_scheduled_runners ORDER BY 1`,
  );

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (interval?: number) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "pricing-market-rollups-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const [target, control] = roles.map((role, i) => {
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
      const probe = async (interval = intervalMs) => {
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
          if (result.length > 64) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ target, control, marker: config.marker, interval }));
        if (!(await done)) throw new Error("pricing market rollups runner exited without receipt");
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
  "derives daily rollups, platform days, market states and product aggregates natively with the incumbent's claims, windows, trims, revisions, policy, queue, patches, failures and handback",
  async () => {
    if (!config) throw new Error("missing pricing market rollups fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { native, control, inc, otherControl, passwords } = await setup(pools.admin, config.marker, config.major);

      const onBoth = async (sql: string, values: readonly unknown[] = []) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      const insert = (table: string, row: Record<string, unknown>) => {
        const names = Object.keys(row);
        return onBoth(
          `INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map((_, i) => "$" + (i + 1)).join(",")})`,
          Object.values(row),
        );
      };
      const started = Date.now();
      const day = (ago: number) => new Date(started - ago * 86_400_000).toISOString().slice(0, 10);
      const at = (ago: number, time = "12:00:00.000") => `${day(ago)}T${time}Z`;
      const later = "2999-01-01T00:00:00.000Z";

      // "a" is the first product of item cat_a, "a/2" the second.
      const of = (key: string) => {
        const [item, variant = "1"] = key.split("/");
        return { catalog_catalog_item_id: "cat_" + item, product_id: `prod_${item}_${variant}` };
      };
      let made = 0;
      const trade = (key: string, price: string, sold: string | null, given: Record<string, unknown> = {}) =>
        insert("pricing_market_trades", {
          order_id: `ord_${++made}`,
          line_id: `line_${made}`,
          seller_account_id: "acc_seller",
          buyer_account_id: "acc_buyer",
          ...of(key),
          unit_price_amount: price,
          currency_code: "USD",
          quantity: 1,
          sale_channel: "listing",
          sold_at: sold,
          updated_at: at(9),
          ...given,
        });
      const listing = (key: string, price: string, given: Record<string, unknown> = {}) =>
        insert("pricing_market_listing_inputs", {
          listing_id: `lst_${++made}`,
          seller_account_id: "acc_seller",
          ...of(key),
          price_amount: price,
          price_currency_code: "USD",
          quantity_cap: 1,
          status: "active",
          updated_at: at(9),
          ...given,
        });
      const offer = (key: string, price: string, given: Record<string, unknown> = {}) =>
        insert("pricing_buyer_offer_inputs", {
          offer_id: `off_${++made}`,
          buyer_account_id: "acc_buyer",
          ...of(key),
          price_amount: price,
          price_currency_code: "USD",
          quantity_requested: 1,
          status: "submitted",
          updated_at: at(9),
          ...given,
        });
      const cluster = (accounts: readonly string[], flagged = true) =>
        insert("pricing_market_trade_linkage_clusters", {
          cluster_hash: `hash_${++made}`,
          signal_kind: "shared-address",
          account_ids: accounts,
          flagged,
          updated_at: at(9),
        });
      const enqueue = (key: string, ago: number, minute: number) =>
        insert("pricing_market_trade_rollup_rederive_queue", {
          ...of(key),
          day: day(ago),
          queued_at: at(1, `10:${String(minute).padStart(2, "0")}:00.000`),
        });
      const hygiene = (given: Record<string, unknown> = {}) => ({
        minimumTradeSample: 3,
        lookbackDays: { short: 30, long: 90 },
        outlierTrimPercentile: 5,
        rollupCloserTrailingWindowDays: 3,
        ...given,
      });
      const policyDocument = (value: unknown, from: string, given: Record<string, unknown> = {}) =>
        insert("platform_policy_documents", {
          document_id: `doc_${++made}`,
          policy_key: "pricing.market-stat-hygiene",
          context_name: "pricing",
          schema_summary: "fixture",
          status: "active",
          value: JSON.stringify(value),
          effective_from: from,
          created_at: at(200),
          updated_at: at(200),
          ...given,
        });
      const revision = (id: string, value: unknown, from: string, given: Record<string, unknown> = {}) =>
        insert("platform_policy_document_history", {
          event_id: id,
          document_id: "doc_history",
          policy_key: "pricing.market-stat-hygiene",
          event_type: "platform-policy.policy.updated",
          actor_user_id: "usr_operator",
          status: "active",
          value: JSON.stringify(value),
          effective_from: from,
          recorded_at: from,
          ...given,
        });
      const gone = () =>
        onBoth(
          "TRUNCATE pricing_market_trades,pricing_market_listing_inputs,pricing_buyer_offer_inputs,pricing_market_trade_linkage_clusters,pricing_market_trade_rollup_rederive_queue,pricing_daily_product_rollups,pricing_platform_daily_rollups,pricing_market_state_snapshots,pricing_product_market_aggregates,platform_policy_documents,platform_policy_document_history,realtime_projection_outbox,realtime_projection_outbox_topics,realtime_projection_topic_heads",
        );

      const ts = async (db = inc, c = otherControl) => {
        try {
          return `processed ${(await leased(c, "market-rollups-incumbent", () => incumbent(db, c).runOnce({} as never))).processed}`;
        } catch {
          return "failed";
        }
      };
      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        const patches = await outbox(native);
        expect(patches).toEqual(await outbox(inc));
        for (const patch of patches) expect(patch).toMatchObject({ at_pass: true, measured: true, kept: "1 day" });
        expect(await counts(native)).toEqual(await counts(inc));
        expect(await schedules(control)).toEqual(await schedules(otherControl));
      }
      // How many rows a pass wrote, the patches it left and the days still queued.
      const left = async () => {
        const read = await rows(native);
        const wrote = (table: keyof typeof written) => read[table].filter((row) => row.touched).length;
        const patches = (await outbox(native)).length;
        return `${wrote("daily")} days, ${wrote("platform")} platform, ${wrote("state")} states, ${wrote("aggregates")} aggregates, ${patches} patches, ${read.queue.length} queued`;
      };
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => receipts.push(tag + "=" + receipt);
      const comeDue = async () => {
        for (const c of [control, otherControl])
          await c.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
      };
      // Makes every row look written a day ago, and drops the patches so far.
      const age = async () => {
        for (const table of [
          "pricing_daily_product_rollups",
          "pricing_platform_daily_rollups",
          "pricing_market_state_snapshots",
          "pricing_product_market_aggregates",
        ])
          await onBoth(`UPDATE ${table} SET updated_at=updated_at-interval '1 day'`);
        await onBoth(
          "TRUNCATE realtime_projection_outbox,realtime_projection_outbox_topics,realtime_projection_topic_heads",
        );
      };

      await withProbe(config, passwords, async (probe) => {
        // The native pass and the incumbent's over the same facts.
        const both = async (tag: string) => {
          note(tag, [await probe(), await ts(), await left()].join(" | "));
          await parity();
        };
        const pass = async (tag: string) => {
          await age();
          await comeDue();
          await both(tag);
        };
        const daily = async (key: string) => {
          const { catalog_catalog_item_id: item, product_id } = of(key);
          const found = (await rows(native)).daily.filter((row) => row.item === item && row.product_id === product_id);
          return found
            .map((row) => `${String(row.currency_code)} ${String(row.median)} ${String(row.revision)}`)
            .join("; ");
        };
        const aggregate = async (key: string) => {
          const found = (await rows(native)).aggregates.filter((row) => row.product_id === of(key).product_id);
          return found
            .map((row) =>
              [
                row.currency_code,
                row.last_sold,
                row.median_30,
                row.volume_30d,
                row.median_90,
                row.volume_90d,
                row.rate,
              ].join(" "),
            )
            .join("; ");
        };
        const state = async (key: string) => {
          const found = (await rows(native)).state.filter((row) => row.product_id === of(key).product_id);
          return found
            .map((row) =>
              [row.active_listing_count, row.min_ask, row.open_offer_count, row.max_bid, row.spread].join(" "),
            )
            .join("; ");
        };

        // One worker runs the closer at a time, at most once in its interval.
        expect(await all(native, "SELECT document_id FROM platform_policy_documents")).toEqual([]);
        note("a-contended", await leased(control, "another-worker", () => probe()));
        await both("a-first");
        await both("a-again");
        note("a-shorter", await probe(1));
        await parity();
        console.info("a: claims");

        // The trailing window's trades by day, product and currency. A trade
        // without a sale, without a currency or excluded counts for no product;
        // the platform's day counts one without a currency.
        await trade("a", "10.00", at(1, "00:00:00.000"), { verified: true });
        await trade("a", "14.00", at(1, "23:59:59.999"), { quantity: 3 });
        await trade("a", "12.00", at(1, "08:00:00.123456"));
        await trade("a", "9.00", at(2), { currency_code: "EUR" });
        await trade("a", "11.00", at(2));
        await trade("a", "99.00", at(1), { excluded: true, exclusion_reason: "refunded", verified: true });
        await trade("a", "98.00", at(1), { currency_code: null });
        await trade("a", "97.00", null);
        // Two of one instant are told apart by their lines.
        await trade("a/2", "5.00", at(1), { line_id: "line_z", order_id: "ord_tied" });
        await trade("a/2", "6.00", at(1), { line_id: "line_y", order_id: "ord_tied" });
        // Sold before the trailing window, so its days are left alone.
        for (const ago of [20, 40, 41, 100]) await trade("b", "20.00", at(ago), { quantity: ago });
        await trade("b", "20.01", at(20));
        // Nothing sold, though something is asked, bid or both.
        await listing("c", "7.50", { quantity_cap: 4 });
        await listing("c", "7.25");
        await listing("c", "1.00", { status: "paused" });
        await offer("c", "6.10");
        await offer("c", "9.00", { status: "accepted" });
        await offer("d", "3.00");
        await listing("a", "30.00", { quantity_cap: 5 });
        await offer("a", "40.10");
        // Sold, and on sale in a quantity whose sum passes the largest integer.
        await trade("most", "2.00", at(1));
        for (const price of ["2.00", "2.10"]) await listing("most", price, { quantity_cap: 2_147_483_647 });
        // Known to a table that keeps no product on its own.
        await listing("e", "1.00", { status: "sold" });
        await offer("e", "1.00", { status: "withdrawn" });
        await pass("b-first");
        note("b-daily", await daily("a"));
        note("b-aggregates", [await aggregate("a"), await aggregate("a/2"), await aggregate("b")].join(" | "));
        note("b-states", [await state("a"), await state("b"), await state("c"), await state("d")].join(" | "));
        note("b-most", await aggregate("most"));
        await pass("b-again");
        // Sales that no longer count leave no row behind, in whole or in part.
        await onBoth("UPDATE pricing_market_trades SET currency_code='CAD' WHERE currency_code='EUR'");
        await onBoth(
          "UPDATE pricing_market_trades SET excluded=TRUE,exclusion_reason='fraud-flagged' WHERE product_id='prod_a_2'",
        );
        await pass("b-moved");
        note(
          "b-moved-rows",
          [await daily("a"), await daily("a/2"), await aggregate("a"), await aggregate("a/2")].join(" | "),
        );
        await gone();
        console.info("b: the trailing window");

        // Both tails are cut once one trade is worth cutting, and medians are
        // interpolated between cents. A third of the trades share the lowest
        // price, so only the upper tail loses any and the median moves.
        const prices = (key: string, count: number, ago: number) =>
          onBoth(
            `INSERT INTO pricing_market_trades (order_id,line_id,seller_account_id,buyer_account_id,catalog_catalog_item_id,product_id,unit_price_amount,currency_code,quantity,sale_channel,sold_at,updated_at)
              SELECT 'ord_'||$1||n,'line_'||n,'acc_seller','acc_buyer','cat_'||$1,'prod_'||$1||'_1',CASE WHEN n*3<=$3::int THEN 0.07 ELSE (n*n*7+n%3)/100.0+n%2*0.01 END,'USD',1+n%4,'buy-now',$2::timestamptz+n*interval '1 minute',$2::timestamptz
              FROM generate_series(1,$3::int) n`,
            [key, at(ago), count],
          );
        await prices("c19", 19, 1);
        await prices("c20", 20, 1);
        await prices("c21", 21, 1);
        await prices("c100", 100, 1);
        await prices("c101", 101, 1);
        const trims = async () => (await Promise.all(["c19", "c20", "c21", "c100", "c101"].map(daily))).join(" | ");
        await pass("c-launch");
        note("c-launch-days", await trims());
        for (const trim of [0, 1, 10, 25]) {
          await onBoth(
            "TRUNCATE pricing_daily_product_rollups,platform_policy_documents,platform_policy_document_history",
          );
          await policyDocument(hygiene({ outlierTrimPercentile: trim }), at(50));
          await revision(`evt_trim_${trim}`, hygiene({ outlierTrimPercentile: trim }), at(50));
          await pass(`c-trim-${trim}`);
          note(`c-trim-${trim}-days`, [await trims(), await aggregate("c101")].join(" | "));
        }
        await gone();
        console.info("c: trims");

        // A day's first rollup takes the revision in force at its close and
        // known by then, and every later one keeps it.
        await prices("d", 30, 2);
        await revision("evt_known", hygiene({ outlierTrimPercentile: 10 }), at(10));
        await pass("d-in-force");
        note("d-in-force-day", await daily("d"));
        await revision("evt_newer", hygiene({ outlierTrimPercentile: 25 }), at(5));
        await pass("d-kept");
        note("d-kept-day", await daily("d"));
        const rebound = async (tag: string) => {
          await onBoth("TRUNCATE pricing_daily_product_rollups");
          await pass("d-" + tag);
          note(`d-${tag}-day`, await daily("d"));
        };
        await rebound("newer");
        const close = at(1, "00:00:00.000");
        const instead = async (tag: string, given: Record<string, unknown>, from = at(4)) => {
          await revision("evt_" + tag, hygiene({ outlierTrimPercentile: 0 }), from, given);
          await rebound(tag);
          await onBoth("DELETE FROM platform_policy_document_history WHERE event_id=$1", ["evt_" + tag]);
        };
        await instead("effective-at-close", { recorded_at: at(4) }, close);
        await instead("recorded-at-close", { recorded_at: close });
        await instead("ended-at-close", { effective_until: close });
        await instead("ended-before-close", { effective_until: at(2, "23:59:59.999") });
        await instead("retired", { status: "retired" });
        await instead("other-policy", { policy_key: "pricing.other" });
        await instead("endless", { effective_from: "-infinity", effective_until: "infinity" });
        await instead("recorded-last", { recorded_at: at(3), effective_from: at(5) });
        await instead("written-last", { recorded_at: at(5), effective_from: at(5) });
        const bind = (id: string) =>
          onBoth("UPDATE pricing_daily_product_rollups SET stat_hygiene_policy_revision_id=$1", [id]);
        await rebound("evt-newer-again");
        for (const built of ["legacy-untrimmed-v1", "compiled-v1"]) {
          await bind("pricing.market-stat-hygiene/" + built);
          await pass("d-" + built);
          note(`d-${built}-day`, await daily("d"));
        }
        // A day bound to a revision nothing recorded ends the pass, and so does
        // one that does not decode.
        await bind("evt_nowhere");
        await pass("d-missing");
        await revision("evt_unusable", { outlierTrimPercentile: 0 }, at(6), { status: "retired" });
        await bind("evt_unusable");
        await pass("d-unusable");
        await bind("evt_known");
        await pass("d-mended");
        note("d-mended-day", await daily("d"));
        await gone();
        console.info("d: policy revisions");

        // The policy in force says how far back a pass looks, how many trades a
        // median needs and how much of each window counts.
        for (const [ago, price] of [
          [1, "10.00"],
          [4, "11.00"],
          [6, "12.00"],
          [15, "13.00"],
          [45, "14.00"],
          [120, "15.00"],
        ] as const)
          await trade("e", price, at(ago), { quantity: 2 });
        await listing("e", "20.00", { quantity_cap: 3 });
        const policy = async (tag: string, set: () => Promise<unknown>) => {
          await onBoth(
            "TRUNCATE platform_policy_documents,pricing_daily_product_rollups,pricing_platform_daily_rollups",
          );
          await set();
          await pass("e-" + tag);
          note(`e-${tag}-of`, await aggregate("e"));
        };
        const wide = hygiene({
          minimumTradeSample: 1,
          lookbackDays: { short: 5, long: 365 },
          rollupCloserTrailingWindowDays: 7,
        });
        await policy("launch", () => Promise.resolve());
        await policy("in-force", () => policyDocument(wide, at(1)));
        await policy("bounded", () => policyDocument(wide, at(1), { effective_until: later }));
        await policy("retired", () => policyDocument(wide, at(1), { status: "retired" }));
        await policy("other-policy", () => policyDocument(wide, at(1), { policy_key: "pricing.other" }));
        await policy("future", () => policyDocument(wide, later));
        await policy("ended", () => policyDocument(wide, at(2), { effective_until: at(1) }));
        await policy("latest-start", async () => {
          await policyDocument(wide, at(2));
          await policyDocument(hygiene(), at(3));
        });
        await policy("latest-written", async () => {
          await policyDocument(hygiene(), at(2), { updated_at: at(4) });
          await policyDocument(wide, at(2), { updated_at: at(3) });
        });
        await policy("behind-future", async () => {
          await policyDocument(hygiene(), later);
          await policyDocument(wide, at(2));
        });
        // A database infinity is no date to the incumbent, and covers nothing.
        await policy("endless-start", () => policyDocument(wide, "-infinity"));
        await policy("endless-end", () => policyDocument(wide, at(1), { effective_until: "infinity" }));
        await policy("bounds", () =>
          policyDocument(
            hygiene({
              minimumTradeSample: 50,
              lookbackDays: { short: 365, long: 365 },
              outlierTrimPercentile: 0,
              rollupCloserTrailingWindowDays: 30,
            }),
            at(1),
          ),
        );
        // One that says nothing usable ends the pass, whatever is behind it.
        await policy("unusable", async () => {
          await policyDocument({}, at(1));
          await policyDocument(wide, at(2));
        });
        await policy("inverted", () => policyDocument(hygiene({ lookbackDays: { short: 31, long: 30 } }), at(1)));
        // The incumbent reads a dial written as a text. The native closer does not.
        await onBoth("TRUNCATE platform_policy_documents");
        await policyDocument(hygiene({ minimumTradeSample: "1" }), at(1));
        await age();
        await comeDue();
        note("e-as-text", [await probe(), await ts()].join(" | "));
        await policy("mended", () => policyDocument(wide, at(1)));
        await gone();
        console.info("e: policy documents");

        // A queued day is derived again however old it is, a hundred at a time
        // and the longest queued first, and leaves the queue.
        await trade("f", "10.00", at(200));
        await trade("f", "12.00", at(201));
        await trade("f/2", "14.00", at(200), { currency_code: "EUR" });
        await trade("f", "13.00", at(1));
        await enqueue("f", 200, 3);
        await enqueue("f/2", 200, 2);
        await enqueue("f", 201, 1);
        await enqueue("f", 1, 4);
        // Nothing is left of its day, and nothing at all of the last one.
        await enqueue("f", 202, 5);
        await enqueue("f_unknown", 200, 6);
        await pass("f-queued");
        note("f-queued-days", [await daily("f"), await daily("f/2"), await daily("f_unknown")].join(" | "));
        note("f-queued-states", [await state("f"), await state("f_unknown")].join(" | "));
        await pass("f-drained");
        await onBoth(
          `INSERT INTO pricing_market_trade_rollup_rederive_queue (catalog_catalog_item_id,product_id,day,queued_at)
            SELECT 'cat_f','prod_f_1',$1::date-n,$2::timestamptz-n*interval '1 minute' FROM generate_series(1,101) n`,
          [day(300), at(1)],
        );
        await pass("f-hundred");
        await pass("f-last");
        // A day queued again meanwhile stays queued.
        await enqueue("f", 200, 1);
        await enqueue("f/2", 200, 2);
        await onBoth(`CREATE FUNCTION queue_again() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS
          'BEGIN UPDATE pricing_market_trade_rollup_rederive_queue SET generation=generation+1 WHERE product_id=NEW.product_id; RETURN NEW; END'`);
        await onBoth(
          "CREATE TRIGGER queue_again BEFORE INSERT ON pricing_daily_product_rollups FOR EACH ROW WHEN (NEW.product_id='prod_f_2') EXECUTE FUNCTION queue_again()",
        );
        await pass("f-raced");
        expect((await rows(native)).queue).toMatchObject([{ product_id: "prod_f_2", generation: 2 }]);
        await onBoth("DROP TRIGGER queue_again ON pricing_daily_product_rollups");
        await onBoth("DROP FUNCTION queue_again()");
        await pass("f-raced-again");
        await gone();
        console.info("f: the queue");

        // An offer counts unless its buyer and its seller are linked, or its
        // buyer and any seller asking for the product when it names none.
        await cluster(["acc_l1", "acc_l2", "acc_l3"]);
        await cluster(["acc_c1", "acc_c2"], false);
        await offer("g", "50.00", { buyer_account_id: "acc_l1", seller_account_id: "acc_l2" });
        await offer("g", "40.00", { buyer_account_id: "acc_l1", seller_account_id: "acc_other" });
        await offer("g", "45.00", { buyer_account_id: "acc_c1", seller_account_id: "acc_c2" });
        await offer("g/2", "50.00", { buyer_account_id: "acc_l1" });
        await offer("g/2", "30.00", { buyer_account_id: "acc_other" });
        await listing("g/2", "60.00", { seller_account_id: "acc_l3" });
        await offer("g/3", "50.00", { buyer_account_id: "acc_l1" });
        await listing("g/3", "60.00", { seller_account_id: "acc_l3", status: "paused" });
        await listing("g/3", "60.05", { seller_account_id: "acc_other" });
        await offer("g/4", "50.00", { buyer_account_id: "acc_l1", seller_account_id: "acc_l2" });
        await pass("g-linked");
        note("g-states", (await Promise.all(["g", "g/2", "g/3", "g/4"].map(state))).join(" | "));
        await gone();
        console.info("g: linked offers");

        // A pass ends at the first day it cannot derive. The native closer keeps
        // and acknowledges the days before it, which the incumbent leaves queued.
        for (const [key, minute] of [
          ["h", 1],
          ["h/2", 2],
          ["h/3", 3],
        ] as const) {
          await trade(key, "10.00", at(200));
          await enqueue(key, 200, minute);
        }
        await insert("pricing_daily_product_rollups", {
          ...of("h/2"),
          day: day(200),
          currency_code: "USD",
          stat_hygiene_policy_revision_id: "evt_nowhere",
          updated_at: at(9),
        });
        await age();
        await comeDue();
        const queued = async (db: PgQueryable) => (await rows(db)).queue.map((row) => row.product_id).join(",");
        note("h-refused", [await probe(), await queued(native), await ts(), await queued(inc)].join(" | "));
        note("h-waits", [await probe(), await ts()].join(" | "));
        await onBoth(
          "UPDATE pricing_daily_product_rollups SET stat_hygiene_policy_revision_id='pricing.market-stat-hygiene/compiled-v1'",
        );
        await comeDue();
        await both("h-mended");
        await gone();
        console.info("h: a day the closer cannot derive");

        // A pass that uses up its time keeps the days it finished, and the next
        // one serves the rest. The incumbent has no such limit.
        for (const [i, key] of ["i", "i/2", "i/3", "i/4"].entries()) {
          await trade(key, "10.00", at(200 + i));
          await enqueue(key, 200 + i, i);
        }
        await native.query(`CREATE FUNCTION slow_day() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(11); RETURN NEW; END';
          CREATE TRIGGER slow_day BEFORE INSERT ON pricing_daily_product_rollups FOR EACH ROW EXECUTE FUNCTION slow_day()`);
        await age();
        await comeDue();
        note("i-cut-short", [await probe(), await queued(native)].join(" | "));
        await native.query("DROP TRIGGER slow_day ON pricing_daily_product_rollups; DROP FUNCTION slow_day()");
        await control.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        await both("i-the-rest");
        await gone();
        console.info("i: a pass cut short");

        // A pass serves five hundred products. The next starts with those that
        // have no state of the day, then the longest unserved.
        await onBoth(
          `INSERT INTO pricing_market_listing_inputs (listing_id,seller_account_id,catalog_catalog_item_id,product_id,price_amount,quantity_cap,status,updated_at)
            SELECT 'lst_j'||n,'acc_seller','cat_j','prod_j_'||lpad(n::text,3,'0'),n,1,'active',$1 FROM generate_series(1,502) n`,
          [at(9)],
        );
        await pass("j-five-hundred");
        await pass("j-behind");
        const unserved = (await rows(native)).state.filter((row) => !row.touched).map((row) => row.product_id);
        expect(unserved).toEqual(["prod_j_499", "prod_j_500"]);
        await gone();
        console.info("j: more products than a pass serves");

        // Both workers know the job during a handover, and one runs each interval.
        await trade("k", "10.00", at(1));
        await enqueue("k", 1, 1);
        await comeDue();
        note("k-native", await probe());
        note("k-incumbent-waits", await ts(native, control));
        await comeDue();
        note("k-incumbent", await ts(native, control));
        note("k-native-waits", await probe());
        await ts();
        await otherControl.query("UPDATE platform_scheduled_runners SET next_run_at=now()");
        await ts();
        note("k-left", await left());
        await parity();
        console.info("k: handover and handback");
      });
      console.info("receipts", JSON.stringify(receipts, null, 1));
      expect(receipts).toEqual(RECEIPTS);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);

// What the native pass read, ran and changed; what the incumbent counted; and
// what the native pass left behind.
const RECEIPTS: string[] = [
  "a-contended=contended",
  "a-first=ran 0 0 0 | processed 0 | 0 days, 0 platform, 0 states, 0 aggregates, 0 patches, 0 queued",
  "a-again=not due | processed 0 | 0 days, 0 platform, 0 states, 0 aggregates, 0 patches, 0 queued",
  "a-shorter=not due",
  "b-first=ran 12 12 12 | processed 16 | 5 days, 2 platform, 6 states, 5 aggregates, 3 patches, 0 queued",
  "b-daily=EUR 9.00 pricing.market-stat-hygiene/compiled-v1; USD 11.00 pricing.market-stat-hygiene/compiled-v1; USD 12.00 pricing.market-stat-hygiene/compiled-v1",
  "b-aggregates=EUR 9.00  1  1 0.1667; USD 14.00 11.50 6 11.50 6 0.5455 | USD 5.00  2  2 1.0000 | USD 20.01  21 20.00 102 1.0000",
  "b-states=1 30.00 1 40.10 -10.10 | 0  0   | 2 7.25 1 6.10 1.15 | 0  1 3.00 ",
  "b-most=USD 2.00  1  1 0.0000",
  "b-again=ran 12 12 12 | processed 16 | 5 days, 2 platform, 6 states, 5 aggregates, 3 patches, 0 queued",
  "b-moved=ran 12 12 12 | processed 16 | 4 days, 2 platform, 6 states, 4 aggregates, 3 patches, 0 queued",
  "b-moved-rows=CAD 9.00 pricing.market-stat-hygiene/compiled-v1; USD 11.00 pricing.market-stat-hygiene/compiled-v1; USD 12.00 pricing.market-stat-hygiene/compiled-v1 |  | CAD 9.00  1  1 0.1667; USD 14.00 11.50 6 11.50 6 0.5455 | ",
  "c-launch=ran 11 11 11 | processed 15 | 5 days, 1 platform, 5 states, 5 aggregates, 5 patches, 0 queued",
  "c-launch-days=USD 7.01 pricing.market-stat-hygiene/compiled-v1 | USD 7.01 pricing.market-stat-hygiene/compiled-v1 | USD 7.76 pricing.market-stat-hygiene/compiled-v1 | USD 161.28 pricing.market-stat-hygiene/compiled-v1 | USD 164.69 pricing.market-stat-hygiene/compiled-v1",
  "c-trim-0=ran 11 11 11 | processed 15 | 5 days, 1 platform, 5 states, 5 aggregates, 5 patches, 0 queued",
  "c-trim-0-days=USD 7.01 evt_trim_0 | USD 7.76 evt_trim_0 | USD 8.50 evt_trim_0 | USD 178.55 evt_trim_0 | USD 182.08 evt_trim_0 | USD 714.10 182.08 252 182.08 252 1.0000",
  "c-trim-1=ran 11 11 11 | processed 15 | 5 days, 1 platform, 5 states, 5 aggregates, 5 patches, 0 queued",
  "c-trim-1-days=USD 7.01 evt_trim_1 | USD 7.76 evt_trim_1 | USD 8.50 evt_trim_1 | USD 175.02 evt_trim_1 | USD 178.55 evt_trim_1 | USD 714.10 178.55 252 178.55 252 1.0000",
  "c-trim-10=ran 11 11 11 | processed 15 | 5 days, 1 platform, 5 states, 5 aggregates, 5 patches, 0 queued",
  "c-trim-10-days=USD 5.68 evt_trim_10 | USD 6.35 evt_trim_10 | USD 7.01 evt_trim_10 | USD 144.95 evt_trim_10 | USD 148.13 evt_trim_10 | USD 714.10 148.13 252 148.13 252 1.0000",
  "c-trim-25=ran 11 11 11 | processed 15 | 5 days, 1 platform, 5 states, 5 aggregates, 5 patches, 0 queued",
  "c-trim-25-days=USD 3.98 evt_trim_25 | USD 4.50 evt_trim_25 | USD 5.09 evt_trim_25 | USD 101.10 evt_trim_25 | USD 103.79 evt_trim_25 | USD 714.10 103.79 252 103.79 252 1.0000",
  "d-in-force=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-in-force-day=USD 13.74 evt_known",
  "d-kept=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-kept-day=USD 13.74 evt_known",
  "d-newer=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-newer-day=USD 9.29 evt_newer",
  "d-effective-at-close=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-effective-at-close-day=USD 9.29 evt_newer",
  "d-recorded-at-close=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-recorded-at-close-day=USD 9.29 evt_newer",
  "d-ended-at-close=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-ended-at-close-day=USD 16.85 evt_ended-at-close",
  "d-ended-before-close=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-ended-before-close-day=USD 9.29 evt_newer",
  "d-retired=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-retired-day=USD 9.29 evt_newer",
  "d-other-policy=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-other-policy-day=USD 9.29 evt_newer",
  "d-endless=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-endless-day=USD 9.29 evt_newer",
  "d-recorded-last=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-recorded-last-day=USD 16.85 evt_recorded-last",
  "d-written-last=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-written-last-day=USD 16.85 evt_written-last",
  "d-evt-newer-again=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-evt-newer-again-day=USD 9.29 evt_newer",
  "d-legacy-untrimmed-v1=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-legacy-untrimmed-v1-day=USD 16.85 pricing.market-stat-hygiene/legacy-untrimmed-v1",
  "d-compiled-v1=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-compiled-v1-day=USD 14.75 pricing.market-stat-hygiene/compiled-v1",
  "d-missing=item refused | failed | 0 days, 0 platform, 0 states, 0 aggregates, 0 patches, 0 queued",
  "d-unusable=item refused | failed | 0 days, 0 platform, 0 states, 0 aggregates, 0 patches, 0 queued",
  "d-mended=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "d-mended-day=USD 13.74 evt_known",
  "e-launch=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-launch-of=USD 10.00 11.50 8 12.00 10 0.7273",
  "e-in-force=ran 7 7 7 | processed 5 | 3 days, 3 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-in-force-of=USD 10.00 10.50 4 12.50 12 0.5714",
  "e-bounded=ran 7 7 7 | processed 5 | 3 days, 3 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-bounded-of=USD 10.00 10.50 4 12.50 12 0.5714",
  "e-retired=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-retired-of=USD 10.00 11.50 8 12.00 10 0.7273",
  "e-other-policy=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-other-policy-of=USD 10.00 11.50 8 12.00 10 0.7273",
  "e-future=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-future-of=USD 10.00 11.50 8 12.00 10 0.7273",
  "e-ended=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-ended-of=USD 10.00 11.50 8 12.00 10 0.7273",
  "e-latest-start=ran 7 7 7 | processed 5 | 3 days, 3 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-latest-start-of=USD 10.00 10.50 4 12.50 12 0.5714",
  "e-latest-written=ran 7 7 7 | processed 5 | 3 days, 3 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-latest-written-of=USD 10.00 10.50 4 12.50 12 0.5714",
  "e-behind-future=ran 7 7 7 | processed 5 | 3 days, 3 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-behind-future-of=USD 10.00 10.50 4 12.50 12 0.5714",
  "e-endless-start=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-endless-start-of=USD 10.00 11.50 8 12.00 10 0.7273",
  "e-endless-end=ran 3 3 3 | processed 3 | 1 days, 1 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-endless-end-of=USD 10.00 11.50 8 12.00 10 0.7273",
  "e-bounds=ran 9 9 9 | processed 6 | 4 days, 4 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-bounds-of=USD 10.00  12  12 0.8000",
  "e-unusable=item refused | failed | 0 days, 0 platform, 0 states, 0 aggregates, 0 patches, 0 queued",
  "e-unusable-of=USD 10.00  12  12 0.8000",
  "e-inverted=item refused | failed | 0 days, 0 platform, 0 states, 0 aggregates, 0 patches, 0 queued",
  "e-inverted-of=USD 10.00  12  12 0.8000",
  "e-as-text=item refused | processed 3",
  "e-mended=ran 7 7 7 | processed 5 | 3 days, 3 platform, 1 states, 1 aggregates, 1 patches, 0 queued",
  "e-mended-of=USD 10.00 10.50 4 12.50 12 0.5714",
  "f-queued=ran 19 19 19 | processed 12 | 4 days, 4 platform, 3 states, 2 aggregates, 3 patches, 0 queued",
  "f-queued-days=USD 12.00 pricing.market-stat-hygiene/compiled-v1; USD 10.00 pricing.market-stat-hygiene/compiled-v1; USD 13.00 pricing.market-stat-hygiene/compiled-v1 | EUR 14.00 pricing.market-stat-hygiene/compiled-v1 | ",
  "f-queued-states=0  0   | 0  0  ",
  "f-drained=ran 4 4 4 | processed 5 | 1 days, 1 platform, 2 states, 2 aggregates, 1 patches, 0 queued",
  "f-hundred=ran 304 304 304 | processed 105 | 1 days, 101 platform, 2 states, 2 aggregates, 1 patches, 1 queued",
  "f-last=ran 7 7 7 | processed 6 | 1 days, 2 platform, 2 states, 2 aggregates, 1 patches, 0 queued",
  "f-raced=ran 9 9 8 | processed 7 | 3 days, 2 platform, 2 states, 2 aggregates, 2 patches, 1 queued",
  "f-raced-again=ran 7 7 7 | processed 6 | 2 days, 2 platform, 2 states, 2 aggregates, 2 patches, 0 queued",
  "g-linked=ran 4 4 4 | processed 8 | 0 days, 0 platform, 4 states, 0 aggregates, 0 patches, 0 queued",
  "g-states=0  2 45.00  | 1 60.00 1 30.00 30.00 | 1 60.05 1 50.00 10.05 | 0  0  ",
  "h-refused=item refused | prod_h_2,prod_h_3 | failed | prod_h_1,prod_h_2,prod_h_3",
  "h-waits=not due | processed 0",
  "h-mended=ran 8 8 8 | processed 9 | 3 days, 1 platform, 3 states, 3 aggregates, 3 patches, 0 queued",
  "i-cut-short=ran 16 9 9 | prod_i_3,prod_i_4",
  "i-the-rest=ran 10 10 10 | processed 12 | 4 days, 4 platform, 4 states, 4 aggregates, 4 patches, 0 queued",
  "j-five-hundred=ran 500 500 500 | processed 1000 | 0 days, 0 platform, 500 states, 0 aggregates, 0 patches, 0 queued",
  "j-behind=ran 500 500 500 | processed 1000 | 0 days, 0 platform, 500 states, 0 aggregates, 0 patches, 0 queued",
  "k-native=ran 4 4 4",
  "k-incumbent-waits=processed 0",
  "k-incumbent=processed 3",
  "k-native-waits=not due",
  "k-left=1 days, 1 platform, 1 states, 1 aggregates, 2 patches, 0 queued",
];
