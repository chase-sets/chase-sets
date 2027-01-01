import { sameKept, throwAway } from "./agent-call-logs";
import { call, expected, read, same } from "./agent-calls";
import { content, counts, internal, is, misfitting, nobody, pagesOf, said, statusOf, type Row } from "./agent-reads";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import { sides } from "./databases";
import { ownWords } from "./pricing-words";

const recommend = "pricing.recommend-price";
const explain = "pricing.explain-signals";
const address = (cardId: string) => `chase-sets://pricing/catalog-items/${cardId}/recommendations`;
const { owner, stranger } = accounts;
/** The card that nearly all recommendations are for, and how many the owner has of it that can still be made. */
const [card, all] = [id("cat", 50), 57];
const its = { accountId: owner, catalogItemId: card };

export async function everybody(bench: Bench) {
  const { fixture, compare } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    const status = statusOf(bench, name, "pricing.view");
    for (const accountId of [owner, stranger]) {
      const what = `what to ask for a card of ${accountId} for ${name}`;
      const answers = await same(compare, what, status, call(recommend, { ...its, accountId }, headers));
      if (may === null) expected(bench, what, answers, nobody);
      if (name === "owner" && accountId === owner) expected(bench, what, answers, null);
      const why = `what was made of a card of ${accountId} for ${name}`;
      const told = await same(compare, why, status, call(explain, { ...its, accountId }, headers));
      if (may === null) expected(bench, why, told, nobody);
      if (name === "owner" && accountId === owner) expected(bench, why, told, null);
    }
    const what = `the recommendations of a card for ${name}`;
    const answers = await same(compare, what, status, read(address(card), headers));
    if (name === "owner") expected(bench, what, answers, null);
  }
  await sameKept(bench, "what was kept of every caller", 100);
}

export async function misfits(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  await misfitting(bench, { [recommend]: its, [explain]: its }, headers);
  for (const [given, words] of [
    [{ accountId: "" }, "MCP tool accountId must match the authenticated actor account."],
    [{ catalogItemId: "" }, "catalogItemId must start with cat_."],
    [{ catalogItemId: "nothing" }, "catalogItemId must start with cat_."],
    [{ catalogItemId: card.toUpperCase(), limit: 0 }, "catalogItemId must start with cat_."],
    [{ catalogItemId: "cat_a\u0000b" }, internal],
  ] as const)
    await said(bench, `a card given ${JSON.stringify(given)}`, call(recommend, { ...its, ...given }, headers), words);
  for (const [given, words] of [
    [{ accountId: " " }, "MCP tool accountId must match the authenticated actor account."],
    [{ catalogItemId: " " }, "catalogItemId must start with cat_."],
    [{ catalogItemId: "pro_1" }, "catalogItemId must start with cat_."],
    [{ catalogItemId: "cat_a\u0000b" }, internal],
    [{ productId: "a\u0000b" }, internal],
  ] as const)
    await said(bench, `what was made of ${JSON.stringify(given)}`, call(explain, { ...its, ...given }, headers), words);
  await sameKept(bench, "what was kept of cards that do not fit", 10);
}

export async function recommended(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const page = async (given: Row, right: string | readonly (number | undefined)[]) => {
    const what = `what to ask for given ${JSON.stringify(given)}`;
    const words = typeof right === "string" ? right : null;
    const told = content(await said(bench, what, call(recommend, { ...its, ...given }, headers), words));
    if (words === null) is(bench, what, counts(told), right);
    return told;
  };
  const first = await page({}, [10, all, 10]);
  const one = (first?.items as readonly Row[] | undefined)?.[0];
  is(
    bench,
    "the first of them",
    [first?.recommendationId, first?.recommendedPriceAmount],
    [one?.recommendation_id, one?.recommended_list_amount],
  );
  is(bench, "where they are", first?.resourceUri, address(card));
  // One that goes past the last of them does not say how many there are.
  for (const [given, right] of pagesOf(all, 50))
    await page(given, typeof right === "string" || right[0] !== 0 ? right : [0, 0, 0]);
  await page({ limit: 50 }, [50, all, 50]);
  await page({ catalogItemId: ` ${id("cat", 999)} ` }, [1, 1, 1]);
  await page({ catalogItemId: "cat_a b/c" }, [0, 0, 0]);
  await page({ catalogItemId: "cat_" }, [0, 0, 0]);
  for (const [cardId, words] of [
    [card, null],
    [id("cat", 999), null],
    ["nothing", null],
    [`%20${card}`, null],
    ["%F0%9F%90%89", null],
    ["%00", internal],
  ] as const) {
    const what = `the recommendations of ${cardId}`;
    const told = content(await said(bench, what, read(address(cardId), headers), words));
    if (cardId === card) is(bench, what, [counts(told)[0], told?.total], [10, all]);
  }
  await same(bench.compare, "the recommendations of no name", 200, read(address(""), headers));
  const theirs = call(recommend, { ...its, accountId: stranger }, bench.fixture.callers.stranger.headers);
  await said(bench, "what to ask for a stranger's", theirs, null);
  await sameKept(bench, "what was kept of recommendations", 20);
  // Past the last row a table could have, the TypeScript API asks for what the database refuses.
  const far = "what to ask for far past the end";
  const ask = call(recommend, { ...its, offset: 1e300 }, headers);
  for (const [side, words] of [
    ["typescript", internal],
    ["native", null],
  ] as const) {
    const answer = await bench.compare.alone(far, side, ask, "front", 200);
    expected(bench, `${far}, by ${side}`, { native: answer, typescript: answer }, words);
  }
  await throwAway(bench);
}

const [known, mixed, short] = [id("cat", 701), id("cat", 702), id("cat", 703)];
const columns = {
  pricing_inventory_item_inputs: "item_id, seller_account_id, catalog_catalog_item_id, product_id, total_quantity",
  pricing_inventory_hold_inputs: "hold_id, item_id, seller_account_id, quantity, status",
  pricing_market_listing_inputs:
    "listing_id, seller_account_id, catalog_catalog_item_id, product_id, quantity_cap, status, price_amount, price_currency_code",
  pricing_buyer_offer_inputs:
    "offer_id, buyer_account_id, catalog_catalog_item_id, product_id, quantity_requested, status, price_amount, price_currency_code",
  pricing_order_signal_lines:
    "order_id, line_id, seller_account_id, catalog_catalog_item_id, product_id, quantity, status, buyer_account_id, unit_price_amount",
  pricing_fulfillment_signal_lines:
    "shipment_id, line_id, order_id, catalog_catalog_item_id, product_id, quantity, status",
} as const;

/** Three cards: one with stock, orders and a market of one currency, one with a market of two, and one held beyond its stock. */
async function signals({ databases }: Bench) {
  const fill = async (
    table: keyof typeof columns,
    rows: readonly (readonly (string | number | null)[])[],
    version?: number,
  ) => {
    const names = `${columns[table]}, updated_at${version === undefined ? "" : ", last_stream_version"}`;
    for (const side of sides)
      for (const row of rows) {
        const given = row.map((_, n) => `$${n + 1}`).join(", ");
        const more = version === undefined ? "" : `, ${version}`;
        await databases
          .on(side, "pricing")
          .query(`INSERT INTO ${table} (${names}) VALUES (${given}, '2026-12-01T00:00:00Z'${more})`, [...row]);
      }
  };
  const items = [
    ["sig-1", owner, known, "near-mint", 5],
    ["sig-2", owner, known, "played", 3],
    ["sig-3", stranger, known, "near-mint", 100],
    ["sig-4", owner, short, "near-mint", 1],
  ] as const;
  await fill("pricing_inventory_item_inputs", items, 1);
  const holds = [
    ["sig-1", "sig-1", owner, 2, "active"],
    ["sig-2", "sig-1", owner, 1, "active"],
    ["sig-3", "sig-1", owner, 9, "released"],
    ["sig-4", "sig-4", owner, 4, "active"],
  ] as const;
  await fill("pricing_inventory_hold_inputs", holds, 1);
  const listings = [
    ["sig-1", owner, known, "near-mint", 1, "active", "12.50", "USD"],
    ["sig-2", stranger, known, "played", 1, "active", "9.00", "USD"],
    ["sig-3", stranger, known, "played", 1, "paused", "1.00", "EUR"],
    ["sig-4", stranger, known, "played", 1, "active", "0.50", null],
    ["sig-5", stranger, mixed, "near-mint", 1, "active", "3.00", "USD"],
    ["sig-6", stranger, mixed, "played", 1, "active", "2.00", "EUR"],
  ] as const;
  await fill("pricing_market_listing_inputs", listings, 1);
  await fill("pricing_market_listing_inputs", [["sig-7", stranger, known, "played", 1, "active", "0.25", "EUR"]], 0);
  const offers = [
    ["sig-1", stranger, known, "near-mint", 1, "submitted", "7.25", "USD"],
    ["sig-2", stranger, known, "played", 1, "submitted", "8.00", "USD"],
    ["sig-3", stranger, known, "played", 1, "accepted", "99.00", "EUR"],
    ["sig-4", stranger, mixed, "near-mint", 1, "submitted", "3.00", "EUR"],
    ["sig-5", stranger, mixed, "near-mint", 1, "submitted", "2.00", "USD"],
  ] as const;
  await fill("pricing_buyer_offer_inputs", offers, 1);
  const line = (order: string, n: number, seller: string, product: string, quantity: number, status: string) =>
    [order, `line-${n}`, seller, known, product, quantity, status, stranger, "1.00"] as const;
  await fill("pricing_order_signal_lines", [
    line("sig-1", 1, owner, "near-mint", 2, "ready-for-fulfillment"),
    line("sig-1", 2, owner, "played", 3, "ready-for-fulfillment"),
    line("sig-2", 1, owner, "played", 7, "cancelled"),
    line("sig-3", 1, stranger, "played", 11, "ready-for-fulfillment"),
  ]);
  await fill("pricing_fulfillment_signal_lines", [
    ["sig-1", "line-1", "sig-1", known, "near-mint", 2, "delivered"],
    ["sig-1", "line-2", "sig-1", known, "played", 1, "returned"],
    ["sig-2", "line-1", "sig-2", known, "played", 5, "shipped"],
    ["sig-3", "line-1", "sig-3", known, "played", 11, "delivered"],
  ]);
}

/** What was recommended for a card is told with what it was made of. */
export async function explained(bench: Bench) {
  await signals(bench);
  const { headers } = bench.fixture.callers.owner;
  const made = async (given: Row, right: readonly unknown[]) => {
    const what = `what was made of ${JSON.stringify(given)}`;
    const told = content(await said(bench, what, call(explain, { ...its, ...given }, headers), null));
    const of = (part: string) => Object.values((told?.[part] ?? {}) as Row);
    is(bench, what, ["inventory", "market", "orders", "fulfillment"].flatMap(of), right);
    return told;
  };
  // An order of two lines counts what was sent of it for each of them.
  const whole = [8, 3, 5, 4, 9, "USD", 2, 8, "USD", 5, 4, 2];
  await made({ catalogItemId: known }, whole);
  await made({ catalogItemId: ` ${known} `, productId: " " }, whole);
  await made({ catalogItemId: known, productId: " near-mint " }, [5, 3, 2, 1, 12.5, "USD", 1, 7.25, "USD", 2, 4, 0]);
  await made({ catalogItemId: known, productId: "played" }, [3, 0, 3, 3, 9, "USD", 1, 8, "USD", 3, 0, 2]);
  const nothing = [0, 0, 0, 0, null, null, 0, null, null, 0, 0, 0];
  await made({ catalogItemId: known, productId: "nothing" }, nothing);
  await made({ catalogItemId: mixed }, [0, 0, 0, 2, null, null, 2, null, null, 0, 0, 0]);
  await made({ catalogItemId: short }, [1, 4, 0, ...nothing.slice(3)]);
  // What is recommended is the whole card's, whatever product is asked about.
  const told = await made({ productId: "nothing" }, nothing);
  is(bench, "how many are named", (told?.recommendations as readonly Row[] | undefined)?.length, 5);
  await sameKept(bench, "what was kept of what was made", 8);
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { compare, fixture, restart } = bench;
  const { headers } = fixture.callers.owner;
  const relay = { relayed: true };
  for (const [name, setting] of [
    ["without Pricing", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }],
    ["with recommendations left", { PLATFORM_API_NATIVE_EXCEPT: "GET /api/marketplace/account/recommendations" }],
  ] as const) {
    await restart(setting);
    await same(compare, `what to ask for ${name}`, 200, call(recommend, its, headers), relay);
    await same(compare, `what was made of a card ${name}`, 200, call(explain, its, headers), relay);
    await same(compare, `a card's address ${name}`, 200, read(address(card), headers), relay);
  }
  await restart();
  await said(bench, "what to ask for again", call(recommend, its, headers), null);
  await said(bench, "what was made of it again", call(explain, its, headers), null);
  await sameKept(bench, "what was kept under every setting", 6);
}

/** Where they cannot be read, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const { databases, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const view = "pricing_recommendation_feed";
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "pricing").query(`ALTER VIEW ${from} RENAME TO ${to}`);
  };
  await move(view, `${view}_away`);
  await said(bench, "what to ask for without a feed", call(recommend, its, headers), internal);
  await said(bench, "a card's address without a feed", read(address(card), headers), internal);
  await said(bench, "what was made of it without a feed", call(explain, its, headers), internal);
  await move(`${view}_away`, view);
  await sameKept(bench, "what was kept of failures", 3);
}

/** No log says who somebody is, how they are reached or what only a seller may see. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ownWords])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
