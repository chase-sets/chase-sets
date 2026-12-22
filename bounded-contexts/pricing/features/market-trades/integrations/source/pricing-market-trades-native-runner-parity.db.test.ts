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
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
  sortSubscriptionRunners,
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
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { createPostgresWorkerLeasePort, tryRunWithRenewedLease } from "@chase-sets/platform-runtime/worker-lease";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import { module as pricingModule } from "../../../../index";

const name = "pricing_market_trades_runner_parity";
const projection = "pricing-market-trades-projection";
const members = ["ordering", "fulfillment", "identity", "payments", "authenticity", "settlement"] as const;
type Member = (typeof members)[number];
const versions: Record<Member, number> = {
  ordering: 3,
  fulfillment: 1,
  identity: 1,
  payments: 1,
  authenticity: 1,
  settlement: 2,
};
const keyOf = (member: Member) => projection + ":" + member + ":v" + versions[member];
const keys = members.map(keyOf);
const leaseName = "projection-group:pricing." + projection;
// Each source's facts live in their own schema, read by their own role.
const roles = [
  ...members.map((member) => ({ role: "trades_" + member + "_reader", schema: "trades_" + member + "_events" })),
  { role: "trades_target_writer", schema: "trades_native" },
  { role: "trades_lease_writer", schema: "trades_control" },
];
const schemas = [...roles.map((r) => r.schema), "trades_incumbent", "incumbent_control"];
const tables = {
  pricing_market_trades: "order_id,line_id",
  pricing_market_trade_denominations: "order_id",
  pricing_market_trade_authenticity_cases: "case_id",
  pricing_market_trade_linkage_clusters: "cluster_hash",
  pricing_market_trade_payout_review_cutoffs: "account_id",
  pricing_market_trade_rollup_rederive_queue: "catalog_catalog_item_id,product_id,day",
};
// The CA file the managed-PostgreSQL client reads under RUNNER_TEMP in CI mode.
const fixtureCaPath = (directory: string) => join(directory, "digitalocean-managed-postgres-ca.pem");

function configuration() {
  const url = process.env.PRICING_MARKET_TRADES_RUNNER_URL,
    marker = process.env.PRICING_MARKET_TRADES_RUNNER_MARKER,
    binary = process.env.PRICING_MARKET_TRADES_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.PRICING_MARKET_TRADES_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/pricing_market_trades_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/pricing_market_trades_runner_parity$/u.test(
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
    throw new Error("invalid market trades runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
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
          [name, "pricing-market-trades-runner-parity:" + marker, roles.map((r) => r.role), major],
        )
      ).rows,
    ).toEqual([{ fresh: true }]);
    for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
    for (const [i, { role, schema }] of roles.entries()) {
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schema},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    }
  });
  const pool = (schema: string) => schemaPool(raw, schema);
  const sources = Object.fromEntries(members.map((m) => [m, pool("trades_" + m + "_events")])) as Sources;
  const [native, control, inc, otherControl] = [
    pool("trades_native"),
    pool("trades_control"),
    pool("trades_incumbent"),
    pool("incumbent_control"),
  ];
  for (const [i, member] of members.entries()) {
    const events = sources[member];
    await events.query(composeModuleSchemaSql({ schemaSql: "" }));
    // Positions do not overlap, so each checkpoint names the source its member read.
    if (i > 0) await events.query(`ALTER SEQUENCE event_store_events_global_position_seq RESTART WITH ${i * 1000 + 1}`);
    await events.query(
      `GRANT SELECT ON event_store_events, event_store_events_global_position_seq TO trades_${member}_reader`,
    );
  }
  for (const target of [native, inc]) await target.query(composeModuleSchemaSql(pricingModule));
  for (const c of [control, otherControl]) await c.query(platformControlPlaneSchemaSql);
  await native.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ${Object.keys(tables).join(",")} TO trades_target_writer;
        GRANT SELECT,INSERT,UPDATE,DELETE ON event_subscription_applications,event_subscription_checkpoints,event_projection_recovery_markers,event_projection_poison_events,event_projection_blocked_streams,event_projection_cascade_progress TO trades_target_writer;
        GRANT SELECT,INSERT,UPDATE ON event_projection_group_generations,event_projection_group_revisions TO trades_target_writer`);
  await control.query(
    "GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control_leases,platform_control_lease_fencing_tokens TO trades_lease_writer",
  );
  return { sources, native, control, inc, otherControl, passwords };
}

type Sources = Record<Member, PgTransactionalPool>;
// The worker builds the six subscriptions from Pricing's manifest; each reads its source from its own schema here so
// the native side can hold read-only source roles.
function incumbent(target: PgTransactionalPool, sources: Sources) {
  const services = pricingModule.createServices(createProjectionAwarePool(target), {
    commercialTermsResolver: createNoopCommercialTermsResolver(),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
  const matches = pricingModule.buildSubscriptions!(services).filter((s) => s.projectionName === projection);
  const runners = sortSubscriptionRunners(
    matches.map((s) => createSubscriptionRunner("pricing", target, sources[s.sourceContextName as Member], s)),
  );
  expect(runners.map((r) => r.sourceContextName)).toEqual(members);
  expect(runners.map((r) => r.checkpointKey)).toEqual(keys);
  const groups = (pricingModule.projectionGroups ?? []).filter((g) => g.projectionName === projection);
  expect(groups).toHaveLength(1);
  const resolved = resolveModuleProjectionGroups(
    [
      {
        contextName: "pricing",
        pool: target,
        services,
        projectionHandlerSets: [],
        module: {
          ...pricingModule,
          eventSubscriptions: pricingModule.eventSubscriptions?.filter((s) => s.projectionName === projection),
          buildProjectionGroups: () => groups,
        },
      },
    ],
    runners,
  );
  const group = resolved.find((g) => g.projectionName === projection);
  expect(group?.subscriptionRunners.map((r) => r.checkpointKey)).toEqual(keys);
  expect(group).toMatchObject({ resetStrategy: "replay-only", projectionRevision: 2 });
  return group!;
}

async function leased<T>(control: PgQueryable, owner: string, work: (context: ProjectionRunContext) => Promise<T>) {
  const result = await tryRunWithRenewedLease(
    createPostgresWorkerLeasePort(control),
    { leaseName, ownerId: owner, ttlMs: 20000, renewIntervalMs: 1500 },
    work,
  );
  if (!result.acquired) throw new Error("incumbent could not acquire the market trades lease");
  return result.result;
}
async function checkpoints(db: PgQueryable) {
  return (
    await db.query(
      `SELECT checkpoint_key,last_global_position AS pos,lease_owner_id AS owner FROM event_subscription_checkpoints
        WHERE projection_name=$1 ORDER BY checkpoint_key`,
      [projection],
    )
  ).rows;
}
// Every column of the six tables, times as the server renders them.
async function rows(db: PgQueryable) {
  const all: Record<string, unknown[]> = {};
  for (const [table, key] of Object.entries(tables))
    all[table] = (
      await db.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY ${key}`)
    ).rows.map(({ row }) => JSON.parse(row) as unknown);
  return all;
}
// Each line of the tape in brief: its state after the group's facts.
async function tape(db: PgQueryable) {
  return (
    await db.query<{ line: string }>(
      `SELECT concat_ws(' ', order_id, line_id, sale_channel, quantity, coalesce(currency_code, '-'),
          CASE WHEN sold_at IS NOT NULL THEN 'sold' END, CASE WHEN settled_at IS NOT NULL THEN 'settled' END,
          CASE WHEN verified THEN 'verified' END, exclusion_reason) AS line
        FROM pricing_market_trades ORDER BY order_id,line_id`,
    )
  ).rows.map(({ line }) => line);
}
async function ledger(db: PgQueryable) {
  return (
    await db.query(
      "SELECT projection_key,event_id,stream_id,stream_version,global_position,event_type,status,output_global_positions FROM event_subscription_applications ORDER BY projection_key,global_position",
    )
  ).rows;
}
// Every deterministic column. Only error_message differs by design.
async function quarantine(db: PgQueryable) {
  return {
    blocked: (
      await db.query(
        "SELECT projection_key,stream_id,first_blocked_global_position,first_blocked_stream_version,last_seen_global_position,deferred_event_count,state FROM event_projection_blocked_streams ORDER BY projection_key,stream_id",
      )
    ).rows,
    poison: (
      await db.query(
        "SELECT projection_key,event_id,projection_name,projection_kind,target_context_name,source_context_name,projection_revision,subscription_version,stream_id,stream_version,event_type,global_position,failure_kind,state,retry_count FROM event_projection_poison_events ORDER BY projection_key,global_position",
      )
    ).rows,
  };
}

async function generation(db: PgQueryable) {
  return (
    await db.query(
      "SELECT g.state,g.rebuilding_generation IS NOT NULL AS rebuilding,r.projection_revision FROM event_projection_group_generations g LEFT JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE projection_name=$1",
      [projection],
    )
  ).rows[0];
}

type ProbeInput = { step?: "recover" | "rebuild"; retry?: string; checkpoint?: string };

async function withProbe(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: string[],
  work: (probe: (input?: ProbeInput) => Promise<string>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "market-trades-runner-"));
  try {
    const cert = await createCertificates(dir);
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    try {
      const logins = roles.map(({ role }, i) => {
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
          if (result.length > 200) proc.kill();
        });
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(
          JSON.stringify({
            ...Object.fromEntries([...members, "target", "control"].map((key, i) => [key, logins[i]])),
            marker: config.marker,
            ...input,
          }),
        );
        if (!(await done)) throw new Error("market trades runner exited without receipt");
        const receipt: unknown = JSON.parse(result);
        if (typeof receipt !== "string" || receipt.length > 160) throw new Error("invalid runner receipt");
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
  "replays all six stored subscriptions of the market trades group natively with the incumbent's rows, checkpoints, ledger and quarantine",
  async () => {
    if (!config) throw new Error("missing market trades fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { sources, native, control, inc, otherControl, passwords } = await setup(
        pools.admin,
        config.marker,
        config.major,
      );
      const context = {
        tenantId: "tnt_trades_fixture",
        audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      } as EventStoreContext;
      async function append(source: Member, streamId: string, eventType: string, payload: JsonObject) {
        const [fact] = await createPostgresEventStore({ pool: sources[source] }).appendToStream({
          streamId,
          expectedVersion: "any",
          context,
          events: [{ eventType, payload }],
        });
        return Number(fact!.globalPosition);
      }
      const line = (lineId: string, more: JsonObject = {}): JsonObject => ({
        lineId,
        inventoryItemId: "inv_" + lineId,
        catalogItemId: "cat_1",
        productId: "prd_1",
        unitPriceAmount: "12.50",
        quantity: 1,
        ...more,
      });
      const order = (id: string, seller: string, buyer: string, more: JsonObject = {}) =>
        append("ordering", "ordering.order-" + id, "ordering.order.created", {
          orderId: id,
          sourceType: "cart-checkout",
          sellerAccountId: seller,
          buyerAccountId: buyer,
          lines: [line("l1")],
          ...more,
        });
      const ready = (id: string, day: string) =>
        append("ordering", "ordering.order-" + id, "ordering.order.ready-for-fulfillment-recorded", {
          orderId: id,
          readyForFulfillmentAt: `2026-11-${day}T10:00:00.000Z`,
        });
      const cancel = (id: string, payload: JsonObject = { orderId: id, cancelledAt: "2026-11-20T10:00:00.000Z" }) =>
        append("ordering", "ordering.order-" + id, "ordering.order.cancelled", payload);
      const shipment = (kind: "created" | "delivered" | "returned", id: string, payload: JsonObject) =>
        append("fulfillment", "fulfillment.shipment-" + id, "fulfillment.shipment." + kind, {
          shipmentId: id,
          ...payload,
        });
      const badge = (stream: string, badgeKey: string) =>
        append("identity", stream, "identity.account.badge-assigned", { badgeKey });
      const capture = (id: string, payload: JsonObject) =>
        append("payments", "payments.payment-" + id, "payments.payment-captured", {
          currencyCode: "usd",
          capturedAt: "2026-11-02T09:00:00.000Z",
          ...payload,
        });
      const warn = (id: string, payload: JsonObject) =>
        append("payments", "payments.payment-" + id, "payments.payment-fraud-warning-received", {
          receivedAt: "2026-11-21T10:00:00.000Z",
          ...payload,
        });
      const opened = (id: string, orderId: JsonObject[string]) =>
        append("authenticity", "authenticity.case-" + id, "authenticity.case.opened", {
          caseId: id,
          orderId,
          openedAt: "2026-11-03T10:00:00.000Z",
        });
      const verdict = (id: string, result: string) =>
        append("authenticity", "authenticity.case-" + id, "authenticity.case.verdict-recorded", {
          caseId: id,
          verdict: result,
          decidedAt: "2026-11-04T10:00:00.000Z",
        });
      const hash = (digit: string) => digit.repeat(64);
      const linkage = (kind: "flagged" | "cleared", digit: string, accountIds: string[], more: JsonObject = {}) =>
        append("settlement", "settlement.account-linkage-" + digit, "settlement.account-linkage." + kind, {
          clusterHash: hash(digit),
          signalKind: "shared-address",
          accountIds,
          ...more,
        });
      const hold = (accountId: string, more: JsonObject = {}) =>
        append("settlement", "settlement.payout-review-hold-" + accountId, "settlement.payout-review-hold.placed", {
          factSchemaVersion: 1,
          accountId,
          reason: "Unusual payouts",
          source: "operator",
          sourceReference: null,
          ...more,
        });
      const ts = (db = inc, c = otherControl, owner = "trades-incumbent") =>
        leased(c, owner, (ctx) =>
          createProjectionGroupWorkerRunner(incumbent(db, sources)).runOnce({ ...ctx, settleIdleCheckpoints: true }),
        );
      const both = async (sql: string, values: unknown[]) => {
        for (const db of [native, inc]) await db.query(sql, values);
      };
      for (const [db, c] of [
        [inc, otherControl],
        [native, control],
      ] as const)
        await leased(c, "trades-setup", (ctx) => rebuildProjectionGroup(incumbent(db, sources), ctx));

      async function parity() {
        expect(await rows(native)).toEqual(await rows(inc));
        expect((await checkpoints(native)).map((c) => [c.checkpoint_key, c.pos])).toEqual(
          (await checkpoints(inc)).map((c) => [c.checkpoint_key, c.pos]),
        );
        expect(await ledger(native)).toEqual(await ledger(inc));
        expect(await quarantine(native)).toEqual(await quarantine(inc));
      }
      const receipts: string[] = [];
      const note = (tag: string, receipt: string) => {
        receipts.push(tag + "=" + receipt);
        return receipt;
      };
      // Recovery steps until one settles or refuses, starting after `first`.
      const recoverUntilSettled = async (probe: (input?: ProbeInput) => Promise<string>, first?: string) => {
        const steps = first ? [first] : [];
        const settled = (step: string) =>
          step === "current" || step.startsWith("completed") || step.startsWith("recovery ");
        for (let i = 0; i < 6 && !settled(steps.at(-1) ?? ""); i++) steps.push(await probe({ step: "recover" }));
        return steps.join(",");
      };
      const incumbentSync = async () => {
        let settled = "completed";
        await leased(otherControl, "trades-incumbent", (ctx) =>
          syncProjectionGroup(incumbent(inc, sources), ctx),
        ).catch((error: unknown) => {
          settled = error instanceof Error ? error.message : "rejected";
        });
        return settled;
      };
      await withProbe(config, passwords, async (probe) => {
        const pass = async (tag: string) => {
          note(tag, await probe());
          await ts();
          await parity();
        };
        await pass("empty");

        // The life of an order: a repeated creation drops a line and changes
        // another, each channel sells, one order is cancelled and one returned.
        await order("ord_1", "acc_s1", "acc_b1", { lines: [line("l1", { quantity: 2 }), line("l2")] });
        await order("ord_1", "acc_s1", "acc_b1", { lines: [line("l1", { quantity: 3 })] });
        await order("ord_2", "acc_s1", "acc_b2", {
          sourceType: "buy-now",
          lines: [line("l1", { inventoryItemId: null, unitPriceAmount: 3 }), line("l2", { catalogItemId: "cat_2" })],
        });
        await order("ord_3", 'acc_"s\\2', "acc_b1", { sourceType: "offer-acceptance" });
        for (const id of ["ord_4", "ord_5", "ord_10"]) await order(id, "acc_s1", "acc_b1");
        await order("ord_6", "acc_frozen", "acc_b1");
        await order("ord_7", "acc_s7", "acc_b7");
        await order("ord_8", "acc_s1", "acc_held");
        await order("ord_9", "acc_s7", "acc_b9");
        for (const id of ["ord_1", "ord_2", "ord_3", "ord_4", "ord_5", "ord_6", "ord_7", "ord_8"])
          await ready(id, "01");
        await ready("ord_1", "02");
        await ready("ord_9", "03");
        await cancel("ord_3");
        await shipment("created", "shp_1", { orderId: "ord_1", lines: [{ orderLineId: "l1" }, { orderLineId: "l9" }] });
        await shipment("created", "shp_4", { orderId: "ord_4", lines: [{ orderLineId: "l1" }] });
        await shipment("created", "shp_5", { orderId: "ord_5", lines: "ab" });
        for (const day of ["10", "11"])
          await shipment("delivered", "shp_1", { deliveredAt: `2026-11-${day}T10:00:00Z` });
        await shipment("returned", "shp_4", { returnedAt: "2026-11-15T10:00:00.000Z" });
        await badge("identity.account-acc_frozen", "manual-payout-review");
        await badge("identity.account-acc_s1", "trusted-seller");
        await capture("pay_1", { orderIds: ["ord_1", "ord_2", "ord_1", "ord_later"] });
        await capture("pay_2", { orderIds: [] });
        await capture("pay_3", { orderIds: ["ord_2"], currencyCode: "eur", capturedAt: "2026-11-05T09:00:00.000Z" });
        await warn("pay_5", { orderIds: ["ord_5"] });
        await warn("pay_2", { orderIds: "" });
        await opened("case_1", "ord_1");
        await opened("case_2", "ord_2");
        await verdict("case_1", "passed");
        await verdict("case_2", "failed");
        await verdict("case_unknown", "passed");
        await linkage("flagged", "a", [" acc_s7", "acc_b7", "acc_s7"]);
        await hold("acc_held");
        await pass("a");
        expect(await tape(native)).toEqual([
          "ord_1 l1 listing 3 USD sold settled verified",
          "ord_10 l1 listing 1 -",
          "ord_2 l1 buy-now 1 EUR sold",
          "ord_2 l2 buy-now 1 EUR sold",
          "ord_3 l1 offer-accepted 1 - sold cancelled",
          "ord_4 l1 listing 1 - sold refunded",
          "ord_5 l1 listing 1 - sold fraud-flagged",
          "ord_6 l1 listing 1 - sold fraud-flagged",
          "ord_7 l1 listing 1 - sold self-dealing",
          "ord_8 l1 listing 1 - sold fraud-flagged",
          "ord_9 l1 listing 1 - sold",
        ]);
        console.info("a: every fact kind across the six members");

        // Flagging the cluster again moves the exclusion to the new pair; an
        // order under it is excluded at creation and one captured earlier has
        // its currency.
        await order("ord_later", "acc_s1", "acc_b2");
        await linkage("flagged", "a", ["acc_s7", "acc_b9"], { signalKind: "shared-instrument" });
        await linkage("flagged", "b", ["acc_s7", "acc_b9", "acc_other"]);
        await pass("k-again");
        await order("ord_11", "acc_b9", "acc_s7");
        await linkage("cleared", "a", ["acc_s7", "acc_b9"]);
        await pass("k-other");
        const pair = async () =>
          (await tape(native))
            .filter((l) => /^ord_(7|9|11|later) /u.test(l))
            .map((l) => l.replace(" l1 listing 1", ""));
        // Cluster b still covers the pair.
        expect(await pair()).toEqual([
          "ord_11 - self-dealing",
          "ord_7 - sold",
          "ord_9 - sold self-dealing",
          "ord_later USD",
        ]);
        await linkage("cleared", "b", ["acc_s7", "acc_b9", "acc_other"]);
        await pass("k-cleared");
        expect(await pair()).toEqual(["ord_11 -", "ord_7 - sold", "ord_9 - sold", "ord_later USD"]);
        console.info("k: a linkage flagged, moved, overlapped and cleared");

        // A cluster the stopped v1 subscription applied is not applied again
        // while its checkpoint covers the fact; without the checkpoint it is.
        await both("UPDATE pricing_market_trade_linkage_clusters SET stream_version=0 WHERE cluster_hash=$1", [
          hash("a"),
        ]);
        await both(
          `INSERT INTO event_subscription_checkpoints
            SELECT legacy.* FROM event_subscription_checkpoints AS current, jsonb_populate_record(current,
              jsonb_build_object('checkpoint_key',$2::text,'subscription_version',1,'last_global_position',5999)) AS legacy
            WHERE current.checkpoint_key=$1`,
          [keyOf("settlement"), projection + ":settlement:v1"],
        );
        await linkage("flagged", "a", ["acc_s7", "acc_b7"]);
        await pass("l-covered");
        expect((await pair())[1]).toBe("ord_7 - sold");
        await both("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key=$1", [
          projection + ":settlement:v1",
        ]);
        await linkage("flagged", "a", ["acc_s7", "acc_b7"]);
        await pass("l-applied");
        expect((await pair())[1]).toBe("ord_7 - sold self-dealing");
        console.info("l: a linkage the stopped v1 subscription applied");

        // An order created at or before its account's latest hold is excluded
        // at creation: Ordering's checkpoint runs behind Settlement's here.
        const late = await hold("acc_late");
        await sources.settlement.query(
          "UPDATE event_store_events SET recorded_at=date_trunc('milliseconds',recorded_at)+interval '1 day' WHERE global_position=$1",
          [late],
        );
        await pass("u-hold");
        await order("ord_12", "acc_s1", "acc_late");
        await ready("ord_12", "06");
        await pass("u-order");
        expect((await tape(native)).filter((l) => l.startsWith("ord_12"))).toEqual([
          "ord_12 l1 listing 1 - sold fraud-flagged",
        ]);
        console.info("u: an order behind its account's hold");

        // Hand the group's leased checkpoints to the incumbent on the native target and back.
        const everyMember = async (tag: string) => {
          await order("ord_" + tag, "acc_s1", "acc_b2");
          await shipment("created", "shp_" + tag, { orderId: "ord_" + tag, lines: [{ orderLineId: "l1" }] });
          await badge("identity.account-acc_" + tag, "manual-payout-review");
          await capture("pay_" + tag, { orderIds: ["ord_" + tag] });
          await opened("case_" + tag, "ord_" + tag);
          await hold("acc_" + tag);
        };
        await everyMember("b1");
        note("b-incumbent", String((await ts(native, control, "trades-incumbent")).processed));
        // The incumbent target takes the same batch, so both apply the sources' facts in the same interleaving.
        await ts();
        const owners = async () => new Set((await checkpoints(native)).map((c) => c.owner));
        expect(await owners()).toEqual(new Set(["trades-incumbent"]));
        await everyMember("b2");
        await pass("b-native");
        expect(await owners()).toEqual(new Set(["trades-native"]));
        console.info("b: handback to the incumbent and back on one fenced target");

        // A lost recovery marker on one member makes the native step reset the
        // whole group and replay all six subscriptions over the tables as they
        // are, then settle the revision, as the incumbent's own sync does.
        await both("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf("payments")]);
        note("f-steps", await recoverUntilSettled(probe));
        note("f-incumbent", await incumbentSync());
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("f-current", await probe({ step: "recover" }));
        note("f-after", await probe());
        console.info("f: one member's lost marker resets and replays the whole group to the incumbent's rows");

        // An operator's rebuild resets even a current group and replays it, as the incumbent's rebuild does.
        note("g-steps", await recoverUntilSettled(probe, await probe({ step: "rebuild" })));
        await leased(otherControl, "trades-incumbent", (ctx) => rebuildProjectionGroup(incumbent(inc, sources), ctx));
        await parity();
        expect(await generation(native)).toEqual(await generation(inc));
        note("g-after", await probe());
        console.info("g: an operator rebuild replays all six subscriptions");

        // Settlement, the last member: payloads the normalizers refuse
        // quarantine their streams; a later fact there is deferred and others apply.
        await order("ord_13", "acc_s1", "acc_b1");
        await linkage("flagged", "c", ["acc_s7"]);
        await linkage("cleared", "c", ["acc_s7", "acc_b7"]);
        await linkage("cleared", "d", ["acc_s7", "acc_b7"], { clusterHash: "D" });
        await hold("acc_blank", { reason: " " });
        await hold("acc_ok");
        await pass("c");
        console.info("c: Settlement's refusals quarantine the same streams");

        // A case whose order is an array stalls Authenticity after the earlier
        // members committed their pages; the lease is released and the
        // incumbent applies it on handback.
        const position = async (member: Member) =>
          Number((await checkpoints(native)).find((r) => r.checkpoint_key === keyOf(member))!.pos);
        const at = { payments: await position("payments"), authenticity: await position("authenticity") };
        await capture("pay_d", { orderIds: ["ord_13"] });
        await opened("case_d", ["ord_13"]);
        note("d-stall", await probe());
        expect(await position("payments")).toBeGreaterThan(at.payments);
        expect(await position("authenticity")).toBe(at.authenticity);
        note("d-incumbent", String((await ts(native, control, "trades-incumbent")).processed));
        await opened("case_d2", "ord_13");
        await pass("d-resume");
        console.info("d: a later member's stall keeps the earlier members' pages and hands back");

        // Each earlier member in turn: PostgreSQL's refusal or the incumbent's
        // throw blocks its stream and halts the members after it.
        await opened("case_e", null);
        await verdict("case_e", "passed");
        await hold("acc_e");
        await pass("e-authenticity");
        await capture("pay_e1", { orderIds: ["ord_13"], currencyCode: "dollars" });
        await capture("pay_e2", {});
        await warn("pay_e3", { orderIds: "ord_13" });
        await warn("pay_e4", { orderIds: ["ord_13"] });
        await opened("case_e2", "ord_13");
        await pass("e-payments");
        await badge("identity.user-usr_e", "manual-payout-review");
        await badge("identity.account-acc_e", "manual-payout-review");
        await pass("e-identity");
        await shipment("created", "shp_e1", { orderId: "ord_13" });
        await shipment("created", "shp_e2", { orderId: "ord_13", lines: [{ orderLineId: "l1" }, null] });
        await shipment("delivered", "shp_1", { deliveredAt: "soon" });
        await badge("identity.account-acc_e2", "manual-payout-review");
        await pass("e-fulfillment");
        // The refused line and channel roll back the lines already dropped or written.
        await order("ord_2", "acc_s1", "acc_b2", { lines: [line("l3"), line("l4", { quantity: 0 })] });
        await order("ord_14", "acc_s1", "acc_b2", { sourceType: "toString" });
        await cancel("ord_14");
        await order("ord_15", "acc_s1", "acc_b2", { lines: null });
        await cancel("ord_13", { orderId: "ord_13", cancelledAt: "never" });
        await shipment("returned", "shp_e4", { returnedAt: "2026-11-15T10:00:00.000Z" });
        await pass("e-ordering");
        note(
          "e-blocked",
          (await quarantine(native)).blocked
            .map((b) => String(b.stream_id).replace(/^\w+\./u, "") + ":" + String(b.deferred_event_count))
            .join(" "),
        );
        console.info("e: each member's refusals quarantine the same streams and halt the later members");

        // An operator's retry of a blocked stream of each member re-applies the
        // same fact, which still fails; retry counts match. A stream with
        // nothing blocked, and a checkpoint outside the group, too.
        const blocked = [
          ["ordering.order-ord_2", "ordering"],
          ["fulfillment.shipment-shp_e2", "fulfillment"],
          ["identity.user-usr_e", "identity"],
          ["payments.payment-pay_e1", "payments"],
          ["authenticity.case-case_e", "authenticity"],
          ["settlement.account-linkage-c", "settlement"],
        ] as const;
        for (const [stream, member] of blocked)
          note("r-" + member, await probe({ retry: stream, checkpoint: keyOf(member) }));
        note("r-none", await probe({ retry: "payments.payment-pay_1", checkpoint: keyOf("payments") }));
        note("r-foreign", await probe({ retry: "payments.payment-pay_e1", checkpoint: "other:payments:v1" }));
        for (const [stream, member] of blocked) {
          const retried = await leased(otherControl, "trades-incumbent", (ctx) =>
            incumbent(inc, sources)
              .subscriptionRunners.find((r) => r.checkpointKey === keyOf(member))!
              .retryBlockedStream(stream, ctx),
          );
          expect(retried.state, member).toBe("still-blocked");
        }
        await parity();
        console.info("r: member retries match the incumbent's");

        // A lost marker with blocked streams: both reset and replay, and neither completes the rebuild. The array that
        // stalls this runner on replay too (d) is made a plain order id first, so the blocked streams are what refuse it.
        const corrected = await sources.authenticity.query(
          `UPDATE event_store_events SET payload=jsonb_set(payload,'{orderId}','"ord_13"')
            WHERE stream_id='authenticity.case-case_d' AND jsonb_typeof(payload->'orderId')='array'`,
        );
        expect(corrected.rowCount).toBe(1);
        await both("DELETE FROM event_projection_recovery_markers WHERE projection_key=$1", [keyOf("ordering")]);
        note("h-steps", await recoverUntilSettled(probe));
        note("h-incumbent", await incumbentSync());
        const unfinished = { state: "rebuilding", rebuilding: true, projection_revision: 2 };
        expect(await generation(native)).toEqual(unfinished);
        expect(await generation(inc)).toEqual(unfinished);
        console.info("h: a reset with blocked streams leaves both rebuilds unfinished");
      });
      console.info("receipts", JSON.stringify(receipts));
      expect(receipts).toEqual([
        "empty=applied 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0 0:0:0",
        "a=applied 22:22:0 1006:6:0 2002:2:0 3005:5:0 4005:5:0 5002:2:0",
        "k-again=applied 23:1:0 1006:0:0 2002:0:0 3005:0:0 4005:0:0 5004:2:0",
        "k-other=applied 24:1:0 1006:0:0 2002:0:0 3005:0:0 4005:0:0 5005:1:0",
        "k-cleared=applied 24:0:0 1006:0:0 2002:0:0 3005:0:0 4005:0:0 5006:1:0",
        "l-covered=applied 24:0:0 1006:0:0 2002:0:0 3005:0:0 4005:0:0 5007:1:0",
        "l-applied=applied 24:0:0 1006:0:0 2002:0:0 3005:0:0 4005:0:0 5008:1:0",
        "u-hold=applied 24:0:0 1006:0:0 2002:0:0 3005:0:0 4005:0:0 5009:1:0",
        "u-order=applied 26:2:0 1006:0:0 2002:0:0 3005:0:0 4005:0:0 5009:0:0",
        "b-incumbent=6",
        "b-native=applied 28:1:0 1008:1:0 2004:1:0 3007:1:0 4007:1:0 5011:1:0",
        "f-steps=reset,completed 28:28:0 1008:8:0 2004:4:0 3007:7:0 4007:7:0 5011:11:0",
        "f-incumbent=completed",
        "f-current=current",
        "f-after=applied 28:0:0 1008:0:0 2004:0:0 3007:0:0 4007:0:0 5011:0:0",
        "g-steps=reset,completed 28:28:0 1008:8:0 2004:4:0 3007:7:0 4007:7:0 5011:11:0",
        "g-after=applied 28:0:0 1008:0:0 2004:0:0 3007:0:0 4007:0:0 5011:0:0",
        "c=applied 29:1:0 1008:0:0 2004:0:0 3007:0:0 4007:0:0 5016:5:3",
        "d-stall=page refused",
        "d-incumbent=1",
        "d-resume=applied 29:0:0 1008:0:0 2004:0:0 3008:0:0 4009:1:0 5016:0:3",
        "e-authenticity=applied 29:0:0 1008:0:0 2004:0:0 3008:0:0 4011:2:1",
        "e-payments=applied 29:0:0 1008:0:0 2004:0:0 3012:4:3",
        "e-identity=applied 29:0:0 1008:0:0 2006:2:1",
        "e-fulfillment=applied 29:0:0 1011:3:3",
        "e-ordering=applied 34:5:4",
        "e-blocked=case-case_e:1 shipment-shp_1:0 shipment-shp_e1:0 shipment-shp_e2:0 user-usr_e:0 order-ord_13:0 order-ord_14:1 order-ord_15:0 order-ord_2:0 payment-pay_e1:0 payment-pay_e2:0 payment-pay_e3:0 account-linkage-c:1 account-linkage-d:0 payout-review-hold-acc_blank:0",
        "r-ordering=still blocked",
        "r-fulfillment=still blocked",
        "r-identity=still blocked",
        "r-payments=still blocked",
        "r-authenticity=still blocked",
        "r-settlement=still blocked",
        "r-none=already resolved",
        "r-foreign=retry refused",
        "h-steps=reset,recovery stalled",
        "h-incumbent=Projection group 'pricing.pricing-market-trades-projection' cannot complete rebuild with blocked streams.",
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  600_000,
);
