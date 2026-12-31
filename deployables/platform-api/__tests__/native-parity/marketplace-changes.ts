import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Answer, Ask } from "./compare";
import type { Side } from "./databases";
import * as fresh from "./freshness";
import type { Seen, Subscribed } from "./freshness";
import { batches, pausable, type Batch } from "./marketplace-batches";
import { noted, policy, policyKey, rules } from "./marketplace-fixtures";
import {
  all,
  availability,
  batch,
  capacity,
  coverage,
  feeLocks,
  fees,
  inventory,
  named,
  offered,
  one,
  single,
  summary,
  targets,
  unspoken,
} from "./marketplace-reads";
import { chips, metrics } from "./marketplace-metrics";
import { everywhere, inForce } from "./marketplace-offer-changes";
import {
  buyerPolicies,
  match,
  matches,
  payment,
  policy as buyerPolicy,
  seen as openOffer,
  submitted,
  submittedOne,
  terms,
  unspoken as unspokenOffers,
} from "./marketplace-offer-reads";
import { offers, policies } from "./marketplace-offers";
import { evidencePolicy, gate, selectors } from "./marketplace-policies";
import {
  oneReview,
  opportunity,
  rated,
  receivedReviews,
  reviewsOf,
  unspoken as unspokenReviews,
  writtenReviews,
} from "./marketplace-review-reads";
import { reviewed, reviews } from "./marketplace-reviews";
import { unlisted, unlistedItems } from "./marketplace-unlisted";
import { cards, item, listing, listings, photo, photoId, raw, type Row } from "./marketplace-words";
import * as reads from "./payments-reads";

/** Pages nobody can count, times that are none, and stored data no command writes. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  for (const [path, query] of [
    [all, "limit=ten"],
    [all, "limit=0.5"],
    [all, "limit=250.5"],
    [all, "limit=Infinity"],
    [all, "offset=1.5"],
    [all, "offset=Infinity"],
    [all, "offset=9007199254740992"],
    [feeLocks, "limit=2.5"],
    [inventory, "limit=ten"],
    [inventory, `inventoryItemId=${item(listings.full)}&limit=ten`],
    ...[" ", "tomorrow", "2026-12-01", "2026-12-01T00:00Z", "2026-12-01T00:00:00", "2026-12-01 00:00:00+00:00"].map(
      (now) => [coverage(listings.cheap), `now=${encodeURIComponent(now)}`] as const,
    ),
    [coverage(999), "now=tomorrow"],
  ] as const)
    await compare.same(`${path} by ${query}`, 400, at(`${path}?${query}`, "owner"));
  // Numbers and times only the TypeScript goes on with.
  for (const [path, query] of [
    [all, "limit=9007199254740992"],
    [coverage(listings.cheap), "now=0999-12-01T00:00:00Z"],
    [coverage(listings.cheap), "now=2026-12-01T00:00:00.0123456789Z"],
  ] as const) {
    const [name, ask] = [`${path} by ${query}`, at(`${path}?${query}`, "owner")];
    await compare.alone(name, "typescript", ask, "front", 200);
    const { error } = (await compare.alone(name, "native", ask, "front", 400)).json<{ error: { code: string } }>();
    compare.note(name, error.code === "invalid_query" ? null : `is refused as ${error.code}`);
  }
  // Without a price nothing says what its evidence must be before it can be published.
  await reads.unread(bench, "a listing without a price", at(single(listings.onChannel), "owner"), 500);
  await compare.same("the evidence of one without a price", 200, at(coverage(listings.onChannel), "owner"));

  const { cheap } = listings;
  const page = (evidence: string) =>
    everywhere(bench, "UPDATE marketplace_listing_pages SET evidence = $1 WHERE listing_id = $2", [
      evidence,
      listing(cheap),
    ]);
  const kept = (
    await bench.databases.on("native", "marketplace").query<{
      evidence: string;
    }>("SELECT evidence::text AS evidence FROM marketplace_listing_pages WHERE listing_id = $1", [listing(cheap)])
  ).rows[0]!.evidence;
  const paged = [
    ["the list", at(`${all}?search=${encodeURIComponent(`Listing ${cheap}`)}`, "owner")],
    ["the listing", at(single(cheap), "owner")],
    ["what is offered", at(offered(cards.whole, `?listingId=${listing(cheap)}`), "nobody")],
  ] as const;
  // What is no photo is left out, and the rest is told.
  for (const entry of [
    "null",
    "{}",
    '"photo"',
    '{"photoId":"x","assetSet":null}',
    '{"photoId":"x","assetSet":{"sourceHash":"a"}}',
  ]) {
    await page(`[${entry},${kept.slice(1)}`.replace(/,\s*\]$/, "]"));
    for (const [name, ask] of paged) await compare.same(`${name} with the photo ${entry}`, 200, ask);
  }
  // So is a picture that is none, and with its only one the photo.
  const shown = photo(cheap, 2);
  const set = shown.assetSet as { variants: Row[] };
  for (const [name, variants, isShown] of [
    ["a picture that is none", ["x"], false],
    ["a picture that is null", [null], false],
    ["one that is none among its pictures", [null, "x", 1, [], {}, ...set.variants, ["x"]], true],
  ] as const) {
    await page(JSON.stringify([{ ...shown, assetSet: { ...set, variants } }]));
    for (const [read, ask] of paged) {
      const { native } = await compare.same(`${read} with a photo with ${name}`, 200, ask);
      if (read === "what is offered")
        compare.note(
          `${read} with a photo with ${name}`,
          native.text.includes(photoId(2)) === isShown ? null : `${isShown ? "hides" : "shows"} the photo`,
        );
    }
  }
  await page(kept);
  for (const [name, ask] of paged) await compare.same(`${name} that can be read again`, 200, ask);

  const stream = `marketplace.listing-${listing(cheap)}`;
  const event = (version: number, change: string) =>
    everywhere(bench, `UPDATE event_store_events SET ${change} WHERE stream_id = $1 AND stream_version = $2`, [
      stream,
      version,
    ]);
  const folded = [single(cheap), coverage(cheap), fees(cheap)];
  const target = [{ listingId: listing(cheap), target: { kind: "native-marketplace" } }];
  const priced = at(`${targets}?targets=${encodeURIComponent(JSON.stringify(target))}`, "owner");
  const payload = (path: string, value: string) => `payload = jsonb_set(payload, '{${path}}', '${value}')`;
  for (const [name, version, change, back] of [
    ["with a gap", 2, "stream_version = 3", "stream_version = 2"],
    [
      "of a kind nobody knows",
      2,
      "event_type = 'marketplace.listing.renamed'",
      "event_type = 'marketplace.listing.published'",
    ],
    ["priced in another kind", 1, payload("priceAmount", "9.5"), payload("priceAmount", '"9.50"')],
    [
      "with an option that is none",
      1,
      payload("selectedOptions", "[null]"),
      payload("selectedOptions", JSON.stringify(raw)),
    ],
  ] as const) {
    await event(version, change);
    for (const path of folded)
      if (path === fees(cheap) && version === 1)
        // It tells what each event has of what it tells, and leaves out the rest.
        await compare.same(`${path} ${name}`, 200, at(path, "owner"));
      else await reads.unread(bench, `${path} ${name}`, at(path, "owner"), 500);
    // What was accepted for it does not depend on what else it was created with.
    await compare.same(`the prices of one ${name}`, version === 1 ? 200 : 409, priced);
    await event(name === "with a gap" ? 3 : version, back);
  }
  for (const path of folded) await compare.same(`${path} that can be read again`, 200, at(path, "owner"));
  await compare.same("the prices of one that can be read again", 200, priced);

  // The database writes these times, so any can be told.
  for (const time of ["infinity", "-infinity", "0099-12-31T23:59:59.999999Z"]) {
    await everywhere(
      bench,
      "UPDATE marketplace_seller_listing_availability_pages SET offers_available_again_at = $1 WHERE account_id = $2",
      [time, accounts.recovery],
    );
    await compare.same(`a seller who takes offers again at ${time}`, 200, at(availability, "recovery"));
  }

  const standing = (status: string) =>
    everywhere(bench, "UPDATE marketplace_account_pages SET status = $1 WHERE account_id = $2", [
      status,
      accounts.stranger,
    ]);
  for (const status of ["suspended", "closed"]) {
    await standing(status);
    for (const path of [summary(cards.popular), offered(cards.popular), offered(cards.whole)]) {
      const name = `${path} with a seller who is ${status}`;
      const { native } = await compare.same(name, 200, at(path, "nobody"));
      compare.note(name, native.text.includes("Stranger") ? "tells of the seller" : null);
    }
  }
  await standing("active");
}

/** A policy that asks for something else, the one compiled in, one nobody can read, and no place for photos. */
export async function settings(bench: Bench) {
  const { compare, at } = bench;
  const { cheap, full } = listings;
  await inForce(bench, policyKey, policy([]));
  await one(bench, "a listing under a policy that asks for nothing", full, [true, []]);
  await compare.same("its evidence", 200, at(coverage(full), "owner"));
  for (const value of [{}, { ...policy([]), rules: [{ ruleId: "alone" }] }] as readonly Row[]) {
    await inForce(bench, policyKey, value);
    for (const path of [single(full), coverage(full)])
      await reads.unread(bench, `${path} under ${JSON.stringify(value).slice(0, 20)}`, at(path, "owner"), 500);
  }
  // Every command stores one in one form, and the native host reads no other.
  await inForce(bench, policyKey, policy([...rules].reverse()));
  for (const path of [single(cheap), coverage(cheap)])
    await reads.unread(bench, `${path} under a policy out of order`, at(path, "owner"), 200);
  await inForce(bench, policyKey, null);
  for (const n of [cheap, full, listings.graded])
    for (const path of [single(n), coverage(n)])
      await compare.same(`${path} under the policy compiled in`, 200, at(path, "owner"));

  await bench.restart({ MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: "" });
  const bare = await compare.alone(
    "offered without photos",
    "native",
    at(offered(cards.whole), "nobody"),
    "front",
    200,
  );
  const galleries = bare.json<{ items: readonly { public_gallery: readonly unknown[] }[] }>().items;
  const without = galleries.length === 3 && galleries.every((one) => one.public_gallery.length === 0);
  compare.note("offered without photos", without ? null : bare.text.slice(0, 300));
  const own = await compare.alone("a seller's without photos", "native", at(all, "owner"), "front", 200);
  compare.note(
    "a seller's without photos",
    own.text.split("https://old.example.test/").length > 1 ? null : "are not as stored",
  );
  await bench.restart();
}

/** What follows each source, in the order a read names those that are behind. */
const follows = {
  catalog: [
    ["marketplace-catalog-item-projection", 4],
    ["marketplace-catalog-picture-projection", 1],
    ["marketplace-listing-projection", 1],
  ],
  identity: [
    ["marketplace-identity-account-projection", 1],
    ["marketplace-review-account-source-projection", 1],
  ],
  inventory: [
    ["marketplace-inventory-supply-projection", 1],
    ["marketplace-channel-sale-quantity-reaction", 2],
    ["marketplace-listing-quantity-reaction", 1],
    ["marketplace-listing-stock-reaction", 1],
  ],
  ordering: [
    ["marketplace-review-order-source-projection", 1],
    ["marketplace-seller-metrics-order-source-projection", 1],
    ["marketplace-listing-quantity-reaction", 1],
  ],
  fulfillment: [
    ["marketplace-review-shipment-source-projection", 1],
    ["marketplace-seller-metrics-shipment-source-projection", 1],
  ],
  "platform-operations": [
    ["marketplace-review-support-source-projection", 2],
    ["marketplace-review-hold-reaction", 1],
    ["marketplace-review-moderation-reaction", 1],
    ["marketplace-review-scoring-reaction", 1],
    ["marketplace-listing-moderation-reaction", 1],
    ["marketplace-seller-metrics-support-source-projection", 2],
  ],
  settlement: [["marketplace-settlement-negative-balance-projection", 1]],
  pricing: [["marketplace-managed-offer-reaction", 1]],
  payments: [
    ["marketplace.buyer-payment-instrument-projection", 1],
    ["marketplace-seller-metrics-payment-dispute-source-projection", 1],
  ],
  marketplace: [
    ["marketplace-managed-offer-projection", 1],
    ["marketplace-offer-projection", 1],
    ["marketplace-offer-policy-projection", 1],
    ["marketplace-review-projection", 1],
    ["marketplace-review-hold-projection", 1],
    ["marketplace-review-notification-projection", 1],
    ["platform-policy-document-projection", 1],
    ["marketplace-identity-account-projection", 3],
    ["marketplace-listing-projection", 2],
    ["marketplace-listing-stock-reaction", 1],
    ["marketplace.offer-payment-authorization-projection", 1],
    ["marketplace.offer-payment-authorization-reconcile", 1],
  ],
} as const satisfies Readonly<Record<keyof typeof noted, readonly Subscribed[]>>;

/** The reads that wait for some projections alone. Every other one waits for all of them. */
const pages = ["marketplace-listing-projection"];
const matching = [
  "marketplace-offer-projection",
  "marketplace-offer-policy-projection",
  "marketplace-managed-offer-projection",
];
const some: Readonly<Record<string, readonly string[]>> = {
  [all]: pages,
  [single(listings.cheap)]: pages,
  [targets]: pages,
  [feeLocks]: pages,
  [availability]: pages,
  [capacity]: pages,
  [inventory]: ["marketplace-inventory-supply-projection", "marketplace-catalog-item-projection"],
  [named("Main")]: ["marketplace-inventory-supply-projection"],
  [submittedOne(offers.ofOwner)]: ["marketplace-offer-projection"],
  [matches]: matching,
  [match(offers.graded)]: matching,
  [writtenReviews]: ["marketplace-review-projection"],
  [receivedReviews]: ["marketplace-review-projection"],
  [oneReview(reviews.replied)]: ["marketplace-review-projection"],
  [evidencePolicy]: ["platform-policy-document-projection"],
};

/** Eight contexts share the prefix, and the apps name the one they read. */
const reading =
  (bench: Bench) =>
  (
    path: string,
    sources: Readonly<Record<string, Seen>>,
    caller: CallerName = path.startsWith(evidencePolicy) || path === gate ? "platform admin" : "owner",
    reads = "marketplace",
  ): Ask => {
    const ask = fresh.after(bench, path, sources, caller);
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: reads } };
  };

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const after = reading(bench);
  const whole = [
    coverage(listings.cheap),
    fees(listings.cheap),
    batch(batches.done),
    summary(cards.whole),
    offered(cards.whole),
    submitted,
    openOffer(offers.whole),
    buyerPolicies,
    buyerPolicy(policies.ofOwner),
    payment,
    opportunity(reviewed.open),
    rated(accounts.owner),
    reviewsOf(accounts.owner),
    metrics,
    chips(accounts.owner),
    gate,
    unlisted,
    unlistedItems,
    selectors,
  ];
  const every = [...Object.keys(some), ...whole];
  // The answer names every projection that is behind, in one order.
  for (const path of every) await compare.same(`${path} before anything was applied`, 503, after(path, noted));

  for (const [source, projections] of Object.entries(follows) as [keyof typeof noted, readonly Subscribed[]][]) {
    const seen = { [source]: noted[source] };
    const step = async (when: string, behind: readonly Subscribed[]) => {
      for (const path of [
        fees(listings.cheap),
        all,
        inventory,
        named("Main"),
        submittedOne(offers.ofOwner),
        matches,
        payment,
        receivedReviews,
        rated(accounts.owner),
        evidencePolicy,
      ]) {
        const waits = behind.some(([projection]) => some[path]?.includes(projection) ?? true);
        await compare.same(`${path} ${when}`, waits ? 503 : 200, after(path, seen));
      }
    };
    await step(`before ${source}`, projections);
    for (const [index, next] of projections.entries()) {
      await fresh.applied(bench, "marketplace", source, noted[source], [next]);
      await step(`with ${next[0]} of ${source}`, projections.slice(index + 1));
    }
  }
  for (const path of every) await compare.same(`${path} when all is there`, 200, after(path, noted));
  await compare.same("offered, to nobody", 200, after(offered(cards.whole), noted, "nobody"));
  await compare.same("listings behind something newer", 503, after(all, { marketplace: noted.marketplace + 1 }));
  // The TypeScript API waits for whichever context is named, and the native host for the one it reads.
  const another = after(fees(listings.cheap), { catalog: noted.catalog }, "owner", "ordering");
  await compare.alone("a read that names another context", "typescript", another, "front", 503);
  await compare.alone("a read that names another context", "native", another, "front", 200);
  // Marketplace follows none of these.
  for (const source of ["checkout", "auth"])
    await compare.same(`fees do not wait for ${source}`, 200, after(fees(listings.cheap), { [source]: 99 }));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["a listing that is added", 401, at(all, "nobody", post)],
    ["listings that are changed at once", 401, at(`${all}/batch`, "nobody", post)],
    ["a listing that is taken off sale", 401, at(`${single(listings.full)}/withdraw`, "nobody", post)],
    ["a photo as a JPEG", 401, at(`${single(listings.full)}/photos/${photoId(1)}/jpeg`, "nobody")],
    ["an offer that is made", 401, at(submitted, "nobody", post)],
    ["what a seller would be paid", 401, at(terms(offers.graded), "nobody")],
    ["a policy that is changed", 401, at(`${buyerPolicy(policies.active)}/commands`, "nobody", post)],
    ["what is paid with, changed", 401, at(`${payment}/commands`, "nobody", post)],
    ["a text put in force", 401, at("/policies/offer-payment-consent/activate", "nobody", post)],
    ["a listing that is reported", 400, at(`/listings/${listing(listings.full)}/report`, "nobody", post)],
    [
      "a policy of evidence that is checked",
      401,
      at(`${evidencePolicy}/drafts/${id("pol", 1)}/validate`, "nobody", post),
    ],
    ["what waits at the desk", 401, at("/account/seller-attention-queue", "nobody")],
    ["what became of an attempt", 401, at("/mutation-attempts/parity", "nobody")],
    ["a path with a slash at its end", 404, at(`${all}/`, "owner")],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 404, at(`${all}/no%2Dlisting`, "owner")],
    ["a path nobody knows", 404, at("/nothing", "owner")],
    ["a method the path does not have", 404, at(summary(cards.whole), "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  // A batch the TypeScript API carries out is told by either.
  const live: Batch = { id: "parity-key-000000000099_bulk-pause-listings", family: "listing.pause", isBulk: true };
  await compare.same("listings nobody has paused", 200, at(batch(live), "owner"));
  const body = { batchId: live.id, family: live.family, listingIds: pausable.map(listing) };
  await compare.same(
    "listings that are paused at once",
    200,
    at(`${all}/batch`, "owner", { method: "POST", body }),
    relay,
  );
  const told = ({ text }: Answer) => text;
  const { native } = await compare.same("what became of them", 200, at(batch(live), "owner"), { told });
  type Recovery = Readonly<{ phase: string; items: readonly Readonly<{ outcome: string }>[] }>;
  const became = () => {
    const { phase, items } = native.json<Recovery>();
    return [phase, items.map(({ outcome }) => outcome)];
  };
  reads.expected(bench, "what became of them", native, became, ["partial", ["succeeded", "error"]]);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/listings" });
  await compare.same("handed back", 200, at(all, "owner"), relay);
  await compare.same("not handed back", 200, at(feeLocks, "owner"));
  await bench.restart();
}

/** Nothing has been written but that batch, and nothing private is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["marketplace_listing_pages", "listing_id"],
    ["marketplace_supply_items", "item_id"],
    ["marketplace_supply_holds", "hold_id"],
    ["marketplace_supply_locations", "storage_location_id"],
    ["marketplace_catalog_items", "catalog_item_id"],
    ["marketplace_catalog_item_pictures", "catalog_item_id"],
    ["marketplace_catalog_blueprints", "blueprint_id"],
    ["marketplace_catalog_categories", "category_id"],
    ["marketplace_catalog_dimensions", "dimension_id"],
    ["marketplace_catalog_dimension_options", "option_id"],
    ["marketplace_account_pages", "account_id"],
    ["marketplace_seller_listing_availability_pages", "account_id"],
    ["marketplace_seller_order_capacity_pages", "account_id"],
    ["marketplace_offer_pages", "offer_id"],
    ["marketplace_offer_seller_declines", "offer_id"],
    ["marketplace_buyer_offer_policy_pages", "policy_id"],
    ["marketplace_buyer_offer_policy_memberships", "offer_id"],
    ["marketplace_managed_offer_audit", "offer_id"],
    ["marketplace_buyer_payment_instruments", "account_id, instrument_id"],
    ["marketplace_offer_payment_authorizations", "account_id"],
    ["marketplace_review_pages", "review_id"],
    ["marketplace_review_account_sources", "account_id"],
    ["marketplace_review_summary_pages", "account_id"],
    ["marketplace_review_eligibility_pages", "order_id, author_account_id"],
    ["marketplace_review_order_sources", "order_id"],
    ["marketplace_seller_metrics_summary_pages", "seller_account_id"],
    ["marketplace_seller_metrics_order_sources", "order_id"],
    ["marketplace_seller_metrics_shipment_sources", "shipment_id"],
    ["marketplace_seller_metrics_support_request_sources", "support_request_id"],
    ["marketplace_seller_metrics_payment_disputes", "order_id, provider_dispute_id"],
    ["marketplace_unlisted_stock_reviews", "account_id"],
    ["marketplace_unlisted_stock_review_items", "account_id, inventory_item_id"],
    ["platform_policy_documents", "document_id"],
    ["platform_policy_document_history", "event_id"],
    ["event_store_events", "global_position"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "marketplace");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/products/{productId}/listings"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, ...unspoken, ...unspokenOffers, ...unspokenReviews])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
