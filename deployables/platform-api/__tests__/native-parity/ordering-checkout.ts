import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { strike } from "./collections-failures";
import { Comparison, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { startTypeScriptApi } from "./hosts";
import * as held from "./identity-attempts";
import { buyer, checkouts, offer, orders, product, sellers, type Thing } from "./ordering-checkout-fixtures";
import { postage } from "./ordering-reads";
import { align, context, count, everywhere, failure, refused } from "./ordering-writes";
import { source, streamOf } from "./ordering-writes-fixtures";
import { ago, day, hour } from "./times";

type Line = Readonly<Record<string, unknown>>;
type Made = Readonly<{
  orderIds: readonly string[];
  orderedLines?: readonly Readonly<{ lineKey: string; quantity: number }>[];
  rejectedSellerAccountIds: readonly string[];
  status: string;
}>;
type Preview = Readonly<{
  revision: string;
  readyLineKeys: readonly string[];
  unavailableLines: readonly Readonly<{ reason: string }>[];
  sellerGroups: readonly Readonly<{ sellerAccountId: string }>[];
  changes?: readonly string[];
  authenticityCheckOffer: Readonly<{ quote_fingerprint: string }> | null;
}>;

const confirmPath = "/account/purchases/checkout";
const previewPath = `${confirmPath}/preview`;
const notNow = "Nothing was ordered. This listing can't be bought right now. Choose another one, then try again.";
const nothing = "No checkout lines are currently fulfillable.";
const busy = "Checkout order creation is already in progress.";
const reached = "Listing purchase limit reached for this customer account.";
const signIn = "Sign in is required to confirm checkout for listings with daily or customer purchase limits.";
const few = "Not enough active supply is available for Card counted.";
const noText = { toString: 1 };

/** A line for one listing, and one for whatever is best. */
export const locked = (thing: Thing, quantity = 1, n = 1, more: Line = {}): Line => ({
  cartLineId: `cli_${thing}_${n}`,
  listingId: offer(thing, n),
  lockedListingId: offer(thing, n),
  fulfillmentMode: "locked-listing",
  ...described(thing),
  quantity,
  ...more,
});
export const open = (thing: Thing, quantity = 1, more: Line = {}): Line => ({
  cartLineId: `cli_${thing}`,
  listingId: null,
  fulfillmentMode: "optimize",
  ...described(thing),
  quantity,
  ...more,
});
const described = (thing: Thing) => ({
  catalogItemId: product(thing).split("::")[0],
  productId: product(thing),
  itemTitle: `Asked ${thing}`,
  itemSubtitle: null,
  selectedOptions: [{ dimensionId: " condition ", optionId: " asked " }],
  productSummary: null,
});

const body = (n: number, lines: readonly unknown[], more: Line = {}): Line => ({
  checkoutSessionId: source(n),
  sourceType: "cart-checkout",
  shippingOption: "standard",
  shippingAddress: buyer,
  optimizationGoal: "lowest-total",
  lines,
  ...more,
});
const post = ({ at }: Bench, path: string, what: unknown, caller: CallerName = "owner") =>
  at(path, caller, { method: "POST", body: what });
const must = ({ compare }: Bench, name: string, is: unknown, right: unknown) =>
  compare.note(name, is === right ? null : `is ${String(is)}, not ${String(right)}`);

const noMeasure = "Product measurements are required before checkout can be confirmed.";
const noQuantity = "Checkout quantity must be a positive whole number.";
const noObject = "Send the checkout as a JSON object.";
const unreadable = "Part of this checkout can't be read. Go back to your cart and start again.";
const tooMany = "A checkout is limited to 250 products.";
const tooLarge = "This cart is too large to check out at once. Remove some items, check out, and then buy the rest.";

/** Everything that changes what a checkout would be, asked of both sides and of the host behind. */
export async function previews(bench: Bench) {
  const { compare } = bench;
  await everyCaller(bench, "a caller", [
    ["POST", previewPath, 400],
    ["POST", previewPath, 200, { body: body(1, [locked("plain")]) }],
    ["POST", confirmPath, 400],
  ]);
  const many = [locked("plain", 2), open("another"), locked("locks", 3), open("many", 5), open("spread", 4)];
  for (const [name, asked, ready] of [
    ["one card", body(1, [locked("plain")]), 1],
    ["one that is not chosen", body(1, [open("plain")]), 1],
    ["several of two sellers", body(1, many), 5],
    ["the same in few parcels", body(1, many, { optimizationGoal: "fewest-shipments" }), 5],
    ["without an address", body(1, many, { shippingAddress: undefined }), 5],
    ["with an address that is nothing", body(1, many, { shippingAddress: "home" }), 5],
    ["with an address without anything", body(1, many, { shippingAddress: {} }), 5],
    ["to where it takes long", body(1, many, { shippingAddress: { ...buyer, state: "HI", country: "us" } }), 5],
    ["expedited", body(1, many, { shippingOption: "expedited" }), 5],
    ["priority, bought now", body(1, [locked("plain", 5)], { shippingOption: " priority ", sourceType: "buy-now" }), 1],
    ["one of stock that somebody holds", body(1, [locked("plain", 6)]), 0],
    ["one listing twice", body(1, [locked("plain", 3), locked("plain", 3, 1, { cartLineId: "cli_more" })]), 1],
    [
      "one line without an id twice",
      body(1, [open("many", 1, { cartLineId: null }), open("many", 2, { cartLineId: null })]),
      2,
    ],
    ["fees that differ", body(1, [locked("locks", 1), open("locks", 2)]), 2],
    ["fees that are recorded wrong", body(1, [locked("oddLocks", 3)]), 1],
    ["one that costs enough for a check", body(1, [locked("dear")]), 1],
    ["several that do", body(1, [locked("dear", 4), locked("another")]), 2],
    ["two of an order at most", body(1, [locked("perOrder", 2)]), 1],
    ["three of an order at most of two", body(1, [locked("perOrder", 3)]), 0],
    ["three of an order at most of two, not chosen", body(1, [open("perOrder", 3)]), 0],
    ["three of a day", body(1, [locked("perDay", 3)]), 1],
    ["four of a day at most of three", body(1, [locked("perDay", 4)]), 0],
    ["three of a buyer", body(1, [locked("perAccount", 3)]), 0],
    ["one nobody sells", body(1, [open("withheld"), locked("withheld")]), 0],
    ["one in other money", body(1, [open("foreign")]), 0],
    ["one of a seller who is full", body(1, [open("signal")]), 0],
    ["one sold of those that cannot be", body(1, [open("withheld"), locked("plain")]), 1],
    ["one that is free", body(1, [locked("free")]), 1],
    ["one whose fee takes all", body(1, [locked("taken")]), 1],
    ["one without a title", body(1, [locked("untitled")]), 1],
    ["one from nowhere", body(1, [locked("nowhere")]), 0],
    ["one from nowhere, not chosen", body(1, [open("nowhere"), locked("plain")]), 1],
    ["the other one of a thing from nowhere", body(1, [open("elsewhere")]), 1],
    ["two of a thing, one from nowhere", body(1, [locked("elsewhere"), locked("elsewhere", 1, 2)]), 1],
    ["one that is graded", body(1, [locked("graded")]), 1],
    ["one that is one's own", body(1, [locked("own")]), 1],
    ["many that weigh much", body(1, [locked("heavy", 80)]), 1],
    [
      "many of both",
      body(1, [locked("heavy", 9), locked("plain", 2), locked("graded", 6)], { shippingOption: "expedited" }),
      3,
    ],
    ["a text of them", body(1, [locked("plain", 1, 1, { quantity: " 2 " })]), 1],
    ["nothing at all", body(1, []), 0],
    ["no lines", body(1, [], { lines: null }), 0],
    ["a listing nobody has", body(1, [locked("plain", 1, 9)]), 0],
    ["a listing of another thing", body(1, [locked("plain", 1, 1, { productId: product("another") })]), 0],
    ["a line that names no listing", body(1, [locked("plain", 1, 1, { listingId: null, lockedListingId: " " })]), 0],
    ["the last held", body(checkouts.holds, [locked("held", 2)]), 1],
    ["one of what is held", body(checkouts.holds, [locked("held", 1)]), 0],
    ["the last held, bought now", body(checkouts.boughtNow, [open("held", 2)], { sourceType: "buy-now" }), 1],
    ["the last held, by the wrong way", body(checkouts.boughtNow, [open("held", 2)]), 0],
    ["what was held", body(checkouts.expired, [open("held", 2)]), 0],
    ["what an ended one held", body(checkouts.ended, [open("held", 2)]), 0],
    ["what another holds", body(checkouts.ofAnother, [open("held", 2)]), 0],
    // Four units are priced in every way there is, and five are too many for that.
    ["few enough ways", body(1, [open("wide", 4)]), 1],
    ["few enough ways in few parcels", body(1, [open("wide", 4)], { optimizationGoal: "fewest-shipments" }), 1],
    ["too many ways", body(1, [open("wide", 5)]), 1],
    ["too many ways in few parcels", body(1, [open("wide", 9)], { optimizationGoal: "fewest-shipments" }), 1],
    ["too many ways of several", body(1, [...many, open("wide", 7)]), 6],
    ["some beside a locked one", body(1, [open("wide", 6), locked("wide", 2, 3), locked("wide", 1, 8)]), 3],
    ["all there are beside a locked one", body(1, [locked("wide", 1, 2), open("wide", 27)]), 2],
    ["more than there are beside a locked one", body(1, [locked("wide", 1, 2), open("wide", 28)]), 1],
  ] as const satisfies readonly (readonly [string, Line, number])[])
    for (const door of ["front", "back"] as const) {
      const { native } = await compare.same(name, 200, post(bench, previewPath, asked), { door });
      if (native.status === 200) must(bench, name, native.json<Preview>().readyLineKeys.length, ready);
    }

  for (const [name, line, message] of [
    [
      "more than there are fees for",
      locked("locks", 4),
      `Listing ${offer("locks")} does not have enough fee-locked units.`,
    ],
    ["one whose fee is more than its price", locked("overtaken"), notNow],
    ["one nobody measured", locked("unmeasured"), noMeasure],
    ["half of one", locked("plain", 0.5), noQuantity],
    ["none", locked("plain", 0), noQuantity],
    ["fewer than none", open("plain", -1), noQuantity],
    ["a word of them", locked("plain", 1, 1, { quantity: "two" }), noQuantity],
    ["no number of them", open("withheld", 1, { quantity: null }), noQuantity],
  ] as const)
    await refused(bench, name, post(bench, previewPath, body(1, [locked("another"), line])), message);

  for (const [name, asked, message] of [
    [
      "a source nobody knows",
      body(1, [], { sourceType: "cart" }),
      "Ordering checkout source must be cart-checkout or buy-now.",
    ],
    ["a way nobody knows", body(1, [], { shippingOption: "pigeon" }), "Shipping option is not supported."],
    ["a line that is nothing", body(1, [null]), unreadable],
  ] as const) {
    await refused(bench, name, post(bench, previewPath, asked), message);
    await refused(bench, `${name}, confirmed`, post(bench, confirmPath, asked), message);
  }
  for (const [name, asked] of [
    ["an id that is no text", body(1, [], { checkoutSessionId: noText })],
    ["a street that is no text", body(1, [], { shippingAddress: { line1: noText } })],
    ["a number that is none", body(1, [open("plain", 1, { quantity: noText })])],
  ] as const)
    for (const path of [previewPath, confirmPath])
      await refused(bench, `${name} at ${path}`, post(bench, path, asked), unreadable);

  const lines = (count: number, last = open("withheld")) => [
    ...Array.from({ length: count - 1 }, () => open("withheld")),
    last,
  ];
  for (const [name, asked, message] of [
    ["null", "null", noObject],
    ["a list", "[]", noObject],
    ["a number", "7", noObject],
    ["a text", '"chk"', noObject],
    ["no JSON", "{", noObject],
    ["nothing", "", noObject],
    ["a line too many", body(1, lines(251)), tooMany],
    ["a line too many, and none of the last", body(1, lines(251, open("withheld", 0))), tooMany],
    ["as many lines as there may be, and none of the last", body(1, lines(250, open("withheld", 0))), noQuantity],
  ] as const)
    for (const path of [previewPath, confirmPath])
      await refused(bench, `${name} at ${path}`, post(bench, path, asked), message);
  await compare.same("as many lines as there may be", 200, post(bench, previewPath, body(1, lines(250))));
}

/** What a buyer is told has nothing of a failure's own words. */
const silent = (text: string) =>
  /22021|invalid byte|out of range|does not exist|Cannot read|is not a/u.exec(text)?.[0] ?? null;

/** What cannot be read for one line stops that line alone, and the buyer is not told what the failure said. */
export async function unchecked(bench: Bench) {
  const { compare, databases, native } = bench;
  const says = "We couldn't check this item right now. Try again shortly.";
  const looked = async (name: string, lines: readonly Line[], ready: number) => {
    for (const door of ["front", "back"] as const) {
      const { native: told } = await compare.same(name, 200, post(bench, previewPath, body(1, lines)), { door });
      compare.note(name, silent(told.text));
      if (told.status !== 200) continue;
      const { readyLineKeys, unavailableLines } = told.json<Preview>();
      must(bench, name, readyLineKeys.length, ready);
      const reasons = new Set(unavailableLines.map(({ reason }) => reason));
      must(bench, `what is said of ${name}`, [...reasons].join(), says);
    }
  };
  const beside = [locked("plain"), open("another")];
  const unread = locked("many", 1, 1, { lockedListingId: "lst\0" });
  await looked("a listing the database refuses", [...beside, unread], 2);
  await looked("a product the database refuses", [open("many", 1, { productId: "p\0" }), ...beside], 2);
  for (const [name, option] of [
    ["an option that is nothing", null],
    ["an option without a name", { dimensionId: null, optionId: "x" }],
    ["an option that is a text", "x"],
    ["an option that is a number", { dimensionId: "d", optionId: 1 }],
  ] as const)
    await looked(name, [open("many", 1, { selectedOptions: [option] }), ...beside], 2);
  await looked("nothing but what cannot be read", [unread], 0);
  for (const [name, line] of [
    ["one that cannot be read, confirmed", unread],
    ["one without an option, confirmed", open("many", 1, { selectedOptions: [null] })],
  ] as const) {
    const asked = post(bench, confirmPath, body(150, [line]));
    await refused(bench, name, asked, nothing);
    compare.note(name, silent((await compare.same(name, 400, asked)).native.text));
  }
  // Together they are more than an integer holds, so what this buyer has of the listing cannot be told.
  const claims = "ordering_listing_purchase_limit_claims";
  await everywhere(
    bench,
    `INSERT INTO ${claims} (claim_id, source_type, source_reference_id, buyer_account_id, listing_id, quantity)
     SELECT 'parity_' || n, 'cart-checkout', 'parity_' || n, $1, $2, 2147483647 FROM generate_series(1, 2) AS n`,
    [accounts.owner, offer("perDay")],
  );
  await looked("one whose limit cannot be read", [...beside, locked("perDay")], 2);
  await everywhere(bench, `DELETE FROM ${claims} WHERE claim_id LIKE 'parity_%'`);
  await everywhere(bench, "ALTER TABLE ordering_market_listing_inputs RENAME TO parity_gone");
  await looked("no listing can be read", [...beside, unread], 0);
  await everywhere(bench, "ALTER TABLE parity_gone RENAME TO ordering_market_listing_inputs");

  // A connection that ends is replaced once. The other lines are read over the new one.
  const own = databases.on("native", context);
  await own.query("CREATE SEQUENCE parity_reads");
  await own.query(`CREATE FUNCTION parity_ends() RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER AS $$
    SELECT CASE WHEN nextval('parity_reads') = ANY(string_to_array(obj_description('parity_reads'::regclass), ',')::bigint[])
      THEN pg_terminate_backend(pg_backend_pid()) ELSE true END $$`);
  await own.query("ALTER TABLE ordering_account_pages RENAME TO parity_gone");
  await own.query("CREATE VIEW ordering_account_pages AS SELECT * FROM parity_gone WHERE parity_ends()");
  await own.query("GRANT SELECT ON ordering_account_pages TO platform_api_native");
  const ending = async (reads: string) => {
    await own.query("SELECT setval('parity_reads', 1, false)");
    await own.query(`COMMENT ON SEQUENCE parity_reads IS '${reads}'`);
  };
  const asked = post(bench, previewPath, body(1, beside));
  await ending("1");
  const again = await compare.alone("a connection that ends", "native", asked, "front", 200);
  must(bench, "a connection that ends", again.json<Preview>().readyLineKeys.length, 2);
  await ending("1,2");
  await compare.alone("two connections that end", "native", asked, "front", 500);
  // The one that replaced the first is not replaced again, whichever line it is lost at.
  await ending("1,3");
  await compare.alone("a second connection that ends later", "native", asked, "front", 500);
  await own.query("DROP VIEW ordering_account_pages");
  await own.query("ALTER TABLE parity_gone RENAME TO ordering_account_pages");
  await own.query("DROP FUNCTION parity_ends()");
  await own.query("DROP SEQUENCE parity_reads");

  const said = native().log().split("A checkout line could not be checked.").length - 1;
  compare.note("the log", said > 0 ? null : "does not say why a line was left out");
  await compare.same("all of them again", 200, post(bench, previewPath, body(1, [...beside, locked("perDay")])));
}

/** What there is of an order that is confirmed for the first time. */
async function made(bench: Bench, name: string, asked: Line, number: number, caller: CallerName = "owner") {
  const { native } = await bench.compare.same(name, 201, post(bench, confirmPath, asked, caller));
  if (native.status === 201) must(bench, `the orders of ${name}`, native.json<Made>().orderIds.length, number);
  return native;
}

const idsOf = (answer: Answer) => answer.json<Made>().orderIds.join();
/** The lines that orders hold, or nothing where nobody noted them. */
const linesOf = (answer: Answer) =>
  answer
    .json<Made>()
    .orderedLines?.map(({ lineKey, quantity }) => `${quantity} ${lineKey}`)
    .join();

/** Checkouts that are confirmed, each again at both hosts, and what cannot be confirmed. */
export async function confirms(bench: Bench) {
  const { compare } = bench;
  for (const [n, name, lines, number, more, caller] of [
    [101, "one card", [locked("plain")], 1],
    [102, "one that is not chosen", [open("plain")], 1, { sourceType: "buy-now" }],
    [103, "several of two sellers", [open("plain", 2), locked("another"), open("many", 4)], 2],
    [104, "few parcels", [open("many", 3), open("spread", 2)], 1, { optimizationGoal: "fewest-shipments" }],
    [105, "expedited", [open("locks", 3), locked("plain", 1)], 1, { shippingOption: "expedited" }],
    [106, "one that costs enough for a check", [locked("dear", 2)], 1],
    [107, "a variant", [locked("variant"), locked("another")], 2, { shippingOption: "priority" }],
    [123, "the other one of a thing from nowhere", [open("elsewhere")], 1],
    [108, "one without a title", [locked("untitled")], 1],
    [116, "one without any title", [locked("untitled", 1, 1, { itemTitle: " " })], 1],
    [109, "one that is graded", [locked("graded", 2)], 1],
    [110, "many that weigh much", [locked("heavy", 60)], 1],
    [111, "one of those that cannot be", [open("withheld"), locked("plain")], 1],
    [112, "a guest's", [locked("plain")], 1, {}, "checkout guest"],
    [113, "a seller's own two", [locked("plain"), locked("plain")], 1, {}, "stranger"],
    [114, "fees that are recorded wrong", [locked("oddLocks", 3)], 1],
    [
      115,
      "one to a country of one letter",
      [locked("plain")],
      1,
      { shippingAddress: { ...buyer, country: "Z", email: "x" } },
    ],
    [checkouts.holds, "what it holds", [locked("held", 2)], 1],
    [checkouts.boughtNow, "what it holds, bought now", [open("held", 2)], 1, { sourceType: "buy-now" }],
    [checkouts.ended, "one that ended", [locked("plain")], 1],
    [117, "too many ways", [open("wide", 5), locked("plain")], 2],
    [118, "too many ways in few parcels", [open("wide", 6)], 2, { optimizationGoal: "fewest-shipments" }],
    [119, "one that makes a large event", [locked("bulky")], 1],
    [122, "one beside one that cannot be read", [locked("plain"), locked("many", 1, 1, { lockedListingId: "\0" })], 1],
    [120, "one without an id", [locked("plain")], 1, { checkoutSessionId: "" }],
    [121, "one with a long id", [locked("plain")], 1, { checkoutSessionId: "\u00e9".repeat(300) }],
  ] as const satisfies readonly (readonly [number, string, readonly Line[], number, Line?, CallerName?])[]) {
    const asked = body(n, lines, more);
    const seen = await compare.same(`${name}, seen`, 200, post(bench, previewPath, asked, caller));
    const { revision } = seen.native.json<Preview>();
    const first = await made(bench, name, { ...asked, fulfillmentPreviewRevision: revision }, number, caller);
    for (const door of ["front", "back", "front"] as const) {
      const { native } = await compare.same(`${name}, again, ${door}`, 201, post(bench, confirmPath, asked, caller), {
        door,
      });
      must(bench, `${name}, again, ${door}`, idsOf(native), idsOf(first));
      must(bench, `the lines of ${name}, again, ${door}`, linesOf(native), linesOf(first));
    }
    // Once there are orders, nothing else of the body is looked at.
    const other = { ...asked, lines: [], shippingAddress: null };
    must(
      bench,
      `${name}, of nothing`,
      idsOf((await compare.same(`${name}, of nothing`, 201, post(bench, confirmPath, other, caller))).native),
      idsOf(first),
    );
  }
  await refused(
    bench,
    "one of another buyer",
    post(bench, confirmPath, body(101, [locked("plain")]), "stranger"),
    "Order source identity is already claimed by another buyer account.",
  );

  const before = await count(bench);
  for (const [name, lines, message, more, caller] of [
    ["nothing", [], "Checkout must contain at least one line."],
    ["nothing that can be sold", [open("withheld")], nothing],
    ["more than there is", [locked("plain", 9)], nothing],
    ["one whose fee takes all", [locked("taken")], notNow],
    ["one whose fee is more than its price", [locked("overtaken")], notNow],
    ["one that is free", [locked("free")], "Unit price must be greater than zero."],
    ["one's own", [locked("own")], "Buyer and seller accounts must be different for an order."],
    ["options that repeat", [locked("twice")], "Selected options cannot include duplicate dimensions."],
    ["one from nowhere", [locked("nowhere")], nothing],
    ["one from nowhere, not chosen", [open("nowhere")], nothing],
    ["one nobody measured", [locked("unmeasured")], noMeasure],
    ["none of it", [locked("plain", 0)], noQuantity],
    ["one and a half of it", [locked("another"), open("plain", 1.5)], noQuantity],
    ["one to nowhere", [locked("plain")], "Shipping destination name is required.", { shippingAddress: {} }],
    [
      "one that changed",
      [locked("plain")],
      "Fulfillment changed. Review the latest checkout preview before continuing.",
      { fulfillmentPreviewRevision: "old" },
    ],
    ["a limited one of a guest", [locked("perDay")], signIn, {}, "checkout guest"],
    ["one a seller has promised", [locked("promised")], nothing],
    ["one that makes too large an event", [locked("overlong")], tooLarge],
    [
      "a check nobody offers",
      [locked("plain")],
      "Authenticity check is no longer available for this order.",
      { authenticityCheckOptIn: { selected: true, quoteFingerprint: "x" } },
    ],
  ] as const satisfies readonly (readonly [string, readonly Line[], string, Line?, CallerName?])[]) {
    const asked = post(bench, confirmPath, body(150, lines, more), caller);
    const { native, typescript } = await compare.same(`${name} is refused`, 400, asked);
    const told = String(native.json<{ error?: { message: string } }>().error?.message);
    must(bench, `${name} is refused`, told, message);
    must(bench, `what ${name} leaves`, await left(bench, 150), "");
    must(bench, `what ${name} leaves on the other side`, await left(bench, 150, "typescript"), "");
    if (typescript.status !== 400) break;
  }
  must(bench, "the events of what is refused", await count(bench), before);
  // Giving back a claim leaves a row for each seller without a limit. The TypeScript API claims before it looks
  // at the lines, and this host only for what turns out too large.
  for (const side of ["typescript", "native"] as const)
    await bench.databases.on(side, context).query(withoutLimit, [[accounts.owner, sellers.usual]]);
  await align(bench);
  await made(
    bench,
    "one that changed, all the same",
    body(150, [locked("plain")], { fulfillmentPreviewRevision: "old", acknowledgedMaterialChanges: true }),
    1,
  );
}

const withoutLimit =
  "DELETE FROM ordering_seller_order_capacity_inputs WHERE seller_account_id = ANY($1) AND max_open_orders IS NULL";

/** The claims a checkout left. */
async function left({ databases }: Bench, n: number, side: Side = "native") {
  const { rows } = await databases.on(side, context).query<{ left: string }>(
    `SELECT 'source ' || status AS left FROM ordering_order_source_claims WHERE source_reference_id = $1
      UNION ALL SELECT 'limit ' || status || ' ' || quantity FROM ordering_listing_purchase_limit_claims
        WHERE source_reference_id = $1
      UNION ALL SELECT 'claimed units ' || units FROM ordering_listing_quantity_claims WHERE source_id = $1 ORDER BY 1`,
    [source(n)],
  );
  return rows.map(({ left }) => left).join();
}

/** The check a buyer wants, at the fee they saw. */
export async function checks(bench: Bench) {
  const { compare } = bench;
  const asked = body(201, [locked("dear")]);
  const seen = async (name: string) =>
    (await compare.same(name, 200, post(bench, previewPath, asked))).native.json<Preview>().authenticityCheckOffer
      ?.quote_fingerprint;
  const opted = (quoteFingerprint: unknown, selected: unknown = true) => ({
    ...asked,
    authenticityCheckOptIn: { selected, quoteFingerprint },
  });
  const first = await seen("the fee of a check");
  bench.compare.note("the fee of a check", first ? null : "is not told");
  const stale = await compare.same("a fee nobody asks", 409, post(bench, confirmPath, opted("old")));
  must(
    bench,
    "a fee nobody asks",
    stale.native.json<{ error: { code: string } }>().error.code,
    "authenticity_fee_quote_stale",
  );

  // Another fee is in force now, and another one again that cannot be read.
  for (const [n, value] of [
    [
      1,
      {
        optInThresholdAmount: "50",
        bands: [{ minOrderValueAmount: "0", category: "any", flatAmount: "5", percentageBps: 100, capAmount: "20" }],
      },
    ],
    [2, { bands: [] }],
  ] as const) {
    for (const side of sides)
      await bench.databases.on(side, "commercial-terms").query(
        `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, status, value,
            effective_from, effective_until, created_at, updated_at, stream_version)
          VALUES ($1, 'commercial-terms.authenticity-fee', 'commercial-terms', '{}', 'active', $2, $3, NULL, $3, $3, 1)`,
        [id("pol", n), JSON.stringify(value), ago((10 - n) * day)],
      );
    if (n === 2) break;
    await compare.same("the fee of before", 409, post(bench, confirmPath, opted(first)));
    const next = await seen("the next fee");
    bench.compare.note("the next fee", next && next !== first ? null : "is as before");
    await made(bench, "one that is checked", opted(next), 1);
  }
  for (const path of [previewPath, confirmPath]) {
    const another = { ...asked, checkoutSessionId: source(202) };
    const opt = { authenticityCheckOptIn: { selected: true, quoteFingerprint: "x" } };
    const ask = post(bench, path, { ...another, ...opt });
    await refused(bench, `a fee that cannot be read, ${path}`, ask, failure);
  }
  for (const side of sides)
    await bench.databases
      .on(side, "commercial-terms")
      .query("DELETE FROM platform_policy_documents WHERE document_id = $1", [id("pol", 2)]);
}

/** What an earlier confirm left: orders, some of them, or claims without any. */
export async function earlier(bench: Bench) {
  const { compare } = bench;
  const again = (n: number, lines: readonly Line[] = [locked("plain")]) => post(bench, confirmPath, body(n, lines));
  const names = (of: readonly number[]) => of.map((n) => id("ord", n)).join();
  for (const [name, n, right] of [
    ["one that is made", checkouts.made, orders.made],
    ["one that is made and says it is not", checkouts.finished, orders.finished],
  ] as const)
    for (const door of ["front", "back"] as const) {
      const { native } = await compare.same(`${name}, ${door}`, 201, again(n), { door });
      must(bench, name, idsOf(native), names(right));
      must(bench, `the lines of ${name}`, linesOf(native), undefined);
    }
  const another = "Order source identity is already claimed by another buyer account.";
  for (const [name, n, message] of [
    ["one of another buyer", checkouts.madeByAnother, another],
    ["one that another started", checkouts.ofAnother, another],
    ["one another gives back", checkouts.compensatingAnother, another],
    ["one another left", checkouts.interruptedAnother, another],
    ["one that is made in part", checkouts.inPart, busy],
    ["one somebody makes now", checkouts.busy, busy],
    ["one of nothing", checkouts.empty, failure],
    ["one of a number", checkouts.numbered, failure],
  ] as const)
    for (const door of ["front", "back"] as const) await refused(bench, name, again(n), message, door);
  must(bench, "what is claimed of one that another started", await left(bench, checkouts.ofAnother), "");
  await align(bench);

  // Its limits and the place at its seller are given back first, so the same can be bought again.
  await made(
    bench,
    "one that was interrupted",
    body(checkouts.interrupted, [locked("signal"), locked("perDay", 2), locked("perAccount", 1)]),
    2,
  );
  must(
    bench,
    "the claims of one that was interrupted",
    await left(bench, checkouts.interrupted),
    "claimed units 1,claimed units 1,claimed units 2,limit claimed 1,limit claimed 2,source created",
  );
  await made(bench, "one that was being given back", body(checkouts.compensating, [locked("plain")]), 1);
  await compare.same("one that is full again", 200, post(bench, previewPath, body(1, [locked("signal")])));
}

/** What a buyer may have of a listing, and what a seller can take. */
export async function limits(bench: Bench) {
  const { compare } = bench;
  // The interrupted checkout took two of the three of a day.
  await made(bench, "the last of a day", body(301, [locked("perDay", 1)]), 1);
  const none = post(bench, confirmPath, body(302, [locked("perDay", 1)]));
  await refused(bench, "one more of a day", none, nothing);
  await made(bench, "the last of a buyer", body(303, [locked("perAccount", 1)]), 1);
  await refused(bench, "one more of a buyer", post(bench, confirmPath, body(304, [open("perAccount", 1)])), nothing);
  await made(bench, "one of another buyer", body(305, [locked("perDay", 3), locked("perAccount", 3)]), 1, "stranger");
  // What was taken in the meantime is seen as the units are claimed.
  await everywhere(
    bench,
    "UPDATE ordering_listing_purchase_limit_usage SET day_quantity = 0, customer_account_quantity = 0 WHERE buyer_account_id = $1 AND listing_id = $2",
    [accounts.stranger, offer("perOrder")],
  );

  // What a checkout holds is there for it alone, and still counts for a limit.
  const { holdsOfDay, holdsMost, ofGuest } = checkouts;
  await refused(
    bench,
    "two of three that another holds",
    post(bench, confirmPath, body(320, [open("heldMost", 2)])),
    nothing,
  );
  await made(bench, "two of three that it holds", body(holdsMost, [locked("heldMost", 2)]), 1);
  const last = post(bench, confirmPath, body(ofGuest, [locked("heldByGuest")]), "checkout guest");
  await refused(bench, "the last of a limited one that a guest holds", last, signIn);
  await made(bench, "what it holds of a day", body(holdsOfDay, [locked("heldOfDay", 2)]), 1);
  must(
    bench,
    "what was held of a day",
    await left(bench, holdsOfDay),
    "claimed units 2,limit claimed 2,source created",
  );

  for (const n of [311, 312]) await made(bench, "one of a seller who can take two", body(n, [locked("capped")]), 1);
  await refused(bench, "one more of that seller", post(bench, confirmPath, body(313, [locked("capped")])), nothing);
  // One seller has promised the place they have, so only the other's order is made.
  const asked = body(314, [locked("promised"), locked("plain")]);
  const { native } = await compare.same("one of a seller who has promised", 201, post(bench, confirmPath, asked));
  const told = native.json<Made>();
  must(bench, "who has promised", told.rejectedSellerAccountIds.join(), sellers.promised);
  must(bench, "the orders of who has not", told.orderIds.length, 1);
  must(bench, "the lines of who has not", linesOf(native), "1 cli_plain_1");
  must(
    bench,
    "what the buyer took of who has promised",
    await left(bench, 314),
    "claimed units 1,limit released 1,source created",
  );
  await compare.same("one of a seller who has promised, again", 201, post(bench, confirmPath, asked), { door: "back" });
  // Four of a card come from two sellers, and the one who has promised has two of them.
  const split = post(bench, confirmPath, body(316, [open("shared", 4), locked("shared", 1, 2)]));
  for (const door of ["front", "back", "front"] as const) {
    const { native: part } = await compare.same(`a line that is ordered in part, ${door}`, 201, split, { door });
    must(bench, `a line that is ordered in part, ${door}`, linesOf(part), "2 cli_shared,1 cli_shared_2");
  }
  // Two places send two orders, for which this seller has no room.
  const both = body(315, [locked("fromHere"), locked("fromThere"), locked("beside")]);
  const { native: sent } = await compare.same(
    "two orders of a seller who can take one",
    201,
    post(bench, confirmPath, both),
  );
  must(bench, "who can take one", sent.json<Made>().rejectedSellerAccountIds.join(), sellers.narrow);
  await compare.same("two orders of a seller who can take one, again", 201, post(bench, confirmPath, both));
  must(
    bench,
    "what the buyer took of both sellers",
    await left(bench, 315),
    "claimed units 1,limit claimed 1,limit released 1,limit released 1,source created",
  );

  // Five are offered and an offer took two of them, once whatever tried it. What is over does not count.
  const counted = (n: number, units: number) =>
    post(bench, confirmPath, body(n, [locked("plain"), locked("counted", units)]));
  await refused(bench, "four of a listing that has three left", counted(330, 4), few);
  must(bench, "what four of three leave", await left(bench, 330), "");
  await compare.same("two of a listing that has three left", 201, counted(331, 2));
  must(bench, "the units of two of three", await left(bench, 331), "claimed units 1,claimed units 2,source created");
  await refused(bench, "two more of it", counted(332, 2), few);
  // What it claimed cannot be given back, so nobody is told that nothing was kept. A later one gives it back.
  await everywhere(
    bench,
    `CREATE FUNCTION keep_the_claim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'kept'; END $$;
      CREATE TRIGGER keep_the_claim BEFORE UPDATE ON ordering_order_source_claims
        FOR EACH ROW WHEN (NEW.status = 'compensating') EXECUTE FUNCTION keep_the_claim()`,
  );
  const kept = async (name: string, message: string, is: string) => {
    await refused(bench, name, counted(334, 2), message);
    for (const side of sides) must(bench, `${name}, ${side}`, await left(bench, 334, side), is);
  };
  await kept("two more of it, whose claims are kept", failure, "source pending");
  await kept("the same at once", busy, "source pending");
  const old = "UPDATE ordering_order_source_claims SET updated_at = $1 WHERE source_reference_id = $2";
  await everywhere(bench, old, [ago(hour), source(334)]);
  await kept("the same later, whose claims are still kept", failure, "source pending");
  await everywhere(bench, "DROP FUNCTION keep_the_claim() CASCADE");
  await kept("the same once they can be given back", few, "");
  await made(bench, "several of a listing that follows its stock", body(333, [locked("following", 3)]), 1);
  // Nothing is counted until all listings are read in.
  const ready = "UPDATE ordering_listing_quantity_start SET ready_at = $1";
  await everywhere(bench, ready, [null]);
  await compare.same("more than are left, before all are read in", 201, counted(334, 2));
  await everywhere(bench, ready, [ago(hour)]);
  await refused(bench, "one more, after all are read in", counted(335, 1), few);
}

/** Rates and a postage policy that are in force from now on. */
export async function rates(bench: Bench) {
  const { compare, at } = bench;
  const operator = (path: string, what?: unknown) => at(path, "platform admin", { method: "POST", body: what });
  const policy = await compare.same(
    "a postage policy",
    201,
    operator(postage, {
      policyVersion: "postage-checkout",
      label: "Few letters",
      maxLetterUnits: 2,
      maxLetterWeightOunces: 3.5,
      maxLetterThicknessInches: 0.25,
      maxLetterDeclaredValueAmount: 30,
      letterEnvelopeWeightOunces: 0.4,
      parcelPackagingWeightOunces: 2,
      parcelRequiredShippingOptions: ["expedited", "priority"],
      letterRequiredPhysicalFlags: [],
      parcelRequiredPhysicalFlags: ["rigid", "metal"],
      signatureRequiredShippingOptions: [],
      signatureRequiredDeclaredValueAmount: 100,
      signatureRequiredPhysicalFlags: [],
      insuranceRequiredDeclaredValueAmount: 90,
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveUntil: null,
    }),
  );
  await compare.same("a postage policy in force", 200, (side) =>
    operator(`${postage}/${policy[side].json<{ id: string }>().id}/activate`),
  );
  await bench.sync();
  await everywhere(
    bench,
    `INSERT INTO platform_policy_documents (document_id, policy_key, context_name, schema_summary, status, value,
        effective_from, effective_until, created_at, updated_at, stream_version)
      VALUES ($1, 'ordering.shipping-rates', 'ordering', '{}', 'active', $2, $3, NULL, $3, $3, 1)`,
    [
      id("pol", 3),
      JSON.stringify({
        letterAmount: "1.75",
        standardParcelAmount: "5.25",
        expeditedParcelAmount: "8.00",
        priorityParcelAmount: "11.00",
        parcelIncludedOunces: 3,
        parcelAdditionalOunceAmount: "0.40",
      }),
      ago(day),
    ],
  );
  // The TypeScript API uses the rates it read for a second.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  for (const [n, lines, shippingOption] of [
    [401, [locked("another", 3)], "standard"],
    [402, [locked("another", 2)], "standard"],
    [403, [locked("dear", 1), locked("heavy", 3)], "expedited"],
  ] as const) {
    const asked = body(n, lines, { shippingOption });
    await compare.same(`other rates, ${n}`, 200, post(bench, previewPath, asked));
    await made(bench, `other rates, ${n}, confirmed`, asked, 1);
  }
}

const renewed =
  "SELECT updated_at > created_at AS is_renewed FROM ordering_order_source_claims WHERE source_reference_id = $1";

/** The host dies while a checkout is confirmed, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const kind = "ordering.order.created";
  const limit = {
    table: "ordering_listing_purchase_limit_claims",
    on: "BEFORE INSERT ON ordering_listing_purchase_limit_claims",
    when: "NEW.quantity = 2",
  };
  for (const [n, name, write, isStored, lines, isRenewed] of [
    [501, "before its orders are stored", held.inserted(kind), false, [locked("plain")], true],
    [502, "as its orders are committed", held.committing("ordering.order.created"), true, [locked("plain")], true],
    [503, "as it claims what is limited", limit, false, [locked("perOrder", 2), locked("raced", 2)], false],
  ] as const) {
    const asked = post(bench, confirmPath, body(n, lines));
    await strike(bench, context, name, asked, write, isStored);
    if (isStored) await compare.alone(`the other side, ${name}`, "typescript", asked, "front", 201);
    else {
      must(bench, `what is left ${name}`, (await left(bench, n)).split(",").at(-1), "source pending");
      // Each step that was done has made the claim recent again.
      const { rows } = await databases.on("native", context).query<{ is_renewed: boolean }>(renewed, [source(n)]);
      must(bench, `whether the claim is renewed ${name}`, rows[0]?.is_renewed, isRenewed);
      const told = await compare.alone(`at once after one that died ${name}`, "native", asked, "back", 400);
      must(
        bench,
        `at once after one that died ${name}`,
        told.json<{ error?: { message: string } }>().error?.message,
        busy,
      );
      await databases
        .on("native", context)
        .query("UPDATE ordering_order_source_claims SET updated_at = $1 WHERE source_reference_id = $2", [
          ago(hour),
          source(n),
        ]);
    }
    await align(bench);
    for (const door of ["front", "back"] as const) {
      const { native } = await compare.same(`one that died ${name}, ${door}`, 201, asked, { door });
      must(bench, `one that died ${name}`, native.json<Made>().orderIds.length, 1);
    }
  }
  // Giving back a claim looks at each of its sellers, which leaves a row for one without a limit.
  await databases.on("native", context).query(withoutLimit, [[sellers.usual]]);
}

const crowd = 12;

/** Many at once at both hosts. The other side then does what was done here, in the same order. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  for (const [n, lines] of [
    [601, [locked("plain")]],
    [602, [locked("raced", 1), locked("another")]],
  ] as const) {
    const ask = post(bench, confirmPath, body(n, lines));
    const answers = await atOnce(
      bench,
      `checkout ${n} at once`,
      [201, 400],
      Array.from({ length: crowd }, () => ask),
    );
    const told = new Set(answers.filter(({ status }) => status === 201).map(idsOf));
    must(bench, `the orders of ${n}`, told.size, 1);
    const odd = answers.filter(({ status, text }) => status === 400 && !text.includes(busy));
    must(bench, `other refusals of ${n}`, odd.map(({ text }) => text).join(), "");
    must(bench, `the claim of ${n}`, (await left(bench, n)).split(",").at(-1), "source created");
    await compare.alone(`checkout ${n} on the other side`, "typescript", ask, "front", 201);
    await align(bench);
    await compare.same(`checkout ${n}, after all`, 201, ask);
  }

  for (const [name, start, thing, most, message] of [
    // One of the three of a day is taken, and another two by a host that died.
    ["a limit", 610, "raced", undefined, reached],
    ["a seller who can take three", 630, "crowded", 3, nothing],
    ["a listing that offers three", 650, "rushed", 3, "Not enough active supply is available for Card rushed."],
  ] as const) {
    const ask = (n: number) => post(bench, confirmPath, body(start + n, [locked(thing)]));
    const all = Array.from({ length: crowd }, (_, n) => ask(n));
    const answers: Answer[] = await atOnce(bench, name, [201, 400], all);
    const won = answers.flatMap(({ status }, n) => (status === 201 ? [n] : []));
    if (most !== undefined) must(bench, `who won ${name}`, won.length, most);
    for (const [n, { status, text }] of answers.entries())
      if (status === 400) {
        compare.note(name, text.includes(message) || text.includes(nothing) ? null : text);
        must(bench, `what ${n} left of ${name}`, await left(bench, start + n), "");
      }
    const { rows } = await native.query<{ source: string }>(
      `SELECT payload ->> 'sourceReferenceId' AS source FROM event_store_events
        WHERE event_type = 'ordering.order.created' AND payload ->> 'sourceReferenceId' = ANY($1) ORDER BY global_position`,
      [won.map((n) => source(start + n))],
    );
    const order = rows.map((row) => won.find((n) => source(start + n) === row.source)!);
    for (const n of order) await compare.alone(`${name} on the other side`, "typescript", ask(n), "front", 201);
    await align(bench);
    for (const n of [...order, ...all.keys()].slice(0, crowd))
      await compare.same(`${name}, ${n} after all`, answers[n]!.status, ask(n));
    await align(bench);
  }
}

const windows = ["x-evidence-window-id", "x-evidence-window-sub-invocation"] as const;
const windowed = (
  { at }: Bench,
  what: unknown,
  headers: Readonly<Record<string, string>> = { [windows[0]]: "0123456789abcdef0123456789abcdef" },
  caller: CallerName = "owner",
) => at(confirmPath, caller, { method: "POST", body: what, headers });

/** A confirm that names an evidence window orders nothing, whatever else is in it. */
export async function evidenceWindows(bench: Bench) {
  const { compare } = bench;
  const asked = body(830, [locked("plain")]);
  const before = await count(bench);
  const both = (value: string) => ({ [windows[0]]: value, [windows[1]]: value });
  for (const [name, headers] of [
    ["both", both("2a")],
    ["the window alone", { [windows[0]]: "2a" }],
    ["its part alone", { [windows[1]]: "2a" }],
    ["both, empty", both("")],
  ] as const)
    for (const door of ["front", "back"] as const) {
      const { native } = await compare.same(`${name}, ${door}`, 409, windowed(bench, asked, headers), { door });
      must(bench, `${name}, ${door}`, native.text, '{"error":{"code":"evidence-window-source-failed"}}');
    }
  for (const [name, what] of [
    ["nothing in it", {}],
    ["a source nobody knows", { ...asked, sourceType: "other" }],
    ["no lines", { ...asked, lines: 7 }],
    ["a line without a quantity", body(830, [{ ...locked("plain"), quantity: 0 }])],
    ["an address nobody can read", { ...asked, shippingAddress: { country: noText } }],
  ] as const)
    await compare.same(`a window and ${name}`, 409, windowed(bench, what));
  for (const [name, what] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
  ] as const)
    await refused(bench, `a window and ${name}`, windowed(bench, what), noObject);
  for (const caller of ["checkout guest", "stranger"] as const)
    await compare.same(`a window by ${caller}`, 409, windowed(bench, asked, undefined, caller));
  await compare.same("a window by nobody", 401, windowed(bench, asked, undefined, "nobody"));
  must(bench, "the events of what names a window", await count(bench), before);
  must(bench, "what is left of what names a window", await left(bench, 830), "");
}

/** Nobody checks out before launch, or learns what it would come to, whatever is asked. */
export async function closed(bench: Bench) {
  const { databases } = bench;
  const api = await startTypeScriptApi(databases.urls.typescript, false, false, undefined, false, true);
  try {
    await bench.restart({ CHASE_SETS_CHECKOUT_CLOSED: "true" });
    const { port } = bench.native();
    const ports = { typescript: { front: api.port, back: api.port }, native: { front: port, back: port } };
    const shut = { ...bench, compare: new Comparison(() => ports, false) };
    const asked = body(801, [locked("plain")]);
    const large = body(801, [locked("plain")], { more: "x".repeat(3_000_000) });
    for (const path of [previewPath, confirmPath]) {
      await everyCaller(shut, "a caller", [["POST", path, 503, { body: asked }]]);
      for (const [name, what] of [
        ["no body", ""],
        ["no JSON", "{"],
        ["null", "null"],
        ["nothing in it", {}],
        ["a large body", large],
      ] as const)
        await shut.compare.same(`${path} with ${name}`, 503, post(shut, path, what));
      await shut.compare.same(`${path} by nobody`, 401, post(shut, path, large, "nobody"));
    }
    await shut.compare.same("a window", 503, windowed(shut, asked));
    shut.compare.settle();
    must(bench, "what is left of one that was refused", await left(bench, 801), "");
  } finally {
    await api.close();
    await bench.restart();
  }
  await bench.compare.same("the same once it is open", 201, post(bench, confirmPath, body(801, [locked("plain")])));
  await align(bench);
}

/** All that is stored is the same, and nothing private is in what the native host tells others. */
export async function stored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await bench.sync();
  // A host that is asked to stop sends what it has not told yet.
  await bench.restart();
  // What the support finds an order by is made of its id.
  const page = "to_jsonb(row) - 'display_reference'";
  const place = (stream: string) =>
    `(SELECT min(global_position) FROM event_store_events WHERE stream_id = ${stream}), `;
  // Orders at once and what they say of their seller are stored in an order of their own, and the events of
  // two of them may take turns.
  const events = `split_part(stream_id, '-', 1), ${place("row.stream_id")} stream_version`;
  // Which of several requests filled the crowded seller is up to the moment, so whose trace says it is too.
  const traces = "ARRAY['trace_id', 'span_id', 'parent_span_id']";
  const event = `to_jsonb(row) - 'global_position' - CASE
    WHEN stream_id = 'ordering.seller-capacity-${sellers.crowded}' THEN ${traces} ELSE '{}'::text[] END`;
  // Units are claimed for a quarter of an hour, so that long before it ends is when they were.
  const claimed = "to_jsonb(row) || jsonb_build_object('expires_at', expires_at - interval '15 minutes')";
  for (const [table, key, row = "to_jsonb(row)"] of [
    ["event_store_events", events, event],
    ["event_store_streams", `split_part(stream_id, '-', 1), ${place("row.stream_id")} stream_id`],
    ["ordering_order_pages", `${place("'ordering.order-' || order_id")} order_id`, page],
    [
      "ordering_order_line_pages",
      `${place("'ordering.order-' || order_id")} listing_id, unit_price_amount, quantity, marketplace_sales_fee_unit_amount`,
    ],
    ["ordering_order_source_claims", "source_type, source_reference_id"],
    ["ordering_listing_purchase_limit_claims", "source_type, source_reference_id, buyer_account_id, listing_id"],
    ["ordering_listing_purchase_limit_usage", "buyer_account_id, listing_id"],
    ["ordering_listing_quantity_claims", `${place("'ordering.order-' || claim_id")} attempt_id, listing_id`, claimed],
    ["ordering_seller_open_order_claims", `${place("'ordering.order-' || order_id")} order_id`],
    ["ordering_seller_order_capacity_inputs", "seller_account_id"],
    ["ordering_offer_order_admissions", "attempt_id"],
  ] as const satisfies readonly (readonly [string, string, string?])[]) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT (${row})::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/account/purchases/checkout"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const [index, secret] of [...fixture.secrets, accounts.owner].entries())
      compare.note(name, text.includes(secret) ? `hold what they may not, ${index}` : null);
  }
}
