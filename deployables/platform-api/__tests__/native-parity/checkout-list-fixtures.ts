import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { count, expected, post } from "./checkout-cart-changes";
import { append, type Fact } from "./checkout-cart-fixtures";
import { guests, ofList } from "./checkout-list-changes";
import { begin, inCheckout, keep, listing, offer } from "./checkout-review";
import type { CallerName } from "./callers";
import { sides } from "./databases";
import { course, kept, seedStreams, seller as ofAccount, streamOf } from "./fulfillment-histories";
import { card, cards, product, raw, type Row } from "./marketplace-words";
import { ago, day, hour } from "./times";

export const seller = "stranger";
export const payouts = "checkout_sell_payout_readiness_pages";
export const reviewed = "checkout.sell-list.review-planned";
export const prepared = "checkout.sell-list.handoff-prepared";

export type Readiness = Readonly<{
  snapshotId: string;
  sourceRevision: string;
  status: string;
  includedLineIds: readonly string[];
  sellerReadiness: Readonly<{ status: string; outcomes: readonly Readonly<{ reason: string }>[] }>;
}>;
export type Told = Readonly<{
  readiness: Readiness;
  error?: Readonly<{ code: string; reasons?: readonly string[] }>;
}>;

export const ask = (bench: Bench, body?: unknown, caller: CallerName = seller) =>
  post(bench, "/account/sell-list/readiness", body, caller);
export const ofGuest = (bench: Bench, owner: string, body?: unknown, caller?: CallerName) =>
  guests(bench, owner, "/readiness", body, caller);

let lines = 0;
let listed: (readonly [owner: string, line: string])[] = [];
/** Stores what happened to a list, on both sides. */
async function note(bench: Bench, owner: string, facts: readonly Fact[]) {
  for (const side of sides)
    await append(
      bench.databases.on(side, "checkout"),
      `checkout.sell-list-${owner}`,
      facts,
      await count(bench, ofList(owner), side),
    );
}
/** A line as the page of a list shows it, and as an event of the list told it. */
export async function put(bench: Bench, change: Row = {}, owner: string = accounts[seller], told: Row = {}) {
  const lineId = id("sll", 7_000 + (lines += 1));
  const row: Row = {
    seller_account_id: owner,
    line_id: lineId,
    line_type: "product",
    catalog_catalog_item_id: card(cards.whole),
    product_id: product(cards.whole),
    item_title: "Card",
    selected_options: raw,
    quantity: 1,
    fallback_mode: "none",
    created_at: ago(day),
    updated_at: ago(hour + lines * 1_000),
    ...change,
  };
  await keep(bench, "checkout_sell_list_line_pages", row);
  const of = (column: string) => row[column] ?? null;
  const event = {
    sellerAccountId: owner,
    lineId,
    lineType: of("line_type"),
    offerId: of("offer_id"),
    listingId: of("listing_id"),
    buyerAccountId: of("buyer_account_id"),
    buyerDisplayName: of("buyer_display_name"),
    offerPriceAmount: of("offer_price_amount"),
    offerPriceCurrencyCode: of("offer_price_currency_code"),
    offerStreamVersion: of("offer_stream_version"),
    listingPriceAmount: of("listing_price_amount"),
    listingPriceCurrencyCode: of("listing_price_currency_code"),
    listingStreamVersion: of("listing_stream_version"),
    catalogItemId: of("catalog_catalog_item_id"),
    productId: of("product_id"),
    itemTitle: of("item_title"),
    itemSubtitle: of("item_subtitle"),
    selectedOptions: of("selected_options"),
    productSummary: of("product_summary"),
    quantity: of("quantity"),
    fallbackMode: of("fallback_mode"),
    minimumListingPriceAmount: of("minimum_listing_price_amount"),
    ...told,
  };
  await note(bench, owner, [["checkout.sell-list.line-added", event]]);
  listed.push([owner, lineId]);
  return lineId;
}
/** What a line for an Offer has that one for a product does not. */
export const forOffer = (one: string | null, listing_id: string | null, change: Row = {}): Row => ({
  line_type: "selected-offer",
  offer_id: one,
  listing_id,
  buyer_account_id: accounts.owner,
  offer_price_amount: "10.00",
  offer_price_currency_code: "USD",
  offer_stream_version: 1,
  ...change,
});

/** Takes every line off the lists, of their pages too. */
export async function clear(bench: Bench) {
  for (const [owner, lineId] of listed)
    await note(bench, owner, [["checkout.sell-list.line-removed", { sellerAccountId: owner, lineId }]]);
  listed = [];
  await inCheckout(bench, "DELETE FROM checkout_sell_list_line_pages");
}
/** Empties the lists, and forgets who ships from where and what is known of a seller. */
export async function start(bench: Bench) {
  await begin(bench);
  await clear(bench);
  await inCheckout(bench, "DELETE FROM checkout_ship_from_addresses");
  for (const side of sides)
    await bench.databases.on(side, "settlement").query("DELETE FROM settlement_account_risk_sources");
}

const dated = async ({ databases }: Bench, streams: readonly string[]) => {
  for (const side of sides)
    await databases
      .on(side, "fulfillment")
      .query("UPDATE event_store_events SET recorded_at = $1, occurred_at = $1 WHERE stream_id = ANY($2)", [
        ago(day),
        streams,
      ]);
};
/** Says of a setup's events that they are of one time on both sides, because a snapshot names it. */
export const sameTime = dated;
export async function setups(bench: Bench, streams: Parameters<typeof seedStreams>[1]) {
  for (const side of sides) await seedStreams(bench.databases.on(side, "fulfillment"), streams);
  await dated(
    bench,
    streams.map(({ stream }) => stream),
  );
}
/** What Fulfillment knows of an account. */
export async function known({ databases }: Bench, account: string, status = "active") {
  for (const side of sides) {
    const db = databases.on(side, "fulfillment");
    await db.query("DELETE FROM fulfillment_account_pages WHERE account_id = $1", [account]);
    await insert(db, "fulfillment_account_pages", {
      account_id: account,
      display_name: "Seller",
      status,
      updated_at: ago(day),
    });
  }
}
/** The seller has a setup they can use, unless an earlier phase gave them one. */
export async function setUpOnce(bench: Bench) {
  const owner = ofAccount(accounts[seller]);
  const db = bench.databases.on("native", "fulfillment");
  const { rows } = await db.query("SELECT 1 FROM event_store_events WHERE stream_id = $1", [streamOf(owner)]);
  await known(bench, accounts[seller]);
  if (rows.length === 0) await setups(bench, [{ stream: streamOf(owner), events: course(owner).slice(0, 2) }]);
}
/** What a seller says of how they ship who saved just that. */
export const ships = { shipFrom: { ...kept.origin }, label: { preference: kept.labelPreference } };

/** What a seller chose for a line that is for an Offer. */
export const fingerprint = "f".repeat(64);
export const chosen = (lineId: string, change: Row = {}) => ({
  lineId,
  selectedOfferFeeQuoteFingerprint: fingerprint,
  ...change,
});
/** One line for an Offer that can be sold, and what is chosen for it. */
export async function oneOffer(bench: Bench) {
  await start(bench);
  const there = await listing(bench);
  const lineId = await put(bench, forOffer(await offer(bench), there));
  await bench.sync("marketplace");
  return { there, lineId, selections: { lines: [chosen(lineId)] } };
}
/** The same, and the review they went to checkout with. */
export async function entered(bench: Bench) {
  const list = await oneOffer(bench);
  const { native } = await bench.compare.same("a review to confirm", 200, ask(bench, { selections: list.selections }));
  const { snapshotId, sourceRevision } = native.json<Told>().readiness;
  expected(bench, "what goes to checkout", native.json<Told>().readiness.includedLineIds.join(), list.lineId);
  return { ...list, entry: { entryReadinessSnapshotId: snapshotId, entryReadinessSourceRevision: sourceRevision } };
}
/**
 * All that is stored of reviews and preparations is the same on both sides. The hash of a preparation covers the
 * time its terms were asked for. That each host takes the other's hash is shown by asking both for one of them.
 */
export const stored = ({ compare, databases }: Bench, name: string) =>
  compare.rows(
    name,
    (side) => databases.on(side, "checkout"),
    `SELECT concat_ws(' ', stream_id, stream_version, event_type, tenant_id, performed_by_user_id, for_account_id,
        CASE event_type WHEN '${prepared}' THEN payload - 'integrityHash' ELSE payload END) AS row
      FROM event_store_events WHERE event_type IN ('${reviewed}', '${prepared}') ORDER BY stream_id, stream_version`,
  );
