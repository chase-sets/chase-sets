import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { readable, type Answers, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import * as identity from "./identity-attempts";
import { policy, policyKey, rules } from "./marketplace-fixtures";
import { contextOf } from "./marketplace-histories";
import * as own from "./marketplace-listing-changes";
import { account, named, onSale, seller } from "./marketplace-listing-changes";
import { inForce } from "./marketplace-offer-changes";
import { held, schedule } from "./marketplace-previews";
import { all } from "./marketplace-reads";
import { align, attempt, context, doors, events, last, refused, storing, whyNot } from "./marketplace-review-told";
import * as settings from "./marketplace-seller-settings";
import { address, card, listing, product, raw, type Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";

const [no, noField, noCurrency, noItem, noSnapshot, noId, noNumber, unmeasured, unnamed, taken] = [
  "listing_command_rejected",
  "listing_request_unknown_field",
  "listing_price_currency_invalid",
  "inventory_item_not_found",
  "listing_inventory_snapshot_invalid",
  "listing_request_id_invalid",
  "listing_certification_number_invalid",
  "listing_shipping_measure_missing",
  "invalid_attempt",
  "attempt_conflict",
] as const;
const conflict = { status: 409 } as const;

/** Cards, by what is special about each. */
const cards = { whole: 801, slab: 802, unmeasured: 803 } as const;
/** Places, by what is special about each. */
export const places = { shop: id("loc", 801), bare: id("loc", 802) } as const;
const measureOf = (n: number): Row => ({
  catalogItemId: card(n),
  productId: product(n),
  selectedOptions: raw,
  measureVersion: "1",
  ...{ unitLengthInches: 3.5, unitWidthInches: 2.5, unitHeightInches: 0.02, unitWeightOunces: 0.07 },
  physicalFlags: [],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
});
const psa = (more: Row = {}): Row => ({
  gradingCompany: "PSA",
  grade: "10",
  certificationNumber: "12345678",
  population: null,
  conditionDescriptors: [],
  ...more,
});
const known = new WeakSet<Bench>();

/** The standard terms are in force, nothing is asked of a listing's evidence, and there is something to list. */
export async function begin(bench: Bench, evidence: unknown = null) {
  await held(bench, [schedule(1)]);
  await inForce(bench, policyKey, evidence);
  if (known.has(bench)) return;
  known.add(bench);
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    for (const n of Object.values(cards))
      await insert(db, "marketplace_catalog_items", {
        catalog_item_id: card(n),
        title: ` Card ${n} `,
        subtitle: n === cards.whole ? "Base Set " : null,
        language_code: n === cards.whole ? "de" : "en",
        status: "active",
        product_measure_snapshots: JSON.stringify(n === cards.unmeasured ? [] : [measureOf(n)]),
      });
    for (const [storage_location_id, ship_from_address] of [
      [places.shop, address],
      [places.bare, "null"],
    ] as const)
      await insert(db, "marketplace_supply_locations", {
        storage_location_id,
        account_id: account,
        name: " Shop ",
        ship_from_code: "SF-8",
        ship_from_address,
      });
  }
}

/** Ids that look like one of an item, and that none can have. */
const oddItems = ["inv_a b", `inv_${"x".repeat(1_100)}`, "inv_\u{1f409}"] as const;

let made = 8_000;
/** An item of the seller's that Marketplace knows, some of it held. */
export async function stocked({ databases }: Bench, total: number, change: Row = {}, taken = 0): Promise<string> {
  const [one, hold] = [id("inv", (made += 1)), id("hld", made)];
  for (const side of sides) {
    const db = databases.on(side, context);
    await insert(db, "marketplace_supply_items", {
      item_id: one,
      account_id: account,
      catalog_catalog_item_id: card(cards.whole),
      product_id: product(cards.whole),
      selected_options: JSON.stringify(raw),
      storage_location_id: places.shop,
      total_quantity: total,
      ...change,
    });
    if (taken > 0)
      await insert(db, "marketplace_supply_holds", {
        hold_id: hold,
        account_id: account,
        item_id: (change.item_id as string | undefined) ?? one,
        quantity: taken,
        status: "active",
      });
  }
  return (change.item_id as string | undefined) ?? one;
}
export const ofSlab = (graded: Row = psa()): Row => ({
  catalog_catalog_item_id: card(cards.slab),
  product_id: product(cards.slab),
  graded_card: graded,
});
export const ofUnmeasured = {
  catalog_catalog_item_id: card(cards.unmeasured),
  product_id: product(cards.unmeasured),
} as const;

const post = ({ at }: Bench, body?: unknown, headers: Readonly<Record<string, string>> = {}): Ask => {
  const ask = at(all, seller, { method: "POST", ...(body === undefined ? {} : { body }) });
  return { ...ask, headers: { ...ask.headers, ...headers } };
};
/** What is asked for two of an item. */
const of = (one: string, more: Row = {}): Row =>
  named({ inventoryItemId: one, priceAmount: "25.00", priceCurrencyCode: "USD", quantityCap: 2, ...more });
const draft = (more: Row = {}): Row => ({ version: 1, status: "draft", ...more });
/** One listing made at one host, and the same request again at both. */
const makes = (bench: Bench, name: string, ask: Ask, door: Door = "front", count = 2, right: Row = draft()) =>
  settings.changed(bench, name, count, ask, right, door, 201);
const idOf = ({ native }: Answers) => native.json<{ id: string }>().id;

export async function createCallers(bench: Bench) {
  await begin(bench);
  await everyCaller(bench, "listings.manage", [["POST", all, 400]]);
}

/** Nothing is stored for what cannot be, and what is wrong first is told first. */
export async function createRefusals(bench: Bench) {
  const { compare, at } = bench;
  await begin(bench);
  const one = await stocked(bench, 9);
  const foreign = await stocked(bench, 9, { account_id: accounts.owner });
  const bare = await stocked(bench, 9, { storage_location_id: places.bare });
  const lost = await stocked(bench, 9, { storage_location_id: id("loc", 899) });
  const plain = await stocked(bench, 9, ofUnmeasured);
  const theirs = await own.listed(bench, [], { accountId: accounts.owner });
  const abroad = (more: Row = {}) => of(one, { publicationScope: "channel-only", ...more });
  const bodies = [undefined, "", "{", "[]", "7", '"text"', "null", '{"priceAmount":"9"'] as const;
  await storing(bench, "listings that are refused", 0, async () => {
    for (const body of bodies)
      await refused(bench, `a listing of ${body}`, whyNot(body, noCurrency), post(bench, body));
    for (const [reason, wrong] of [
      [
        noField,
        [
          { other: 1 },
          of(one, { expectedVersion: 1, priceCurrencyCode: "x" }),
          of(one, { purchaseLimits: { maxUnits: 1 } }),
          ...[null, "", "Native", 7, ["native"]].map((publicationScope) => of(one, { publicationScope })),
        ],
      ],
      [
        noCurrency,
        [
          ...[null, "", "US", "USDD", 7, ["USD"]].map((priceCurrencyCode) => of(one, { priceCurrencyCode })),
          abroad({ priceCurrencyCode: "\u00dcSD" }),
        ],
      ],
      [
        no,
        [
          ...[25, null, undefined, ["25"]].map((priceAmount) => abroad({ priceAmount, idempotencyKey: "short" })),
          ...["", "ten", "0", "0.00", "-1", "+1", "1.005", "1e3", null, true, {}, [1, 2]].map((priceAmount) =>
            of(one, { priceAmount }),
          ),
          ...[0, -1, 1.5, "ten", " ", false, [], [1, 2], {}, "1e999", 2_147_483_648].map((quantityCap) =>
            of(one, { quantityCap }),
          ),
          ...["0", "ten", "1.005", "", "-1"].map((priceAmount) => abroad({ priceAmount })),
          ...["XAA", "ABC"].map((priceCurrencyCode) => abroad({ priceCurrencyCode })),
          ...[null, "", undefined].map((quantityCap) => abroad({ quantityCap })),
          of(one, { maxUnitsPerOrder: 3 }),
          of(one, { purchaseLimits: { maxUnitsPerOrder: 2, maxUnitsPerDay: 1 } }),
        ],
      ],
      [
        unnamed,
        [
          { inventoryItemId: 7, priceCurrencyCode: "USD" },
          of("inv 1", { idempotencyKey: "short", listingIdOverride: "x" }),
          of(one, { idempotencyKey: null }),
          of(one, { requestHash: "x" }),
        ],
      ],
      [
        noId,
        [
          ...["", "1", "lst_1", 7, null, [one], one.toUpperCase(), ...oddItems].map((inventoryItemId) =>
            of(one, { inventoryItemId, priceAmount: "x", maxUnitsPerOrder: 3 }),
          ),
          ...[" ", "inv_1", 7, false, "lst_a b", ["lst_1"]].map((listingIdOverride) => of(one, { listingIdOverride })),
        ],
      ],
      [noItem, [of("inv_unknown"), of(foreign), of(lost), of(foreign, { publicationScope: "channel-only" })]],
    ] as const satisfies readonly (readonly [string, readonly unknown[]])[])
      for (const [n, body] of wrong.entries()) await refused(bench, `${reason} ${n}`, reason, post(bench, body));
    await refused(bench, "one below its fee", "listing_price_below_fee", post(bench, of(one, { priceAmount: "0.01" })));
    await refused(bench, "one nobody measured", unmeasured, post(bench, of(plain, { quantityCap: 0 })), conflict);
    const nowhere = "listing_ship_from_address_missing";
    for (const more of [
      {},
      { publicationScope: "channel-only" },
      { publicationScope: "channel-only", priceAmount: "0" },
    ])
      await refused(bench, `one from nowhere ${JSON.stringify(more)}`, nowhere, post(bench, of(bare, more)), conflict);
    await refused(bench, "none of one from nowhere", no, post(bench, of(bare, { quantityCap: 0 })));
    const hashed = of(one, { requestHash: "0".repeat(64) });
    await refused(bench, "one with another hash", taken, post(bench, hashed), conflict);
    const override = of(one, { listingIdOverride: theirs });
    await refused(bench, "one at another's id", "listing_not_found", post(bench, override), { status: 404 });
    const silent = { toString: 1, valueOf: 1 };
    for (const name of ["priceAmount", "quantityCap", "maxUnitsPerDay"] as const)
      await compare.same(`a ${name} that says nothing`, 500, post(bench, of(one, { [name]: silent })));
  });
  await align(bench);
  await bench.sync();
  await compare.same("the seller's listings are as they were", 200, at(all, seller));
}

/** Listings of what Marketplace knows to be in stock, made at one host and asked for again at the other. */
export async function listingsMade(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  for (const [here, there] of doors) {
    const by = (name: string) => `${name}, ${here}`;
    const one = await stocked(bench, 9, {}, 2);
    const first = of(` ${one}\ufeff`);
    const answers = await makes(bench, by("a listing"), post(bench, first), here);
    const at = `${all}/${idOf(answers)}`;
    for (const more of [
      { priceAmount: "25.01" },
      { priceCurrencyCode: "EUR" },
      { quantityCap: 3 },
      { quantityCap: null },
      { maxUnitsPerDay: 1 },
      { publicationScope: "channel-only" },
      { inventoryItemId: await stocked(bench, 9) },
    ]) {
      const name = by(`its name for ${JSON.stringify(more).slice(0, 30)}`);
      await refused(bench, name, taken, post(bench, { ...first, ...more }), { status: 409, door: there });
    }
    const same = { ...first, inventoryItemId: one, priceAmount: 25, quantityCap: "0x2", publicationScope: "native" };
    await makes(bench, by("the same in another form"), post(bench, same), there, 0);

    const read = after(bench, at, { [context]: await last(bench) }, seller);
    await compare.same(by("a listing before its page"), 503, read);
    await bench.sync();
    await compare.same(by("a listing at last"), 200, read);

    const key = { "idempotency-key": attempt() };
    const limits = { maxUnitsPerOrder: "1", maxUnitsPerDay: 2 };
    const beside = { ...of(one, { purchaseLimits: limits, priceAmount: "9999999999.99" }), idempotencyKey: undefined };
    await makes(bench, by("another, named beside it"), post(bench, beside, key), there);
    // A draft takes nothing from the others, and one on sale does.
    await makes(bench, by("all there is"), post(bench, of(one, { quantityCap: null })), here);
    const publish = bench.at(`${at}/publish`, seller, { method: "POST", body: named() });
    await compare.same(by("the first, on sale"), 200, publish, { door: there });
    await align(bench);
    await makes(bench, by("all that is left"), post(bench, of(one, { quantityCap: "" })), there);
    await makes(bench, by("more than there is"), post(bench, of(one, { quantityCap: 500 })), here);
    const none = await stocked(bench, 1, {}, 1);
    await makes(bench, by("all there is of nothing"), post(bench, of(none, { quantityCap: undefined })), there);

    const euro = { publicationScope: "channel-only", priceAmount: " 012.5 ", priceCurrencyCode: "EUR" };
    const abroad = await makes(bench, by("one for elsewhere"), post(bench, of(one, euro)), here);
    const plain = await stocked(bench, 3, ofUnmeasured);
    await makes(bench, by("one nobody measured, for elsewhere"), post(bench, of(plain, euro)), there);
    const go = bench.at(`${all}/${idOf(abroad)}/publish`, seller, { method: "POST", body: named() });
    await refused(bench, by("one for elsewhere, on sale here"), no, go, { door: here });
    await align(bench);

    // The item has a listing from before its stream named any.
    const old = await own.listed(bench, [onSale]);
    await bench.sync();
    const known = await stocked(bench, 9, { item_id: old.replace("lst_", "inv_") });
    await makes(bench, by("all beside an old one"), post(bench, of(known, { quantityCap: null })), here);
  }
  // What the policy asks of a listing is kept with it.
  await begin(bench, policy(rules));
  for (const [n, priceAmount] of ["19.99", "20.00"].entries()) {
    const ask = post(bench, of(await stocked(bench, 9), { priceAmount }));
    await makes(bench, `one the policy asks for photos at ${priceAmount}`, ask, doors[n]![0]);
  }
  await begin(bench);
  await bench.sync();
}

/** A caller may say which id a listing has. What is there already is told, if it is that. */
export async function listingsNamed(bench: Bench) {
  await begin(bench);
  for (const [here, there] of doors) {
    const by = (name: string) => `${name}, ${here}`;
    const one = await stocked(bench, 9);
    const listingIdOverride = `lst_own_${here}`;
    const right = draft({ id: listingIdOverride });
    const first = post(bench, of(one, { listingIdOverride: ` ${listingIdOverride} ` }));
    await makes(bench, by("one at its own id"), first, here, 2, right);
    for (const [n, body] of [
      of(one, { listingIdOverride }),
      of(one, { listingIdOverride, priceAmount: "9.00" }),
      of(one, { listingIdOverride, quantityCap: 5 }),
      // What it is of is not looked at again.
      of(await stocked(bench, 9), { listingIdOverride }),
    ].entries())
      await makes(bench, by(`one that is there already ${n}`), post(bench, body), n % 2 ? here : there, 0, right);
    const other = post(bench, of(one, { listingIdOverride, publicationScope: "channel-only" }));
    const name = by("one that is there, for elsewhere");
    await storing(bench, name, 0, () => refused(bench, name, no, other, { door: there }));
    await align(bench);
    // A name makes one listing, whichever id it is asked for at.
    const idempotencyKey = attempt();
    const twice = (more: Row) => post(bench, of(one, { idempotencyKey, ...more }));
    const its = `lst_once_${here}`;
    await makes(bench, by("one name"), twice({ listingIdOverride: its }), here, 2, draft({ id: its }));
    await storing(bench, by("one name for other ids"), 0, async () => {
      for (const [n, more] of [{ listingIdOverride: `lst_twice_${here}` }, {}].entries())
        for (const door of doors[n]!)
          await bench.compare.same(by(`one name for another id ${n}, ${door}`), 500, twice(more), { door });
    });
    await align(bench);
    const gone = await own.listed(bench, [own.withdrawn]);
    const again = post(bench, of(one, { listingIdOverride: gone }));
    await makes(bench, by("one that is gone"), again, here, 0, draft({ id: gone, version: 2 }));
  }
  await bench.sync();
}

/** Cards in slabs, whose number the policy says the form of. */
export async function slabsListed(bench: Bench) {
  const digits = { minimumDigits: 8, maximumDigits: 9 };
  const { outcome, ...rule } = rules[1] as Row & { outcome: Row };
  await begin(bench, policy([{ ...rule, outcome: { ...outcome, certificateNumber: digits } }]));
  for (const [here] of doors)
    for (const publicationScope of ["native", "channel-only"]) {
      const by = (name: string) => `${name} for ${publicationScope}, ${here}`;
      const listed = async (graded: Row) =>
        post(bench, of(await stocked(bench, 1, ofSlab(graded)), { quantityCap: 1, publicationScope }));
      for (const [n, graded] of [
        psa(),
        psa({ certificationNumber: " 1234 5678 " }),
        psa({ conditionDescriptors: [" Sharp ", ""] }),
        psa({ population: { populationAtGrade: 3, populationHigher: null, source: "PSA", asOf: null } }),
      ].entries())
        await makes(bench, by(`a slab ${n}`), await listed(graded), here);
      // A seller here gives the number later.
      const isLater = publicationScope === "native";
      if (isLater) await makes(bench, by("a slab without"), await listed(psa({ certificationNumber: null })), here);
      for (const certificationNumber of ["1234567", "1234567a", "1234567890", ...(isLater ? [] : [null])]) {
        const name = by(`a slab with ${certificationNumber}`);
        const ask = await listed(psa({ certificationNumber }));
        await storing(bench, name, 0, () => refused(bench, name, noNumber, ask, { door: here }));
        await align(bench);
      }
    }
  await begin(bench);
  await bench.sync();
}

type Told = readonly (readonly [eventType: string, payload: Row])[];
/** Stores events of Inventory's on both sides, as it does. */
async function tell(
  { databases }: Bench,
  streamId: string,
  told: Told,
  { by = account as string, version = 0, tenantId = "tnt_identity" } = {},
) {
  for (const side of sides) {
    const store = createPostgresEventStore({ pool: databases.on(side, "inventory") });
    await store.appendToStream({
      streamId: `inventory.${streamId}`,
      expectedVersion: version === 0 ? "no_stream" : version,
      context: { ...contextOf(by), tenantId },
      events: told.map(([kind, payload]) => ({ eventType: `inventory.${kind}`, payload })),
    } as unknown as Parameters<typeof store.appendToStream>[0]);
  }
}
/** The stock of an item is counted again, after the first event of it. */
const counted = (bench: Bench, itemId: string, quantityDelta: number, more: { tenantId?: string } = {}) =>
  tell(bench, `item-${itemId}`, [["item.adjusted", { itemId, quantityDelta, reason: "Counted" }]], {
    version: 1,
    ...more,
  });

type Recorded = Readonly<{
  total?: number;
  /** How many each hold keeps. */
  holds?: readonly number[];
  graded?: Row;
  by?: string;
  /** Where it is, if not at a place of its own. */
  at?: string;
  isArchived?: true;
  change?: Row;
}>;
/** An item only Inventory has, at a place only Inventory has, and what a page shows of it. */
async function recorded(bench: Bench, one: Recorded = {}) {
  const n = (made += 1);
  const [itemId, storageLocationId] = [id("inv", n), one.at ?? id("loc", n)];
  const { total = 5, holds = [], graded = null, by = account } = one;
  const lines = { ...address, company: " Cards ", line2: null, phone: null, email: null, verification: null };
  const kept = { name: `Shed ${n}`, description: null, shipFromCode: `SF-${n}`, shipFromAddress: lines };
  if (one.at === undefined) {
    const told: Told = [["storage-location.created", { storageLocationId, accountId: by, ...kept }]];
    const left: Told = one.isArchived ? [["storage-location.archived", { storageLocationId }]] : [];
    await tell(bench, `storage-location-${storageLocationId}`, [...told, ...left], { by });
  }
  const what = {
    catalogItemId: card(graded ? cards.slab : cards.whole),
    productId: product(graded ? cards.slab : cards.whole),
    selectedOptions: raw,
    gradedCard: graded,
    storageLocationId,
    totalQuantity: total,
    acquisitionCostAmount: "4.5",
    acquisitionCostCurrencyCode: "USD",
    ...one.change,
  };
  await tell(bench, `item-${itemId}`, [["item.created", { itemId, accountId: by, ...what }]], { by });
  for (const [m, quantity] of holds.entries()) {
    const holdId = `${id("hld", n)}${m}`;
    const hold = { holdId, accountId: by, itemId, quantity, reason: "Kept", notes: null };
    const why = { purpose: "manual", sourceRef: null, expiresAt: null };
    await tell(bench, `hold-${holdId}`, [["hold.placed", { ...hold, ...why }]], { by });
  }
  const shown: Row = {
    inventoryItemId: itemId,
    ...what,
    storageLocationName: kept.name,
    shipFromCode: kept.shipFromCode,
    shipFromAddress: address,
    availableQuantity: total - holds.reduce((sum, quantity) => sum + quantity, 0),
  };
  return { itemId, shown } as const;
}
const seen = (inventorySnapshot: unknown, more: Row = {}): Row => ({
  ...of("inv_unused", { quantityCap: 1, ...more }),
  inventorySnapshot,
});
/** What Marketplace has of these items and where they are kept, the time of it aside. */
async function supplied(bench: Bench, name: string, items: readonly string[]) {
  const rows = await bench.compare.rows(
    name,
    (side) => bench.databases.on(side, context),
    `SELECT jsonb_build_object('item', to_jsonb(item) - 'updated_at', 'place', to_jsonb(place) - 'updated_at')::text AS row
      FROM marketplace_supply_items item LEFT JOIN marketplace_supply_locations place USING (storage_location_id)
      WHERE item_id IN (${items.map((one) => `'${one}'`).join(", ")}) ORDER BY item_id`,
  );
  bench.compare.note(name, rows === items.length ? null : `there are ${rows}`);
}

/** Items Marketplace has not heard of yet. Inventory says what they are, and the page only that it saw the same. */
export async function shownItems(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  for (const [here, there] of doors) {
    const by = (name: string) => `${name}, ${here}`;
    const items: string[] = [];
    const list = async (name: string, one: Recorded, change: Row = {}, more: Row = {}) => {
      const { itemId, shown } = await recorded(bench, one);
      items.push(itemId);
      const ask = post(bench, seen({ ...shown, ...change }, more));
      return { itemId, ask, answers: await makes(bench, by(name), ask, here) };
    };
    const first = await list("an item only Inventory has", {});
    await list("one that is partly held", { holds: [2, 1] }, {}, { quantityCap: 2 });
    await list("all of one", { holds: [2] }, {}, { quantityCap: null });
    await list(
      "one shown in part",
      {},
      {
        availableQuantity: undefined,
        totalQuantity: "5",
        storageLocationName: null,
        shipFromCode: 7,
        selectedOptions: [],
        acquisitionCostAmount: null,
        acquisitionCostCurrencyCode: null,
      },
    );
    await list("a slab", { total: 1, graded: psa() }, { gradedCard: psa({ grade: "1" }) });
    const free = { acquisitionCostAmount: null, acquisitionCostCurrencyCode: null };
    await list("one that cost nothing", { change: free });
    await list("one for elsewhere", {}, {}, { publicationScope: "channel-only" });

    const text = await recorded(bench);
    items.push(text.itemId);
    const ask = post(bench, seen(` ${JSON.stringify(text.shown)}\n`));
    await makes(bench, by("one shown as text"), ask, there);

    // One that Marketplace has as it was.
    const late = await recorded(bench);
    items.push(late.itemId);
    await bench.sync();
    await counted(bench, late.itemId, -2);
    const left = { ...late.shown, totalQuantity: 3, availableQuantity: 3 };
    await makes(bench, by("one there is less of"), post(bench, seen(left, { quantityCap: 3 })), here);
    // One that Marketplace has heard more of than Inventory's own record says.
    const ahead = await recorded(bench);
    items.push(ahead.itemId);
    for (const side of sides)
      await insert(bench.databases.on(side, context), "marketplace_supply_items", {
        item_id: ahead.itemId,
        account_id: account,
        catalog_catalog_item_id: ahead.shown.catalogItemId,
        product_id: ahead.shown.productId,
        storage_location_id: ahead.shown.storageLocationId,
        total_quantity: 4,
        last_stream_version: 9,
      });
    await makes(bench, by("one more is known of"), post(bench, seen(ahead.shown, { quantityCap: 4 })), here);
    // A place Inventory's own events have reached stays as they left it, and one they have not does not.
    for (const [version, name, kept] of [
      [3, "Attic", 1],
      [0, "Cellar", 0],
      [null, "Loft", 0],
    ] as const) {
      const placed = await recorded(bench);
      items.push(placed.itemId);
      const storageLocationId = placed.shown.storageLocationId as string;
      for (const side of sides)
        await insert(bench.databases.on(side, context), "marketplace_supply_locations", {
          storage_location_id: storageLocationId,
          account_id: account,
          name,
          ship_from_code: "SF-9",
          ship_from_address: { ...address, city: "Elsewhere" },
          last_stream_version: version,
          updated_at: "2026-01-02T03:04:05.000Z",
        });
      await makes(bench, by(`one from the ${name}`), post(bench, seen(placed.shown)), here);
      const rows = await compare.rows(
        by(`where the ${name} is`),
        (side) => bench.databases.on(side, context),
        `SELECT (to_jsonb(place) - CASE WHEN last_stream_version > 0 THEN '' ELSE 'updated_at' END)::text AS row
          FROM marketplace_supply_locations place
          WHERE storage_location_id = '${storageLocationId}' AND name = '${name}' AND ship_from_code = 'SF-9'`,
      );
      compare.note(by(`the ${name}`), rows === kept ? null : `is there ${rows} times`);
    }
    await supplied(bench, by("what is listed"), items);

    // What becomes of an item later does not change what is told of its listing.
    await counted(bench, first.itemId, -5);
    await makes(bench, by("the first again, when it is gone"), first.ask, there, 0);
    await bench.sync();
    await supplied(bench, by("what is listed, at last"), items);
    await compare.same(by("the page of the first"), 200, bench.at(`${all}/${idOf(first.answers)}`, seller));
  }
}

/** A page that shows what is not so, or what no page shows. */
export async function shownRefusals(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const { itemId, shown } = await recorded(bench, { holds: [2] });
  const theirs = await recorded(bench, { by: accounts.owner });
  const archived = await recorded(bench, { isArchived: true });
  const misplaced = await recorded(bench, { at: id("loc", 899) });
  // Another account has a row of Marketplace's under the id of this one, and under that of the next one's place.
  const mixed = await recorded(bench);
  const crowded = await recorded(bench);
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    await insert(db, "marketplace_supply_items", {
      item_id: mixed.itemId,
      account_id: accounts.owner,
      catalog_catalog_item_id: card(cards.whole),
      product_id: product(cards.whole),
      storage_location_id: places.shop,
      total_quantity: 1,
    });
    await insert(db, "marketplace_supply_locations", {
      storage_location_id: crowded.shown.storageLocationId,
      account_id: accounts.owner,
      name: "Theirs",
      ship_from_code: "SF-0",
      ship_from_address: address,
    });
  }
  const lookup = { status: "verified", source: "usps", checkedAt: "2026-12-01T00:00:00Z", suggestedAddress: null };
  const looked = (more: Row) => ({ shipFromAddress: { ...address, verification: { ...lookup, ...more } } });
  const sent = (more: Row) => ({ shipFromAddress: { ...address, ...more } });
  const each = (name: string, values: readonly unknown[]) => values.map((value) => ({ [name]: value }));
  await storing(bench, "what no page shows", 0, async () => {
    for (const [reason, wrong] of [
      [
        noField,
        [
          { other: null },
          { selectedOptions: [{ ...raw[0], label: "Raw" }] },
          { gradedCard: psa({ label: 1 }) },
          { gradedCard: psa({ population: { other: 1 } }) },
          sent({ more: 1 }),
          looked({ more: 1 }),
          looked({ suggestedAddress: { ...address, more: 1 } }),
        ],
      ],
      [
        noSnapshot,
        [
          ...each("catalogItemId", ["", "inv_x", 7, null]),
          ...each("productId", [null, "", "x::", card(cards.whole), product(cards.slab)]),
          ...each("totalQuantity", [-1, 1.5, "five", "", "+5", true, 9_007_199_254_740_992]),
          ...each("availableQuantity", ["", "3.0", -3, {}]),
          ...each("storageLocationId", [null, "x", 7]),
          ...each("inventoryItemId", ["x", 7, null]),
          ...each("acquisitionCostAmount", ["-1", "ten", 4.5, "1.005", null]),
          ...each("acquisitionCostCurrencyCode", ["usd", "US", 7]),
          ...[
            { grade: 10 },
            { gradingCompany: null },
            { conditionDescriptors: null },
            { conditionDescriptors: [1] },
          ].map((more) => ({ gradedCard: psa(more) })),
          ...[{ name: " " }, { country: null }, { phone: 7 }, { verification: "yes" }].map(sent),
          ...[
            { status: "sent" },
            { source: "" },
            { checkedAt: "soon" },
            { messages: [1] },
            { buyerDecision: "no" },
            { suggestedAddress: { ...address, city: "" } },
          ].map(looked),
          // What Inventory does not record.
          { totalQuantity: 6 },
          { totalQuantity: null },
          { availableQuantity: 4 },
          { storageLocationId: places.shop },
          { productId: `${product(cards.whole)}form:raw` },
          { catalogItemId: card(cards.slab), productId: product(cards.slab) },
          archived.shown,
        ],
      ],
      [noId, each("inventoryItemId", oddItems)],
      [noItem, [theirs.shown, misplaced.shown, mixed.shown, crowded.shown, { inventoryItemId: "inv_unknown" }]],
    ] as const satisfies readonly (readonly [string, readonly Row[]])[])
      for (const [n, change] of wrong.entries())
        await refused(bench, `shown: ${reason} ${n}`, reason, post(bench, seen({ ...shown, ...change })));
    await refused(bench, "a list with something in it", noField, post(bench, seen([shown])));
    await refused(bench, "more than what nobody holds", no, post(bench, seen(shown, { quantityCap: 4 })));
    // Without an address it counts as not shown, and Marketplace does not know the item.
    for (const [n, none] of [null, "", "{", 7, {}, [], "null", { ...shown, shipFromAddress: null }].entries())
      await refused(bench, `nothing shown ${n}`, noItem, post(bench, seen(none, { inventoryItemId: itemId })));
  });
  await align(bench);
  // As text, with what native cannot hold.
  const half = JSON.stringify({ ...shown, storageLocationName: "HALF" }).replace("HALF", "\\ud800");
  await compare.alone("half of a surrogate pair", "native", post(bench, seen(half)), "front", 400);
  // What Inventory has does not hold together.
  const damaged = await recorded(bench, { total: 2, holds: [2, 1] });
  const odd = await recorded(bench);
  await counted(bench, odd.itemId, 1, { tenantId: "tnt_other" });
  const free = { ...damaged.shown, availableQuantity: undefined };
  await storing(bench, "items that cannot be read", 0, async () => {
    await compare.same("one that more is held of than there is", 500, post(bench, seen(free)));
    await compare.same("one with an event of another tenant", 500, post(bench, seen(odd.shown)));
  });
  await align(bench);
}

/** No form prepares a listing, so a name that one did prepare is not a listing's. */
export async function createPrepared(bench: Bench) {
  await begin(bench);
  for (const [here, there] of doors) {
    const one = await stocked(bench, 9);
    const idempotencyKey = `${attempt()}_updateListingQuantityCap`;
    const wanted = { hash: "0".repeat(64), target: listing(1), family: "listing.update-quantity", of: "listing" };
    await settings.prepare(bench, idempotencyKey, "prepared", wanted);
    const name = `a listing under the name of a quantity, ${here}`;
    const ask = post(bench, of(one, { idempotencyKey }));
    await storing(bench, name, 0, () => refused(bench, name, taken, ask, { status: 409, door: there }));
    await align(bench);
    for (const end of ["_createListing", "_updateListingQuantityCap", "_"]) {
      const body = of(one, { idempotencyKey: `${attempt()}${end}` });
      await makes(bench, `a listing under a name with ${end}, ${here}`, post(bench, body), here);
    }
  }
  await bench.sync();
}

const boundary = "parity-1";
const formOf = (fields: Row) => {
  const parts = Object.entries(fields).map(
    ([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`,
  );
  return Buffer.from(`${parts.join("")}--${boundary}--\r\n`);
};
/** What comes as a form, with photos or without, is the TypeScript API's, and makes the same listing. */
export async function formsSent(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const body = of(await stocked(bench, 9));
  const typed = (type: string) => post(bench, formOf(body), { "content-type": `${type}; boundary=${boundary}` });
  const relayed = { relayed: true } as const;
  const first = await storing(bench, "a listing sent as a form", 2, () =>
    compare.same("a listing sent as a form", 201, typed("multipart/form-data"), relayed),
  );
  await makes(bench, "the same, not as a form", post(bench, body), "front", 0, draft({ id: idOf(first) }));
  await storing(bench, "the form again", 0, async () => {
    await compare.same("the form again", 201, typed("multipart/form-data"), relayed);
    // In capitals it is none.
    await refused(bench, "a form in capitals", "validation_failed", typed("Multipart/Form-Data"));
  });
  await bench.sync();
}

/** Requests that rest on a listing that is not there yet are settled before it is. */
export async function createDecidedOn(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const [typescript, native] = await Promise.all(sides.map((side) => own.storeOf(bench, side)));
  if (typescript!.incarnation !== native!.incarnation) compare.twins.pair(typescript!.incarnation, native!.incarnation);
  for (const [here] of doors) {
    const listingIdOverride = `lst_decided_${here}`;
    const request = `a request before a listing, ${here}`;
    const opening = await Promise.all(sides.map((side) => own.decide(bench, side, listingIdOverride, request)));
    const ask = post(bench, of(await stocked(bench, 9), { listingIdOverride }));
    const lost = `a listing before anyone can say how a request ends, ${here}`;
    await storing(bench, lost, 0, () => compare.same(lost, 500, ask, { door: here }));
    await align(bench);
    for (const open of opening) await open();
    await makes(bench, `a listing after a request, ${here}`, ask, here);
    await own.settled(bench, request, "ABORTED");
  }
  await bench.sync();
}

/** The host dies while a listing is stored, or when all of it is, and a caller leaves before the answer. */
export async function createBroken(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const made = 201;
  const kinds = strikes.deaths("marketplace.listing.created");
  for (const [n, death] of kinds.entries()) {
    const ask = post(bench, of(await stocked(bench, 9)));
    await strikes.dies(bench, death, ask, 500, made);
    const before = await events(bench);
    const name = `a listing after a death at ${death[0]}`;
    for (const door of ["front", "back"] as const) await compare.same(`${name}, ${door}`, 201, ask, { door });
    const more = (await events(bench)) - before;
    compare.note(name, more === (n === 0 ? 2 : 0) ? null : `stored ${more} events`);
    await align(bench);
  }
  const left = post(bench, of(await stocked(bench, 9)));
  await strikes.leaves(bench, kinds[0][1], left, 2, made);
  await storing(bench, "the listing of a caller who left", 0, () =>
    compare.same("the listing of a caller who left", 201, left, { door: "back" }),
  );
  await bench.sync();
}

/** Another listing of the item is stored between the read of a new one and its write. */
export async function createHeldUp(bench: Bench) {
  const { compare, databases } = bench;
  await begin(bench);
  const eventType = "marketplace.inventory-listings.registered";
  for (const [name, more] of [
    ["a listing behind another of its item", {}],
    ["one of all there is behind another", { quantityCap: null }],
  ] as const) {
    const one = await stocked(bench, 9);
    const streamId = `marketplace.inventory-listing-capacity-${one}`;
    const hold = (client: PgPoolClient, side: Side) => {
      const store = createPostgresEventStore({ pool: databases.on(side, context) });
      const payload = { inventoryItemId: one, listingIds: [listing(3)] };
      return store.appendToStreamsInTransaction(client, [
        { streamId, expectedVersion: 0, context: contextOf(account), events: [{ eventType, payload }] },
      ] as unknown as Parameters<typeof store.appendToStreamsInTransaction>[1]);
    };
    const ask = post(bench, of(one, more));
    await storing(bench, name, 3, () =>
      identity.blocking(
        bench,
        hold,
        async (release) => {
          const asked = compare.ask(ask);
          await identity.waiting(bench, context);
          await release();
          const answers = await asked;
          for (const side of sides) {
            const { status, text } = answers[side];
            compare.note(`${name}, ${side}`, status === 201 ? null : `is told ${status} ${text}`);
          }
          const [typescript, native] = sides.map((side) => readable(answers[side].text));
          compare.note(name, compare.twins.difference(typescript!, native!));
        },
        context,
      ),
    );
    await align(bench);
    await makes(bench, `${name}, again`, ask, "back", 0);
  }
  await bench.sync();
}

/** Everything stored on both sides. */
export async function createStored(bench: Bench) {
  await own.listingsStored(bench, null);
  for (const [table, key] of [
    ["marketplace_supply_items", "item_id"],
    ["marketplace_supply_locations", "storage_location_id"],
  ] as const) {
    const sql = `SELECT (to_jsonb(row) - 'updated_at')::text AS row FROM ${table} row ORDER BY ${key}`;
    await bench.compare.rows(table, (side) => bench.databases.on(side, context), sql);
  }
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function createRaces(bench: Bench) {
  const { compare } = bench;
  await begin(bench);
  const crowd = (name: string, asks: readonly Ask[], count: (done: number) => number) =>
    strikes.crowd(bench, name, [201, 500], asks, count);
  for (let round = 0; round < 3; round += 1) {
    const one = await stocked(bench, 50);
    const ask = post(bench, of(one));
    const answers = await crowd(
      "one listing many times",
      strikes.times(() => ask),
      () => 2,
    );
    const told = answers.filter(({ status }) => status === 201).map(({ text }) => readable(text));
    compare.note("one listing", new Set(told).size === 1 ? null : "is told as many");
    const priced = strikes.times((n) => post(bench, of(one, { priceAmount: `${n + 1}.00` })));
    await crowd("many listings of one item", priced, (done) => 2 * done);
    const { shown } = await recorded(bench, { total: 50 });
    const news = strikes.times(() => post(bench, seen(shown)));
    await crowd("many listings of an item that is new", news, (done) => 2 * done);
  }
  await strikes.gaps(bench, 1);
  await bench.sync();
}
