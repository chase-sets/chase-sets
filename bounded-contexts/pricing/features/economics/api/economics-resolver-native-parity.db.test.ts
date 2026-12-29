import {
  createPostgresEventStore,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { expect, it } from "vitest";
import {
  addRows,
  databaseFixture,
  pricingLogins,
  termsTables,
  withNativeExample,
} from "../../../tests/native-database-parity";
import { economicsPolicy, ECONOMICS_LAUNCH_POLICY_VALUE } from "../domain/policy";
import { answerPage, outcomes, reached, type Answer } from "../tests/economics-answers";
import {
  agreementKey,
  generatePage,
  type Defect,
  type EconomicsPage,
  type GeneratedPage,
} from "../tests/economics-generator";

type Row = Readonly<Record<string, unknown>>;

/** The resolver's `pricing_economics_database_parity` example and the database it reads. */
const fixture = databaseFixture("pricing_economics_parity", "PRICING_ECONOMICS_DATABASE_PARITY");
const SOUND_PAGES = 120;
const PAGES_PER_DEFECT = 3;
const DAY = 86_400_000;
const EPOCH = "1970-01-01T00:00:00Z";

/** Defects of a page that stored rows cannot have, or that show differently once they are stored. */
const unstored: readonly Defect[] = [
  "checkpoint-position",
  "lot-quantity",
  "stock-version",
  "account-missing",
  "lot-time",
];

const pricingTables = [
  "platform_policy_documents",
  "event_subscription_checkpoints",
  "pricing_inventory_item_inputs",
  "pricing_inventory_acquisition_lots",
  "pricing_market_trades",
  "event_store_events",
  "event_store_streams",
];

const iso = (ms: number) => new Date(ms).toISOString();

/** The page's rows, and beside them a row that each condition of a read has to leave out. */
async function store({ at, evidence }: EconomicsPage, pricing: PgQueryable, terms: PgQueryable): Promise<void> {
  for (const table of pricingTables) await pricing.query(`DELETE FROM ${table}`);
  for (const table of termsTables) await terms.query(`DELETE FROM ${table}`);
  const now = Date.parse(at) || Date.parse("2026-12-01T00:00:00Z");
  const document = (policy_key: string, own: Row): Row => ({
    policy_key,
    status: "active",
    context_name: "economics-parity",
    schema_summary: "",
    effective_from: iso(now - DAY),
    effective_until: null,
    created_at: EPOCH,
    updated_at: EPOCH,
    stream_version: 1,
    ...own,
    // The value of a document that is never in force.
    value: own.value ?? "unread",
  });

  const inForce = evidence.documents.find(
    ({ effective_from, effective_until }) =>
      Date.parse(String(effective_from)) <= now &&
      (effective_until === null || now < Date.parse(String(effective_until))),
  );
  const other = { ...ECONOMICS_LAUNCH_POLICY_VALUE, defaultTurnaroundDays: 77 };
  await addRows(
    pricing,
    "platform_policy_documents",
    [
      ...evidence.documents.map((own) => ({ updated_at: iso(now), ...own })),
      { document_id: "draft", status: "draft", value: other },
      { document_id: "since-ever", effective_from: "-infinity", value: other },
      { document_id: "for-ever", effective_until: "infinity", value: other },
      // One of two from the same time is the later written, or bears the later id.
      ...(inForce
        ? [
            { ...inForce, document_id: "written-before", updated_at: iso(now - 1), value: other },
            { ...inForce, document_id: "", updated_at: iso(now), value: other },
          ]
        : []),
    ].map((own) => document(economicsPolicy.policyKey, own)),
  );
  await addRows(pricing, "platform_policy_documents", [
    document("pricing.other", { document_id: "other", value: other }),
  ]);

  const checkpoint = (checkpoint_key: string, last_global_position: number, updated_at: string): Row => ({
    checkpoint_key,
    projection_name: checkpoint_key,
    source_context_name: "economics-parity",
    subscription_version: 1,
    last_global_position,
    updated_at,
  });
  await addRows(pricing, "event_subscription_checkpoints", [
    ...Object.entries(evidence.checkpoints).map(([key, [position, updatedAt]]) => checkpoint(key, position, updatedAt)),
    ...["pricing-inventory-input-projection:inventory:v3", "pricing-market-trades-projection:ordering:v3"].map((key) =>
      checkpoint(key, 7, iso(now + 1)),
    ),
  ]);

  const items = Object.keys(evidence.stock);
  const accounts = Object.keys(evidence.acquisitions);
  await addRows(pricing, "pricing_inventory_item_inputs", [
    ...Object.values(evidence.stock).map((own) => ({ product_id: "prod_0", ...own })),
    // The items a page leaves out are sold out here, or changed since.
    ...accounts.flatMap((seller_account_id, index) =>
      [0, 1, 2].map((item) => ({
        item_id: `itm_${index}_${item}`,
        seller_account_id,
        catalog_catalog_item_id: `cat_${item}`,
        product_id: "prod_0",
        total_quantity: item === 1 ? 1 : 0,
        acquisition_cost_amount: "1.00",
        acquisition_cost_currency_code: "USD",
        updated_at: item === 1 ? iso(now + 1) : EPOCH,
        last_stream_version: 1,
      })),
    ),
  ]);

  const windowDays = ((inForce?.value ?? ECONOMICS_LAUNCH_POLICY_VALUE) as typeof ECONOMICS_LAUNCH_POLICY_VALUE)
    .observationWindowDays;
  const since = now - windowDays * DAY;
  const [inventory_item_id = "itm_0_0"] = items;
  const lot = (own: Row, index: number): Row => ({
    account_id: accounts[0],
    inventory_item_id,
    event_stream_version: index + 1,
    quantity: 1,
    occurrence_kind: "occurred",
    acquired_at: iso(now),
    occurrence_source: "seller-supplied",
    last_source_event_id: `lot_${index}`,
    last_source_event_recorded_at: EPOCH,
    ...own,
  });
  await addRows(pricing, "pricing_inventory_acquisition_lots", [
    ...accounts
      .flatMap((account_id) => evidence.acquisitions[account_id]!.map((own) => ({ ...own, account_id })))
      .map(lot),
    ...[
      { acquired_at: iso(since) },
      { acquired_at: iso(since - 1) },
      { acquired_at: iso(now + 1) },
      { last_source_event_recorded_at: iso(now + 1) },
      { account_id: "acc_other" },
      { occurrence_kind: "unknown", acquired_at: null, occurrence_source: null },
    ].map((own, index) => lot(own, 1_000 + index)),
  ]);

  const sale = (own: Row): Row => ({
    order_id: "ord_decoy",
    inventory_item_id,
    seller_account_id: accounts[0],
    buyer_account_id: "acc_buyer",
    catalog_catalog_item_id: "cat_0",
    product_id: "prod_0",
    unit_price_amount: "1.00",
    quantity: 1,
    sale_channel: "listing",
    sold_at: iso(now),
    verified: false,
    excluded: false,
    updated_at: EPOCH,
    ...own,
  });
  await addRows(pricing, "pricing_market_trades", [
    ...accounts.flatMap((seller_account_id) =>
      evidence.sales[seller_account_id]!.map((own) => sale({ ...own, seller_account_id })),
    ),
    ...[
      { sold_at: iso(since) },
      { sold_at: iso(since - 1) },
      { sold_at: iso(now + 1) },
      { sold_at: null },
      { excluded: true, exclusion_reason: "refunded" },
      { seller_account_id: "acc_other" },
    ].map((own, index) => sale({ line_id: `line_${index}`, ...own })),
  ]);

  const streams = Object.entries(evidence.overrides);
  await addRows(
    pricing,
    "event_store_streams",
    streams.map(([stream_id, events]) => ({ stream_id, current_version: events.length, updated_at: EPOCH })),
  );
  await addRows(
    pricing,
    "event_store_events",
    streams
      .flatMap(([stream_id, events]) =>
        events.map(([event_type, payload], index) => ({ stream_id, stream_version: index + 1, event_type, payload })),
      )
      .map((own, index) => ({
        global_position: index + 1,
        event_id: `evt_${index}`,
        tenant_id: "tnt_parity",
        stream_context_name: "pricing",
        stream_category: "economics-overrides",
        metadata: {},
        occurred_at: EPOCH,
        recorded_at: EPOCH,
        performed_by_user_id: "usr_parity",
        for_account_id: "acc_parity",
        ...own,
      })),
  );

  await addRows(
    terms,
    "commercial_terms_account_pages",
    Object.entries(evidence.accounts).map(([account_id, own]) => ({
      account_id,
      name: "Seller",
      display_name: "Seller",
      updated_at: EPOCH,
      ...own,
    })),
  );
  const fee = (own: Row): Row => ({
    marketplaceSalesFeePercentageBps: own.marketplace_sales_fee_percentage_bps,
    marketplaceSalesFeeFixedAmount: own.marketplace_sales_fee_fixed_amount,
    marketplaceSalesFeeCapAmount: own.marketplace_sales_fee_cap_amount,
    shippingAllowancePercentageBps: own.shipping_allowance_percentage_bps,
  });
  // Two in force are refused, so none of the others may count: the last to end does so as the page's time begins.
  await addRows(
    terms,
    "platform_policy_documents",
    Object.entries(evidence.rates).flatMap(([policyKey, rates]) =>
      [
        ...rates.map((own, index) => ({
          document_id: own.document_id,
          value: fee(own),
          ...(index % 2 === 0
            ? { effective_from: iso(now) }
            : { effective_from: iso(now - DAY), effective_until: iso(now + 1) }),
        })),
        { document_id: `draft ${policyKey}`, status: "draft" },
        { document_id: `over ${policyKey}`, effective_until: iso(now) },
        { document_id: `later ${policyKey}`, effective_from: iso(now + 1) },
      ].map((own) => document(policyKey, own)),
    ),
  );
}

/** Pages that nothing is wrong with, and some of each defect the tables can hold. Their times are whole milliseconds. */
function* drawPages(): Generator<Readonly<{ seed: number; drawn: GeneratedPage }>> {
  const left = new Map<Defect | null, number>([[null, SOUND_PAGES]]);
  for (const outcome of outcomes) {
    const defect = outcome.startsWith("defect ") ? (outcome.slice("defect ".length) as Defect) : null;
    if (defect && !unstored.includes(defect)) left.set(defect, PAGES_PER_DEFECT);
  }
  for (let seed = 1; left.size > 0; seed++) {
    const { defect, page } = generatePage(seed);
    const wanted = left.get(defect);
    if (!wanted) continue;
    if (wanted === 1) left.delete(defect);
    else left.set(defect, wanted - 1);
    yield { seed, drawn: { defect, page: { ...page, at: page.at.replace(/(\.\d{3})\d+/, "$1") } } };
  }
}

async function incumbent(
  drawn: GeneratedPage,
  pricing: PgTransactionalPool,
  terms: PgQueryable,
): Promise<readonly Answer[]> {
  const { readStreamInTransaction } = createPostgresEventStore({ pool: pricing });
  const answers = await withPgTransaction(pricing, (db) =>
    answerPage(drawn, { db, readStream: (input) => readStreamInTransaction(db, input) }, terms),
  );
  return JSON.parse(JSON.stringify(answers)) as readonly Answer[];
}

it.skipIf(!fixture)(
  "resolves the Economics of stored pages natively as the TypeScript does",
  { timeout: 900_000 },
  async () => {
    const logins = pricingLogins(pricingTables.filter((table) => table !== "event_store_streams"));
    await withNativeExample(fixture!, logins, async ({ pricing, "commercial-terms": terms }, ask) => {
      const native = ({ page: { at, requests } }: GeneratedPage) => ask({ at, requests });
      const seen = new Set<string>();
      /** A page of two sellers with nothing wrong, and the one of them who has an agreement of their own. */
      let sound: Readonly<{ drawn: GeneratedPage; agreed: string }> | undefined;
      for (const { seed, drawn } of drawPages()) {
        await store(drawn.page, pricing, terms);
        const expected = await incumbent(drawn, pricing, terms);
        expect(await native(drawn), `The page of seed ${seed}`).toEqual(expected);
        for (const outcome of reached(expected, drawn)) seen.add(outcome);
        const { accounts, overrides, rates } = drawn.page.evidence;
        const sellers = Object.keys(accounts);
        const agreed = sellers.find((id) => rates[agreementKey(id)]?.length);
        const overridden = Object.values(overrides).some((events) => events.length > 1);
        if (!drawn.defect && sellers.length > 1 && agreed && overridden) sound = { drawn, agreed };
      }
      const missed = outcomes.filter(
        (outcome) => !seen.has(outcome) && !unstored.some((defect) => outcome === `defect ${defect}`),
      );
      expect(missed).toEqual([]);

      const { drawn, agreed } = sound!;
      const { page } = drawn;
      await store(page, pricing, terms);
      const answers = await incumbent(drawn, pricing, terms);
      /** The answers of the page, with the requests of some sellers refused. */
      const refused = (code: string, sellers = Object.keys(page.evidence.accounts)) =>
        answers.map((own, index) => (sellers.includes(page.requests[index]!.account_id) ? { refused: code } : own));
      /** What each runtime makes of a page once something is wrong with its rows, and that both answer it afterwards. */
      const once = async (db: PgQueryable, wrong: string, undo?: string) => {
        await db.query(wrong);
        const theirs = await incumbent({ defect: "no-terms", page }, pricing, terms).then(
          (own) => own.map((answer) => ("refused" in answer ? "refused" : answer.resolution.kind)),
          () => ["throws"],
        );
        const own = await native(drawn);
        if (undo) await db.query(undo);
        await store(page, pricing, terms);
        expect(await native(drawn)).toEqual(answers);
        return { native: own, incumbent: [...new Set(theirs)].sort().join() };
      };
      // An account without a row, or with a share that is no number, has its requests refused, and no other does.
      const noRow = "DELETE FROM commercial_terms_account_pages";
      expect(await once(terms, noRow)).toEqual({ native: refused("account-terms"), incumbent: "unavailable" });
      expect(await once(terms, `${noRow} WHERE account_id = '${agreed}'`)).toEqual({
        native: refused("account-terms", [agreed]),
        incumbent: "resolved,unavailable",
      });
      const noNumber = (share: string, stated = "x") =>
        `UPDATE platform_policy_documents SET value = '{"${share}":"${stated}"}'`;
      for (const share of ["marketplaceSalesFeePercentageBps", "shippingAllowancePercentageBps"])
        expect(await once(terms, `${noNumber(share)} WHERE policy_key = '${agreementKey(agreed)}'`)).toEqual({
          native: refused("fee-document", [agreed]),
          incumbent: "resolved,unavailable",
        });
      // One that no integer of PostgreSQL holds is no number either.
      for (const stated of ["x", "2147483648"])
        expect(await once(terms, noNumber("marketplaceSalesFeePercentageBps", stated))).toEqual({
          native: refused("fee-document"),
          incumbent: "unavailable",
        });
      // An account that does not sell has no terms, whatever its documents say.
      const closed = await once(
        terms,
        `UPDATE commercial_terms_account_pages SET status = 'suspended' WHERE account_id = '${agreed}';
          ${noNumber("marketplaceSalesFeePercentageBps")} WHERE policy_key = '${agreementKey(agreed)}'`,
      );
      expect(closed.incumbent).toBe("resolved,unavailable");
      expect(closed.native).toEqual(
        answers.map((own, index) =>
          page.requests[index]!.account_id === agreed
            ? expect.objectContaining({ resolution: expect.objectContaining({ kind: "unavailable" }) as unknown })
            : own,
        ),
      );
      // The page waits for a table that is not there.
      expect(
        await once(
          terms,
          "ALTER TABLE commercial_terms_account_pages RENAME TO gone",
          "ALTER TABLE gone RENAME TO commercial_terms_account_pages",
        ),
      ).toEqual({ native: "Source", incumbent: "unavailable" });
      // A history with a gap, and a database that refuses a read.
      expect(await once(pricing, "DELETE FROM event_store_events WHERE stream_version = 1")).toEqual({
        native: "Handler",
        incumbent: "throws",
      });
      expect(
        await once(
          pricing,
          "ALTER TABLE pricing_market_trades RENAME TO gone",
          "ALTER TABLE gone RENAME TO pricing_market_trades",
        ),
      ).toEqual({ native: "Database", incumbent: "throws" });
      await withPgTransaction(terms, async (db) => {
        await db.query("LOCK TABLE commercial_terms_account_pages IN ACCESS EXCLUSIVE MODE");
        const began = performance.now();
        expect(await native(drawn)).toBe("Source");
        // The lock is still held, so only the reader's own limit ended the wait.
        expect(performance.now() - began).toBeGreaterThan(3_900);
      });
      expect(await native(drawn)).toEqual(answers);
    });
  },
);
