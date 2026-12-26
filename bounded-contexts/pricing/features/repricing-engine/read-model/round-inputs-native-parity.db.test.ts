import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { createCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "@chase-sets/inventory";
import { createInventoryChannelSkuNameReader } from "@chase-sets/inventory/server";
import { expect, it, vi } from "vitest";
import {
  addRows,
  databaseFixture,
  pricingLogins,
  termsTables,
  withNativeExample,
} from "../../../tests/native-database-parity";
import { every } from "../../../tests/native-parity";
import { createEconomicsServices } from "../../economics/api/services";
import type { EconomicsResolution } from "../../economics/domain/resolution";
import type { DemandCurveWithPoints } from "../../market-estimates/read-model/demand-curve-queries";
import type { ShippingThresholdTrace } from "../../repricing-policies/domain/guardrails/shipping-threshold-snap";
import type { RepricingListingEvaluation } from "../domain/evaluate";
import { planRepricingRound, readsDemandCurve } from "../domain/round";
import { iso, sellers } from "../tests/round-rows";
import { marketPage, providerCapture, sharedVariants, type MarketPage } from "../tests/seller-market-rows";
import { loadRepricingRoundInputsPage, type RepricingRoundInputs, type RepricingRoundListing } from "./queries";
import type { SellerMarketSource } from "./seller-market-curve";
import type { OwnMarketNamesReader } from "./seller-market-names";

/** The listings of a page that cannot be matched to a rule. Neither side plans the rounds of their policies. */
const unmatched = vi.hoisted(() => new Set<string>());
vi.mock("../domain/round", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../domain/round")>();
  const requiresGoalEconomics: typeof actual.requiresGoalEconomics = (round, listing, ...capture) => {
    try {
      return actual.requiresGoalEconomics(round, listing, ...capture);
    } catch {
      unmatched.add(listing.listingId);
      return false;
    }
  };
  return { ...actual, requiresGoalEconomics };
});

/** The loader's `pricing_repricing_round_inputs_parity` example and the database it reads. */
const fixture = databaseFixture("pricing_round_inputs_parity", "PRICING_ROUND_INPUTS_DATABASE_PARITY");
/** As many pages as reach every outcome. Fewer replay some of them: page n is drawn from the first seed plus n. */
const ENOUGH_PAGES = 300;
const firstSeed = Number(process.env.PRICING_ROUND_INPUTS_DATABASE_PARITY_SEED ?? 1);
const pages = Number(process.env.PRICING_ROUND_INPUTS_DATABASE_PARITY_PAGES ?? ENOUGH_PAGES);
/** What a page says for an anchor, a supply status or a postage fact of a kind that nobody knows. */
const UNKNOWN = "unknown";

/** What the loader and the Economics it asks for read, the last of which no page fills. */
const pricingTables = [
  "platform_policy_documents",
  "event_subscription_checkpoints",
  "event_store_events",
  "pricing_catalog_item_inputs",
  "pricing_demand_curve_points",
  "pricing_demand_curve_versions",
  "pricing_external_weekly_sale_buckets",
  "pricing_inventory_acquisition_lots",
  "pricing_inventory_item_inputs",
  "pricing_market_listing_inputs",
  "pricing_market_price_estimates",
  "pricing_market_trades",
  "pricing_own_sale_observations",
  "pricing_repricing_policies",
  "pricing_repricing_policy_assignments",
  "pricing_seller_market_asks",
  "pricing_seller_market_captures",
  "pricing_seller_market_sales",
  "pricing_shipping_evidence",
];

type Row = Readonly<Record<string, unknown>>;
/** A round as JSON, in which the curves of its sellers' own markets are by the ids of their listings. */
type Inputs = Omit<RepricingRoundInputs, "sellerMarketCurves" | "sellerMarketSources"> &
  Readonly<{
    sellerMarketCurves?: Readonly<Record<string, DemandCurveWithPoints>>;
    sellerMarketSources?: Readonly<Record<string, SellerMarketSource>>;
  }>;
/** A policy that the native loader leaves out of a round, and why. */
type Withheld = Readonly<{
  policyId: string;
  sellerAccountId: string;
  code: string;
  listingIds: readonly string[];
}>;
/** A round of a page without the policies it leaves out, and its plan or why it has none. */
type Planned = Readonly<{ inputs: Inputs; withheld: readonly Withheld[] }> &
  (Readonly<{ evaluations: readonly RepricingListingEvaluation[] }> | Readonly<{ thrown: string }>);
type Answer = readonly Planned[] | Readonly<{ thrown: string }>;

/** The sellers of a round whose Economics it has. */
const priced = ({ listings }: Inputs): ReadonlySet<string> =>
  new Set(listings.filter((own) => own.economics?.availability === "resolved").map((own) => own.sellerAccountId));

/**
 * What the TypeScript loads a page as, and plans each round of it as, once the policies that the native loader leaves
 * out are left out here too.
 */
async function incumbent(
  { capturedAt, policy, products, policies }: MarketPage,
  pricing: PgTransactionalPool,
  terms: PgQueryable,
  sellerMarketNames: OwnMarketNamesReader,
): Promise<Answer> {
  const { readStreamInTransaction } = createPostgresEventStore({ pool: pricing });
  const { resolveInTransaction } = createEconomicsServices({
    eventStore: {} as never,
    db: pricing,
    policies: {} as never,
    commercialTermsResolver: createCommercialTermsResolver({ db: terms }),
    channelConnectionIdentityReader: { resolve: async () => null },
  });
  /** Why a listing has no Economics to be planned with, by its stock. */
  const unresolved = new Map<string, string>();
  unmatched.clear();
  const economics: Parameters<typeof loadRepricingRoundInputsPage>[1]["economics"] = {
    resolve: async (request) => {
      const resolution = await withPgTransaction(pricing, (db) =>
        resolveInTransaction({ db, readStream: (input) => readStreamInTransaction(db, input) }, request),
      ).catch(() => null);
      const { rows } = await terms.query(
        "SELECT account_id FROM commercial_terms_account_pages WHERE account_id = $1",
        [request.accountId],
      );
      if (resolution && rows.length > 0) return resolution;
      unresolved.set(request.inventoryItemId!, resolution ? "account-terms" : "policy-not-yet-effective");
      return { kind: "unavailable", facts: {} } as EconomicsResolution;
    },
  };
  const planned = (round: RepricingRoundInputs) => {
    const unread = round.demandCurve?.points.some((own) => (own.supplyStatus as string) === UNKNOWN);
    const unknown = ({ directive }: RepricingRoundListing["rules"][number]) =>
      directive.anchorChain.some((own) => (own.source as string) === UNKNOWN);
    /** What a listing can be refused for, in the order the native loader finds out. */
    const refusals: readonly ((listing: RepricingRoundListing) => string | false | undefined)[] = [
      ({ rules }) => rules.some(unknown) && "rules",
      ({ rules }) => unread && readsDemandCurve(rules) && "demand-curve",
      ({ listingId }) => unmatched.has(listingId) && "match",
      ({ inventoryItemId }) => unresolved.get(inventoryItemId!),
    ];
    const policyIds = [...new Set(round.listings.map((listing) => listing.policyId))];
    const withheld = policyIds.flatMap((policyId): Withheld[] => {
      const own = round.listings.filter((listing) => listing.policyId === policyId);
      const code = refusals.flatMap((refusal) => own.map(refusal)).find((found) => found);
      if (!code) return [];
      const listingIds = own.map((listing) => listing.listingId);
      return [{ policyId, sellerAccountId: own[0]!.sellerAccountId, code, listingIds }];
    });
    // It leaves out what it cannot read before it looks at the rest.
    withheld.sort((one, other) => Number(other.code === "rules") - Number(one.code === "rules"));
    const listings = round.listings.filter((listing) => !withheld.some((own) => own.policyId === listing.policyId));
    const inputs = { ...round, listings, demandCurve: unread ? null : round.demandCurve };
    try {
      return { inputs, withheld, evaluations: planRepricingRound(inputs, capturedAt, policy) };
    } catch (error) {
      return { inputs, withheld, thrown: (error as Error).message };
    }
  };
  const answer = await loadRepricingRoundInputsPage(pricing, {
    products,
    capturedAt,
    policy,
    economics,
    sellerMarketPolicies: policies,
    sellerMarketNames,
  }).then(
    (rounds) => [...rounds.values()].map(planned),
    (error: Error) => ({ thrown: error.message }),
  );
  const plain = (_: string, value: unknown): unknown => (value instanceof Map ? Object.fromEntries(value) : value);
  return JSON.parse(JSON.stringify(answer, plain)) as Answer;
}

/** What the stored pages have to reach for their comparison to mean something. */
const outcomes = [
  "withheld for policy-not-yet-effective",
  "withheld for policy-not-yet-effective beside others",
  "withheld for match",
  "round thrown",
  "no listing",
  "listing active",
  "listing paused",
  "cost known",
  "cost unknown",
  "ask hard",
  "ask derived",
  "estimate",
  "recent sales",
  "sale of unknown currency",
  "curve",
  "curve absent",
  "curve not read",
  "private curve absent",
  "private curve by a shared name",
  "private curve by a SKU",
  "private curve from history-window",
  "private curve from sales-cap",
  "private supply observed",
  "private supply truncated",
  "private ladder sibling-market-ratio",
  "private ladder neutral-condition-fallback",
  "private price of another condition",
  "own sales excluded",
  "economics not needed",
  "economics resolved",
  "economics inventory-item-missing",
  "baskets absent",
  "baskets",
  "baskets observed",
  "baskets not observed",
  ...every<RepricingListingEvaluation["action"]>("action", {
    "update-price": true,
    hold: true,
    pause: true,
    "notify-only": true,
    "no-reprice": true,
  }),
  ...every<ShippingThresholdTrace["reason"]>("snap for", {
    "higher-net": true,
    "no-improvement": true,
    "insufficient-samples": true,
    "forecast-unavailable": true,
    "economics-unavailable": true,
    "hard-limit": true,
  }),
];

function* reached(rounds: readonly Planned[]): Generator<string> {
  for (const planned of rounds) {
    const { listings, competingAsks, marketEstimate, recentSales, demandCurve } = planned.inputs;
    const { sellerMarketCurves, sellerMarketSources } = planned.inputs;
    for (const { code } of planned.withheld) yield `withheld for ${code}${listings.length > 0 ? " beside others" : ""}`;
    if (listings.length === 0 && planned.withheld.length === 0) yield "no listing";
    if (marketEstimate) yield "estimate";
    if (recentSales.length > 0) yield "recent sales";
    if (recentSales.some((sale) => sale.currencyCode === null)) yield "sale of unknown currency";
    yield* competingAsks.map((ask) => `ask ${ask.pricingMode}`);
    for (const listing of listings) {
      yield `listing ${listing.listingStatus}`;
      yield listing.costBasisAmount === null ? "cost unknown" : "cost known";
      if (demandCurve) yield "curve";
      else yield readsDemandCurve(listing.rules) ? "curve absent" : "curve not read";
      const own = sellerMarketCurves?.[listing.listingId];
      if (own) {
        yield `private curve by a ${sharedVariants.includes(own.providerVariant) ? "shared name" : "SKU"}`;
        yield `private curve from ${own.exposureStartReason}`;
        yield `private supply ${own.supplyStatus}`;
        yield `private ladder ${own.ladderMethod}`;
        if (own.anchorCondition !== null) yield "private price of another condition";
        if (sellerMarketSources![listing.listingId]!.ownSalesExcluded > 0) yield "own sales excluded";
      } else if (readsDemandCurve(listing.rules)) yield "private curve absent";
      const { economics, shippingBaskets } = listing;
      yield `economics ${economics ? (economics.reason ?? economics.availability) : "not needed"}`;
      if (shippingBaskets === null) yield "baskets absent";
      if (!shippingBaskets) continue;
      yield "baskets";
      const { observations } = shippingBaskets;
      if (observations) yield observations.length > 0 ? "baskets observed" : "baskets not observed";
    }
    if ("thrown" in planned) {
      yield "round thrown";
      continue;
    }
    for (const { action, shippingThresholdSnap } of planned.evaluations) {
      yield `action ${action}`;
      if (shippingThresholdSnap) yield `snap for ${shippingThresholdSnap.reason}`;
    }
  }
}

/** Every seller a page can have, on one fee schedule. */
async function storeTerms(terms: PgQueryable): Promise<void> {
  const from = "2025-01-01T00:00:00Z";
  for (const table of termsTables) await terms.query(`DELETE FROM ${table}`);
  await addRows(
    terms,
    "commercial_terms_account_pages",
    sellers.map((account_id) => ({
      account_id,
      name: "Seller",
      display_name: "Seller",
      account_type: "business",
      status: "active",
      updated_at: from,
    })),
  );
  await addRows(terms, "platform_policy_documents", [
    {
      document_id: "ctp_schedule",
      policy_key: "commercial-terms.marketplace-sales-fee-schedule",
      status: "active",
      context_name: "round-parity",
      schema_summary: "",
      value: {
        marketplaceSalesFeePercentageBps: 990,
        marketplaceSalesFeeFixedAmount: "0.00",
        marketplaceSalesFeeCapAmount: "40.00",
        shippingAllowancePercentageBps: 500,
      },
      effective_from: from,
      effective_until: null,
      created_at: from,
      updated_at: from,
      stream_version: 1,
    },
  ]);
}

async function store({ tables, links }: MarketPage, pricing: PgQueryable, inventory: PgQueryable): Promise<void> {
  for (const table of pricingTables)
    if (table !== "pricing_repricing_policy_assignments") await pricing.query(`DELETE FROM ${table}`);
  for (const [table, rows] of Object.entries(tables)) await addRows(pricing, table, rows);
  await inventory.query("DELETE FROM inventory_channel_sku_links");
  await addRows(inventory, "inventory_channel_sku_links", links);
}

it.skipIf(!fixture)(
  "loads and plans the rounds of stored pages natively as the TypeScript does",
  { timeout: 1_800_000 },
  async () => {
    await withNativeExample(
      fixture!,
      {
        ...pricingLogins(pricingTables),
        inventory: {
          create: (db) => bootstrapContextDatabase(inventoryModule, db),
          grants: ["SELECT ON inventory_channel_sku_links"],
        },
      },
      async ({ pricing, "commercial-terms": terms, inventory }, ask) => {
        const services = inventoryModule.createServices(inventory, {});
        const names = createInventoryChannelSkuNameReader(() => services);
        /** What the native loader makes of a page, from the rows the tables hold now. */
        const native = ({ capturedAt, policy, products, policies }: MarketPage) =>
          ask({ capturedAt, policy, products, private: policies });
        /** What each runtime makes of a page, from the rows the tables hold now. */
        const answers = async (page: MarketPage) => ({
          native: await native(page),
          incumbent: await incumbent(page, pricing, terms, names),
        });
        const stored = async (page: MarketPage) => {
          await store(page, pricing, inventory);
          return answers(page);
        };
        /** The rounds that both runtimes load of a page. */
        const agreed = async (page: MarketPage, name: string) => {
          const { native: own, incumbent: theirs } = await stored(page);
          expect(own, name).toEqual(theirs);
          if ("thrown" in theirs) throw new Error(`${name}: ${theirs.thrown}`);
          return theirs;
        };

        /** The last page to reach each outcome. */
        const last = new Map<string, MarketPage>();
        /** A page that reads all a page can, for two sellers of a product, and one whose curves need no Economics. */
        let full: MarketPage | undefined;
        let free: MarketPage | undefined;
        await storeTerms(terms);
        await addRows(pricing, "pricing_external_market_captures", [providerCapture]);
        for (let seed = firstSeed; seed < firstSeed + pages; seed++) {
          const page = marketPage(seed);
          const rounds = await agreed(page, `The page of seed ${seed}`);
          const own = new Set(reached(rounds));
          for (const outcome of own) last.set(outcome, page);
          if (!own.has("curve")) continue;
          if (own.has("baskets observed") && rounds.some(({ inputs }) => priced(inputs).size > 1)) full = page;
          const economics = [...own].filter((outcome) => outcome.startsWith("economics "));
          if (economics.join() === "economics not needed") free = page;
        }
        if (pages < ENOUGH_PAGES) return;
        expect(outcomes.filter((outcome) => !last.has(outcome))).toEqual([]);

        const { products } = full!;
        expect(await answers({ ...full!, products: Array<(typeof products)[0]>(501).fill(products[0]!) })).toEqual({
          native: "State",
          incumbent: { thrown: "Repricing pages cannot exceed 500 products." },
        });

        const changed = (table: string, change: (row: Row) => Row, page = full!): MarketPage => ({
          ...page,
          tables: { ...page.tables, [table]: page.tables[table]!.map(change) },
        });
        // A curve that is never stale counts as one that says no time, which is stale.
        const until = (fresh_until: string | null) =>
          changed("pricing_demand_curve_versions", (row) => ({ ...row, fresh_until }));
        expect(await stored(until("infinity"))).toEqual({
          native: await agreed(until(null), "A page of undated curves"),
          incumbent: { thrown: "Repricing round could not read its Demand Curves." },
        });
        // An order with a postage fact of an unknown kind is not observed.
        const counted = (kind: string) =>
          changed("pricing_shipping_evidence", (row) => {
            const fact = row.fact as Row;
            return fact.kind === "count" ? { ...row, fact: { ...fact, kind } } : row;
          });
        const unobserved = await agreed(counted("excluded"), "A page of excluded orders");
        const uncounted = await stored(counted(UNKNOWN));
        expect(uncounted.native).toEqual(unobserved);
        expect(uncounted.incumbent).not.toEqual(unobserved);

        // An unknown anchor leaves out the policy whose rule has it, and an unknown supply those that read its curve.
        const pair = (await agreed(full!, "A page of two sellers")).find(({ inputs }) => priced(inputs).size > 1)!;
        const [seller, rival] = priced(pair.inputs);
        const { listingId, policyId, rules } = pair.inputs.listings.find((own) => own.sellerAccountId === seller)!;
        const directive = { ...rules[0]!.directive, anchorChain: [{ source: UNKNOWN }], guardrails: [] };
        const unanchored = changed("pricing_repricing_policies", (row) =>
          row.policy_id === policyId ? { ...row, rules: [{ conditions: [], directive }] } : row,
        );
        expect([...reached(await agreed(unanchored, "A page with an unknown anchor"))]).toContain(
          "withheld for rules beside others",
        );
        const unsupplied = changed("pricing_demand_curve_points", (row) => ({ ...row, supply_status: UNKNOWN }));
        expect([...reached(await agreed(unsupplied, "A page of unknown supply"))].join()).toContain(
          "withheld for demand-curve",
        );
        // Asks that are no amount leave out the policies they compete with, and not one of their own seller's.
        const listed = full!.tables.pricing_market_listing_inputs!;
        const beside = listed.find((row) => row.listing_id === listingId);
        const amiss = ["ask_one", "ask_two"].map((listing_id) => ({
          ...beside,
          listing_id,
          seller_account_id: rival,
          status: "active",
          price_amount: "-1.00",
          price_currency_code: "USD",
        }));
        const asked = {
          ...full!,
          tables: { ...full!.tables, pricing_market_listing_inputs: [...listed, ...amiss] },
        };
        expect([...reached(await agreed(asked, "A page of asks that are no amount"))]).toContain(
          "withheld for match beside others",
        );

        // A shared sale names its product from the moment it was seen.
        const byName = "private curve by a shared name";
        const shared = last.get(byName)!;
        const seen = (last_observed_at: string) =>
          changed(
            "pricing_external_weekly_sale_buckets",
            (row) => ((row.last_observed_at as string) > shared.capturedAt ? row : { ...row, last_observed_at }),
            shared,
          );
        const now = seen(shared.capturedAt);
        expect([...reached(await agreed(now, "A page of sales seen at its capture"))]).toContain(byName);
        const later = seen(iso(Date.parse(shared.capturedAt) + 1));
        expect([...reached(await agreed(later, "A page of sales seen after its capture"))]).not.toContain(byName);
        // A product sold in a condition that its policy does not order has no private curve.
        const matched = last.get("private curve by a SKU")!;
        const { policies } = matched;
        const unordered = { ...policies, demandCurve: { ...policies.demandCurve, conditionOrder: ["Unknown"] } };
        const uncurved = await agreed({ ...matched, policies: unordered }, "A page of unordered conditions");
        expect([...reached(uncurved)].join()).not.toContain("private curve by");
        await store(matched, pricing, inventory);
        await inventory.query("ALTER TABLE inventory_channel_sku_links RENAME TO gone");
        expect(await answers(matched)).toEqual({
          native: "Source",
          incumbent: { thrown: 'relation "inventory_channel_sku_links" does not exist' },
        });
        await inventory.query("ALTER TABLE gone RENAME TO inventory_channel_sku_links");

        // A seller whom Commercial Terms does not have yet waits alone.
        await terms.query("DELETE FROM commercial_terms_account_pages WHERE account_id = $1", [seller]);
        expect([...reached(await agreed(full!, "A page with a seller of unknown terms"))]).toContain(
          "withheld for account-terms beside others",
        );
        await terms.query("DELETE FROM commercial_terms_account_pages");
        const unpriced = await agreed(full!, "A page of sellers of unknown terms");
        expect(unpriced.flatMap(({ inputs }) => [...priced(inputs)])).toEqual([]);
        // The whole page waits where Commercial Terms cannot be read, but only when it asks for Economics.
        await terms.query("ALTER TABLE commercial_terms_account_pages RENAME TO gone");
        expect(await native(full!)).toBe("Source");
        await agreed(free!, "A page without Economics");
        await terms.query("ALTER TABLE gone RENAME TO commercial_terms_account_pages");
        await storeTerms(terms);
        await store(full!, pricing, inventory);
        await pricing.query("ALTER TABLE pricing_demand_curve_versions RENAME TO gone");
        expect(await answers(full!)).toEqual({
          native: "Database",
          incumbent: { thrown: "Repricing round could not read its Demand Curves." },
        });
        await pricing.query("ALTER TABLE gone RENAME TO pricing_demand_curve_versions");
        await agreed(full!, "A page after all of this");
      },
    );
  },
);
