import { bootstrapContextDatabase, createProjectionAwarePool } from "@chase-sets/bounded-context-runtime";
import { createCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "@chase-sets/inventory";
import { createInventoryChannelSkuNameReader } from "@chase-sets/inventory/server";
import { expect, it } from "vitest";
import { module as pricingModule } from "../../../index";
import { addRows, databaseFixture, pricingLogins, withNativeExample } from "../../../tests/native-database-parity";
import { marketPage, providerCapture, type MarketPage } from "../tests/seller-market-rows";
import { roundTables, storeTerms } from "../tests/stored-market";
import type { RepricingDryRunBody } from "./dry-run";

/** The lane's `pricing_repricing_dry_run_parity` example and the database it works on. */
const database = "pricing_repricing_dry_run_parity";
const fixture = databaseFixture(database, "PRICING_REPRICING_DRY_RUN_DATABASE_PARITY");
/** As many pages as reach every outcome. Fewer replay some of them: page n is drawn from the first seed plus n. */
const ENOUGH_PAGES = 60;
const firstSeed = Number(process.env.PRICING_REPRICING_DRY_RUN_DATABASE_PARITY_SEED ?? 1);
const pages = Number(process.env.PRICING_REPRICING_DRY_RUN_DATABASE_PARITY_PAGES ?? ENOUGH_PAGES);

const jobTables = [
  "pricing_repricing_dry_runs",
  "pricing_repricing_dry_run_jobs",
  "pricing_repricing_dry_run_job_events",
  "pricing_repricing_dry_run_traces",
];
/** When the policies of every page came into force. */
const SINCE = "2025-01-01T00:00:00.000Z";

/** A policy that may be asked for. What it says is of no account: each dry run gets its page's instead. */
const ASKABLE = {
  scope: { kind: "all-listings" },
  excludedListingIds: [],
  rules: [
    {
      conditions: [],
      directive: {
        currencyCode: "USD",
        anchorChain: [{ source: "market-estimate" }],
        offset: { mode: "absolute", amount: "0.00" },
        floor: { mode: "absolute", amount: "5.00" },
        ceiling: null,
        tolerance: { mode: "absolute", amount: "0.25" },
        rounding: { mode: "none" },
        maxMovePercent: null,
        terminal: { kind: "hold" },
      },
    },
  ],
  maxChangesPerDay: 100,
} as unknown as RepricingDryRunBody;

/** What the dry runs of the pages have to reach for their comparison to mean something. */
const outcomes = [
  "run completed",
  "run failed",
  "changed",
  "skipped",
  "pause-requested",
  "notify-only",
  "reason within-tolerance",
  "reason terminal-hold",
  "reason currency-input-incomplete-or-mismatched",
  "reason hopeless-forecast-hold",
  "market seller-tcgplayer",
  "market chase-sets-baseline",
  "modeled",
  "modeled interpolated",
  "modeled lower-bound",
  "modeled upper-bound",
  "modeled no-curve",
  "modeled stale-curve",
  "modeled no-currency",
  "modeled currency-mismatch",
  "modeled supply-unavailable",
  "risk none",
  "risk slow",
  "risk hopeless",
  "risk unknown",
  "economics resolved",
  "economics inventory-item-missing",
];

type Row = Readonly<Record<string, unknown>>;

const read = async (db: PgQueryable, sql: string) => (await db.query<Row>(sql)).rows;

/** All that the dry runs of a page left, but for when and at which attempt. */
const left = async (db: PgQueryable) => ({
  runs: await read(
    db,
    `SELECT dry_run_id, status, completed_at IS NULL AS unfinished, summary::text, health::text, cursor::text
     FROM pricing_repricing_dry_runs ORDER BY dry_run_id`,
  ),
  jobs: await read(
    db,
    `SELECT job_id, status, progress::text, result::text, error_message
     FROM pricing_repricing_dry_run_jobs ORDER BY job_id`,
  ),
  traces: await read(
    db,
    `SELECT to_jsonb(item)::text AS trace
     FROM pricing_repricing_dry_run_traces AS item ORDER BY dry_run_id, listing_id COLLATE "C"`,
  ),
});

function* reached({ runs, traces }: Awaited<ReturnType<typeof left>>): Generator<string> {
  for (const { status } of runs) yield `run ${status as string}`;
  for (const row of traces) {
    const { trace, health } = JSON.parse(row.trace as string) as Record<"trace" | "health", Record<string, unknown>>;
    yield trace.outcome as string;
    if (trace.skipReason) yield `reason ${trace.skipReason as string}`;
    if (trace.marketSource) yield `market ${trace.marketSource as string}`;
    const modeled = health.modeled as Row | null;
    yield modeled ? "modeled" : `modeled ${health.modeledReason as string}`;
    if (!modeled) continue;
    yield `modeled ${modeled.forecastStatus as string}`;
    yield `risk ${health.risk as string}`;
    yield `economics ${health.economics ? "resolved" : (health.economicsReason as string)}`;
  }
}

/** A page with the policies of its time. Most of its Demand Curves name the one they were built by. */
async function store(
  { tables, links, policies, policy }: MarketPage,
  seed: number,
  sides: readonly PgQueryable[],
  inventory: PgQueryable,
): Promise<void> {
  const documents = Object.entries({
    "repricing-engine": policy,
    "demand-curve": policies.demandCurve,
    "market-estimate": policies.marketEstimate,
    "market-stat-hygiene": policies.statHygiene,
    "provider-observation": policies.providerObservation,
  }).map(([key, value]) => ({
    document_id: `pol_${key}`,
    policy_key: `pricing.${key}`,
    context_name: "pricing",
    schema_summary: "",
    status: "active",
    value,
    effective_from: SINCE,
    created_at: SINCE,
    updated_at: SINCE,
  }));
  const built = (row: Row) => ({ ...row, policy_revision_id: `pol_demand-curve:${SINCE}` });
  for (const db of sides) {
    for (const table of [...jobTables].reverse()) await db.query(`DELETE FROM ${table}`);
    for (const table of roundTables)
      if (table !== "pricing_repricing_policy_assignments") await db.query(`DELETE FROM ${table}`);
    for (const [table, rows] of Object.entries(tables))
      await addRows(db, table, table === "pricing_demand_curve_versions" && seed % 5 > 0 ? rows.map(built) : rows);
    await addRows(db, "platform_policy_documents", documents);
  }
  await inventory.query("DELETE FROM inventory_channel_sku_links");
  await addRows(inventory, "inventory_channel_sku_links", links);
}

it.skipIf(!fixture)(
  "tries a policy of each seller of stored pages natively as the TypeScript does",
  { timeout: 1_800_000 },
  async () => {
    const own = pricingLogins([...roundTables, ...jobTables]);
    const [runs, jobs, events, traces] = jobTables;
    await withNativeExample(
      fixture!,
      {
        ...own,
        pricing: {
          ...own.pricing,
          grants: [...own.pricing.grants, `UPDATE ON ${runs}, ${jobs}`, `INSERT ON ${events}, ${traces}`],
        },
        inventory: {
          create: (db) => bootstrapContextDatabase(inventoryModule, db),
          grants: ["SELECT ON inventory_channel_sku_links"],
        },
        // The TypeScript has a copy of Pricing's of its own.
        incumbent: { create: own.pricing.create, grants: [] },
      },
      async ({ pricing, incumbent, inventory, "commercial-terms": terms }, ask) => {
        const stock = inventoryModule.createServices(inventory, {});
        /** The TypeScript's services, which have read no policy yet. They keep those they read for a while. */
        const services = () =>
          pricingModule.createServices(createProjectionAwarePool(incumbent), {
            commercialTermsResolver: createCommercialTermsResolver({ db: terms }),
            channelConnectionIdentityReader: { resolve: async () => null },
            sellerMarketNames: createInventoryChannelSkuNameReader(() => stock),
          }).repricingEngine;

        /** Asks for a dry run as of the page's time. Nobody could ask for some of the pages' policies. */
        const enqueue = async (seller: string, replacingPolicyId: string, at: string, body: Row) => {
          const run = await services().enqueueDryRun({ sellerAccountId: seller, replacingPolicyId, body: ASKABLE }, {
            tenantId: "tnt_parity",
            audit: { performedByUserId: "usr_asker", forAccountId: seller },
          } as EventStoreContext);
          await incumbent.query(
            `UPDATE ${runs} SET requested_at = $2::timestamptz, body = body || $3::text::jsonb WHERE dry_run_id = $1`,
            [run!.dryRunId, at, JSON.stringify(body)],
          );
        };
        const seen = new Map<string, number>();
        await storeTerms(terms);
        for (const db of [pricing, incumbent]) await addRows(db, "pricing_external_market_captures", [providerCapture]);
        for (let seed = firstSeed; seed < firstSeed + pages; seed++) {
          const page = marketPage(seed);
          await store(page, seed, [pricing, incumbent], inventory);
          const active = page.tables.pricing_repricing_policies!.filter((row) => row.status === "active");
          for (const seller of new Set(active.map((row) => row.seller_account_id as string))) {
            const theirs = active.filter((row) => row.seller_account_id === seller);
            const { policy_id, rules } = theirs[seed % theirs.length]!;
            const listingIds = [...new Set(theirs.flatMap((row) => row.scope_listing_ids as string[]))];
            await enqueue(seller, policy_id as string, page.capturedAt, {
              scope: seed % 3 === 0 ? { kind: "all-listings" } : { kind: "listing-set", listingIds },
              rules: typeof rules === "string" ? (JSON.parse(rules) as unknown) : rules,
            });
          }
          for (const table of [runs, jobs, events])
            await pricing.query(`INSERT INTO ${table} SELECT * FROM ${database}_incumbent.${table}`);

          for (let passes = 0, answer: unknown = "ran"; answer !== "idle"; passes++) {
            answer = await ask("pass");
            expect(["ran", "idle"], `The page of seed ${seed}`).toContain(answer);
            expect(passes).toBeLessThan(50);
          }
          // It throws what fails a dry run.
          const claim = { claimOwnerId: "incumbent", claimTtlMs: 30_000 };
          const repricingEngine = services();
          const turn = () => repricingEngine.processNextDryRunJob(claim).catch(() => 1);
          while ((await turn()) > 0) continue;

          const answer = await left(incumbent);
          expect(await left(pricing), `The page of seed ${seed}`).toEqual(answer);
          for (const outcome of reached(answer)) seen.set(outcome, (seen.get(outcome) ?? 0) + 1);
        }
        console.info("reached", JSON.stringify(Object.fromEntries([...seen].sort())));
        if (pages >= ENOUGH_PAGES) expect(outcomes.filter((outcome) => !seen.has(outcome))).toEqual([]);
      },
    );
  },
);
