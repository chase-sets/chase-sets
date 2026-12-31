import { atOnce, type Bench } from "./bench";
import { accounts, insert, refusal, type CallerName } from "./callers";
import { another, count, expected, stock, times } from "./checkout-cart-changes";
import { append, listingId, toAdd, type Fact } from "./checkout-cart-fixtures";
import { offerId } from "./checkout-fixtures";
import { goodAdds, guests, lineId, ofList, seen, told } from "./checkout-list-changes";
import { guestList, list } from "./checkout-reads";
import { strike } from "./collections-failures";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { committing, inserted } from "./identity-attempts";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Taken = Readonly<{ mergedLineCount: number; commandReceipt?: Readonly<{ commitEventIds: readonly string[] }> }>;

const ended = "fulfillment.seller-shipping.anonymous-invalidated.v1";
const moved = "checkout.sell-list.line-removed";
const setUpOf = (owner: string) => `stream_id = 'fulfillment.seller-shipping-anonymous:${owner}'`;
const ends = async ({ databases }: Bench, owner: string) =>
  (await databases.on("native", "fulfillment").query(`SELECT 1 FROM event_store_events WHERE ${setUpOf(owner)}`)).rows
    .length;
const taking = (bench: Bench, owner: string, caller: CallerName = "owner") =>
  guests(bench, owner, "/merge-to-account", undefined, caller);

async function take(bench: Bench, name: string, owner: string, lines: number, caller?: CallerName) {
  const { native } = await bench.compare.same(name, 200, taking(bench, owner, caller));
  const answer = native.json<Taken>();
  expected(bench, name, answer.mergedLineCount, lines);
  return answer;
}
/** Two lines of a guest who asks for them. */
async function fill(bench: Bench, owner: string) {
  for (const minimumListingPriceAmount of ["1", "2"])
    await bench.compare.same(
      `a line at ${minimumListingPriceAmount} of ${owner}`,
      201,
      guests(bench, owner, "", { ...toAdd, attemptId: another(), minimumListingPriceAmount }),
    );
}
/** What was stored of lists before anybody asked, the same on both sides. */
async function remember(bench: Bench, histories: Readonly<Record<string, readonly Fact[]>>) {
  for (const side of sides)
    for (const [owner, history] of Object.entries(histories))
      await append(
        bench.databases.on(side, "checkout"),
        `checkout.sell-list-${owner}`,
        history,
        await count(bench, ofList(owner), side),
      );
}
/** A line for an Offer, as it was stored when the Offer was for one. */
const ofOffer = (owner: string, n: number, change: Row = {}) =>
  told(owner, n, {
    lineType: "selected-offer",
    offerId: offerId(n),
    listingId: listingId(n),
    offerPriceAmount: "7.50",
    offerPriceCurrencyCode: "USD",
    offerStreamVersion: 3,
    listingPriceAmount: "10.00",
    listingPriceCurrencyCode: "USD",
    listingStreamVersion: 4,
    quantity: 1,
    ...change,
  });

export async function callers(bench: Bench) {
  await stock(bench);
  for (const [n, [name, who]] of Object.entries(bench.fixture.callers).entries()) {
    const caller = name as CallerName;
    const owner = `anon_list-taken-by-${n}`;
    await fill(bench, owner);
    const refused = refusal(who, "a caller") ?? (caller === "checkout guest" ? 403 : null);
    for (const lines of [2, 0])
      if (refused) await bench.compare.same(`a list by ${caller}`, refused, taking(bench, owner, caller));
      else await take(bench, `${lines} lines by ${caller}`, owner, lines, caller);
    expected(bench, `the setup taken by ${caller}`, await ends(bench, owner), refused ? 0 : 1);
  }
  for (const owner of ["", "acc_1", accounts.owner, "anon_"]) await take(bench, `the list of '${owner}'`, owner, 0);
  await take(bench, "a list nobody has", "anon_no-such-list", 0);
  expected(bench, "the setup of a list nobody has", await ends(bench, "anon_no-such-list"), 1);
}

export async function every(bench: Bench) {
  const { compare, databases, sync } = bench;
  const all = "anon_list-of-all";
  for (const [name, change] of goodAdds)
    await compare.same(
      `${name} of a guest`,
      201,
      guests(bench, all, "", { ...toAdd, attemptId: another(), ...change }),
    );
  // One Offer is for three by now, and one is gone. What nobody projected yet is only in the events.
  for (const side of sides)
    await insert(databases.on(side, "checkout"), "checkout_sell_offer_pages", {
      product_id: toAdd.productId,
      catalog_catalog_item_id: toAdd.catalogItemId,
      offer_id: offerId(311),
      buyer_account_id: accounts.stranger,
      item_title: "Card",
      price_amount: "7.5",
      price_currency_code: "USD",
      quantity_requested: 3,
      created_at: ago(day),
      updated_at: ago(day),
      last_stream_version: 3,
    });
  const offers = "anon_list-of-offers";
  const both = "anon_list-in-both";
  const same = "anon_list-all-in-both";
  const sold = "anon_list-sold-from";
  const another1 = "anon_list-another-name";
  await remember(bench, {
    [offers]: [
      ofOffer(offers, 311),
      ofOffer(offers, 312, { buyerDisplayName: " Somebody ", offerPriceCurrencyCode: "usd" }),
      told(offers, 313, { offerId: offerId(311), listingId: "x" }),
    ],
    [accounts.recovery]: [told(accounts.recovery, 321, { quantity: 4 })],
    [both]: [
      told(both, 321, { quantity: 9 }),
      told(both, 322, { minimumListingPriceAmount: " 2 ", fallbackMode: "create-listing", productSummary: "Holo" }),
      told(both, 323, { minimumListingPriceAmount: undefined, itemSubtitle: " " }),
    ],
    [same]: [told(same, 321)],
    [sold]: [
      told(sold, 331),
      told(sold, 332),
      ["checkout.sell-list.line-quantity-set", { sellerAccountId: sold, lineId: lineId(332), quantity: 7 }],
      [moved, { sellerAccountId: sold, lineId: lineId(331) }],
    ],
    // Nobody writes this, and it is taken all the same.
    [another1]: [told("anon_list-other", 341)],
  });
  await sync();
  await take(bench, "every kind of line", all, await linesOf(bench, all));
  await take(bench, "every kind of line once more", all, 0);
  await take(bench, "lines for Offers", offers, 3);
  await take(bench, "a line the account has", both, 3, "recovery");
  const { commandReceipt } = await take(bench, "only a line the account has", same, 1, "recovery");
  expected(bench, "the event of that line", commandReceipt?.commitEventIds.length, 1);
  await take(bench, "a list that was changed since", sold, 1);
  await take(bench, "a list under another name", another1, 1);
  // Nobody can take it again for somebody else, also what is added to it later.
  await fill(bench, sold);
  await take(bench, "what was added later", sold, 2);
  await fill(bench, sold);
  await compare.same("what was added later, by a stranger", 500, taking(bench, sold, "stranger"));
  await take(bench, "what was added later, by a colleague", sold, 2, "manager");
  await sync();
  for (const caller of ["owner", "recovery"] as const)
    await compare.same(`the list of ${caller} that took them`, 200, bench.at(list, caller), { told: inOrderOf });
  for (const owner of [all, offers, both, sold])
    await compare.same(`what is left in ${owner}`, 200, bench.at(guestList, "nobody", seen(owner)));
}
const linesOf = async ({ databases }: Bench, owner: string) =>
  (
    await databases
      .on("native", "checkout")
      .query("SELECT 1 FROM checkout_sell_list_line_pages WHERE seller_account_id = $1", [owner])
  ).rows.length;
/** Lines taken together are of one time here, and then in the order of ids that each side minted. */
const inOrderOf = (answer: Answer) => {
  const { items, ...rest } = answer.json<{ items: readonly Row[] }>();
  const texts = items.map((item) => JSON.stringify({ ...item, line_id: "", created_at: "", updated_at: "" })).sort();
  return JSON.stringify({ ...rest, items: texts });
};

/** Lists of which nothing is taken, and what their owner is told. */
export async function refused(bench: Bench) {
  const { compare } = bench;
  const unread: Readonly<Record<string, readonly Fact[]>> = {
    "anon_list-odd": [told("anon_list-odd", 351), ["checkout.sell-list.noted", {}]],
    "anon_list-no-options": [told("anon_list-no-options", 353, { selectedOptions: null })],
  };
  const histories: Readonly<Record<string, readonly Fact[]>> = {
    ...unread,
    "anon_list-no-title": [told("anon_list-no-title", 352, { itemTitle: " " })],
    "anon_list-none-of-it": [told("anon_list-none-of-it", 354, { quantity: 0 })],
    "anon_list-older-offer": [ofOffer("anon_list-older-offer", 355, { offerStreamVersion: null })],
    "anon_list-two-currencies": [ofOffer("anon_list-two-currencies", 356, { listingPriceCurrencyCode: "EUR" })],
    "anon_list-no-listing": [ofOffer("anon_list-no-listing", 357, { listingId: null })],
  };
  await remember(bench, histories);
  for (const [owner, history] of Object.entries(histories)) {
    await compare.same(`the list ${owner}`, owner in unread ? 500 : 400, taking(bench, owner));
    expected(bench, `the events of ${owner}`, await count(bench, ofList(owner)), history.length);
    expected(bench, `the setup of ${owner}`, await ends(bench, owner), 1);
  }
  // No list of a guest has such a name.
  for (const owner of ["anon_a.b", `anon_${"x".repeat(156)}`])
    await compare.same(`the list ${owner.slice(0, 12)}`, 400, taking(bench, owner));
}

export async function kept(bench: Bench) {
  const { compare, databases, fixture, hosts, sync } = bench;
  await sync();
  const events = "SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position";
  for (const context of ["checkout", "fulfillment"] as const) {
    const rows = await compare.rows(`events of ${context}`, (side) => databases.on(side, context), events);
    compare.note(`events of ${context} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const secret of [...fixture.secrets, "anon_list", offerId(311), toAdd.catalogItemId])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
}

/** Many take one list at once, half of them at either host. Each line arrives once. */
export async function crowds(bench: Bench) {
  const owner = "anon_list-crowd";
  await fill(bench, owner);
  // The two sides store in an order of their own from here on.
  for (const [context, isStored] of strikes) await fill(bench, struck(context, isStored));
  const answers = await atOnce(
    bench,
    "one list many times",
    [200, 409],
    times(() => taking(bench, owner)),
  );
  const taken = answers.filter(({ status }) => status === 200).map((answer) => answer.json<Taken>().mergedLineCount);
  expected(
    bench,
    "whoever took any",
    taken.some((lines) => lines > 0),
    true,
  );
  // The TypeScript stores each line by itself, and may have left some of them.
  for (const side of sides) await bench.compare.alone("the list afterwards", side, taking(bench, owner), "front", 200);
  await bench.compare.alone("the list in the end", "native", taking(bench, owner), "front", 200);
  const lines = `event_type = 'checkout.sell-list.line-added' AND payload->>'lineId' IN
    (SELECT payload->>'lineId' FROM event_store_events WHERE ${ofList(owner)})`;
  expected(bench, "the lines the guest had", await count(bench, `${ofList(owner)} AND ${lines}`), 2);
  expected(bench, "the lines that arrived", await count(bench, `${ofList(accounts.owner)} AND ${lines}`), 2);
  expected(bench, "the lines that left", await count(bench, `${ofList(owner)} AND event_type = '${moved}'`), 2);
  expected(bench, "the setup of the list", await ends(bench, owner), 1);
}

const strikes = [
  ["fulfillment", false],
  ["fulfillment", true],
  ["checkout", false],
  ["checkout", true],
] as const;
const struck = (context: string, isStored: boolean) => `anon_list-struck-${context}-${isStored}`;

export async function failures(bench: Bench) {
  for (const [context, isStored] of strikes) {
    const name = `${isStored ? "as" : "before"} ${context} stores it`;
    const owner = struck(context, isStored);
    const last = context === "checkout" ? moved : ended;
    const write = isStored ? committing(last) : inserted(last);
    await strike(bench, context, name, taking(bench, owner), write, isStored);
    const isTaken = context === "checkout" && isStored;
    const left = async () => (await count(bench, ofList(owner))) - 2;
    expected(bench, `${name}: lines that left`, await left(), isTaken ? 2 : 0);
    for (const [door, lines] of [
      ["front", isTaken ? 0 : 2],
      ["back", 0],
    ] as const) {
      const again = await bench.compare.alone(`${name}, again`, "native", taking(bench, owner), door, 200);
      expected(bench, `${name}, by ${door}`, again.json<Taken>().mergedLineCount, lines);
    }
    expected(bench, `${name}: lines that left in the end`, await left(), 2);
    expected(bench, `${name}: the setup`, await ends(bench, owner), 1);
  }
}
