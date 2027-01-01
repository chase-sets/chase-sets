import { sameKept } from "./agent-call-logs";
import { call, expected, read, same, told as readAs } from "./agent-calls";
import { during, minted, throughMemberships } from "./agent-operators";
import {
  content,
  counts,
  internal,
  is,
  misfitting,
  nobody,
  pagesOf,
  said,
  statusOf,
  unavailable,
  type Row,
} from "./agent-reads";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import type { Answer, Ask } from "./compare";
import { sides } from "./databases";
import { batches, batchId } from "./inventory-files";
import { attemptId, attempts, derivedId, items, locations } from "./inventory-fixtures";
import { card, cards, item, product, raw } from "./inventory-words";
import { guest } from "./ordering-fixtures";
import { ago, day } from "./times";

const listItems = "inventory.list-items";
const listSources = "inventory.list-import-sources";
const getBatch = "inventory.get-import-batch";
const listCards = "inventory.list-intake-cards";
const previewCost = "inventory.preview-stock-cost";
const getAttempt = "inventory.get-mutation-attempt";
const listRecovered = "inventory.list-recovered-items";
const getMetrics = "inventory.get-recovered-item-metrics";
const itemAt = (accountId: string, itemId: string) => `chase-sets://inventory/${accountId}/items/${itemId}`;
const batchAt = (accountId: string, batch: string) => `chase-sets://inventory/${accountId}/import-batches/${batch}`;

const { owner, stranger } = accounts;
const another = "MCP tool accountId must match the authenticated actor account.";
const noResult = "Inventory result is unavailable.";
const its = { accountId: owner };
const line = (n: number, quantity: number, selectedOptions: unknown = []) => ({
  catalogItemId: card(n),
  selectedOptions,
  quantity,
});
const total = (totalAmount: string, kind = "actual", currencyCode = "USD") => ({ kind, currencyCode, totalAmount });
const rate = (rateBps: number, deductionCents = 0) => ({ kind: "market-rate-v2", rateBps, deductionCents });
/** What each tool of a seller takes, all of it right. */
const right: Readonly<Record<string, Row>> = {
  [listItems]: its,
  [listSources]: its,
  [getBatch]: { ...its, batchId: batchId(batches.partial) },
  [listCards]: { ...its, catalogItemIds: [card(cards.plain)] },
  [previewCost]: { ...its, lines: [line(cards.plain, 2)], cost: total("10") },
  [getAttempt]: { ...its, attemptId: attemptId(attempts.done) },
};

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql, [...values]);
};

export async function everybody(bench: Bench) {
  const { fixture, compare } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers)) {
    const reads = statusOf(bench, name, "inventory.view", "inventory:read");
    const counts = statusOf(bench, name, "inventory.manage", "inventory:write");
    for (const accountId of [owner, stranger]) {
      for (const [what, status, ask] of [
        ...Object.entries(right).map(
          ([tool, given]) =>
            [tool, tool === previewCost ? counts : reads, call(tool, { ...given, accountId }, headers)] as const,
        ),
        ["an item", reads, read(itemAt(accountId, item(items.held)), headers)],
        ["a file", reads, read(batchAt(accountId, batchId(batches.partial)), headers)],
      ] as const) {
        const title = `${what} of ${accountId} for ${name}`;
        const answers = await same(compare, title, status, ask);
        const words = what.startsWith("a") ? another.replace("tool", "resource") : another;
        if (may === null) expected(bench, title, answers, nobody);
        else if (name === "owner") expected(bench, title, answers, accountId === owner ? null : words);
      }
    }
    for (const tool of [listRecovered, getMetrics]) {
      const title = `${tool} for ${name}`;
      const answers = await same(compare, title, may === null ? 401 : 200, call(tool, {}, headers));
      expected(bench, title, answers, may === null ? nobody : unavailable);
    }
  }
  await sameKept(bench, "what was kept of every caller", 350);
}

export async function misfits(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  await misfitting(bench, right, headers);
  for (const accountId of ["", " ", ` ${owner} `, id("usr", 1), owner.toLowerCase(), "nothing"])
    for (const [tool, given] of Object.entries(right)) {
      const what = `${tool} of ${JSON.stringify(accountId)}`;
      await said(bench, what, call(tool, { ...given, accountId }, headers), another);
    }
  await sameKept(bench, "what was kept of accounts that do not fit", 36);
}

export async function listed(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const page = async (given: Row, told: string | readonly number[]) => {
    const what = `the stock given ${JSON.stringify(given)}`;
    const ask = call(listItems, { ...its, ...given }, headers);
    const answers = await said(bench, what, ask, typeof told === "string" ? told : null);
    if (typeof told !== "string") is(bench, what, counts(content(answers)), told);
  };
  const of = (count: number) => [count, count, count];
  await page({}, of(7));
  for (const [given, told] of pagesOf(7, 250)) await page(given, told);
  const place = (n: number) => id("loc", n);
  for (const [given, told] of [
    [{ catalogItemId: card(cards.whole) }, of(3)],
    [{ catalogItemId: ` ${card(cards.plain)} ` }, of(2)],
    [{ catalogItemId: card(998) }, of(0)],
    [{ catalogItemId: "" }, of(7)],
    [{ catalogItemId: "nothing" }, "catalogItemId must start with cat_."],
    [{ catalogItemId: "nothing", offset: -1 }, "offset must be a non-negative integer."],
    [{ catalogItemId: "cat_a\u0000b" }, internal],
    [{ productId: product(cards.whole) }, of(2)],
    [{ productId: ` ${product(cards.plain)} ` }, of(2)],
    [{ productId: "nothing" }, of(0)],
    [{ productId: " " }, of(7)],
    [{ storageLocationId: place(locations.main) }, of(4)],
    [{ storageLocationId: place(locations.left) }, of(1)],
    [{ storageLocationId: place(locations.ofStranger) }, of(0)],
    [{ storageLocationId: "nothing" }, "storageLocationId must start with loc_."],
    [{ storageLocationName: "Main" }, of(4)],
    [{ storageLocationName: " mAIN " }, of(4)],
    [{ storageLocationName: "\u00e1NGEL" }, of(1)],
    [{ storageLocationName: "A\u0301ngel" }, 'No storage location named "A\u0301ngel" was found for this account.'],
    // One that was put away may still hold something.
    [{ storageLocationName: "another" }, of(1)],
    [{ storageLocationName: " " }, of(7)],
    [{ storageLocationName: ' "Attic" ' }, 'No storage location named ""Attic"" was found for this account.'],
    // The id is looked at first, and then the name is not.
    [{ storageLocationId: place(locations.side), storageLocationName: "Attic" }, of(1)],
    [{ storageLocationId: " ", storageLocationName: "Main" }, of(4)],
    [{ availability: "available" }, of(5)],
    [{ availability: "held" }, of(2)],
    [{ availability: "out-of-stock" }, of(1)],
    [{ status: "held" }, of(2)],
    [{ status: "held", availability: "out-of-stock" }, of(1)],
    [{ availability: "held", limit: 1 }, [1, 2, 1]],
    [{ availability: "held", offset: 5 }, [0, 2, 0]],
    [{ availability: "held", catalogItemId: card(998), offset: 5 }, of(0)],
    [
      { availability: "available", catalogItemId: card(cards.whole), storageLocationName: "main", productId: "" },
      of(2),
    ],
  ] as readonly (readonly [Row, string | readonly number[]])[])
    await page(given, told);
  for (const given of [{ availability: "" }, { status: "gone" }, { availability: null }, { search: "glurak" }])
    await same(bench.compare, `stock by ${JSON.stringify(given)}`, 200, call(listItems, { ...its, ...given }, headers));

  // One more place by the same name, but for its case.
  const more = id("loc", 90);
  await everywhere(
    bench,
    `INSERT INTO inventory_storage_locations SELECT made.* FROM inventory_storage_locations place,
       LATERAL jsonb_populate_record(place, jsonb_build_object('storage_location_id', $1::text, 'name', 'main')) made
     WHERE place.storage_location_id = $2`,
    [more, place(locations.main)],
  );
  const both = "the stock of two places by one name";
  const answers = await same(
    bench.compare,
    both,
    200,
    call(listItems, { ...its, storageLocationName: "Main" }, headers),
  );
  for (const word of ["Multiple storage locations", more, place(locations.main)])
    bench.compare.note(both, answers.native.text.includes(word) ? null : `does not say ${word}`);
  await everywhere(bench, "DELETE FROM inventory_storage_locations WHERE storage_location_id = $1", [more]);

  for (const caller of ["stranger", "recovery"] as const) {
    const ask = call(listItems, { accountId: accounts[caller] }, bench.fixture.callers[caller].headers);
    const has = content(await said(bench, `the stock of ${caller}`, ask, null));
    is(bench, `the stock of ${caller}`, counts(has), of(caller === "stranger" ? 1 : 0));
  }
  await sameKept(bench, "what was kept of lists", 50);
}

export async function single(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const missing = "Inventory item not found.";
  for (const [name, itemId, words] of [
    ...Object.entries(items).map(([name, n]) => [name, item(n), name === "ofStranger" ? missing : null] as const),
    ["none", item(999), missing],
    ["beside spaces", `%20${item(items.held)}`, missing],
    ["blank", "%20", missing],
    ["odd", "%F0%9F%90%89", missing],
    ["of a letter no text has", "%00", internal],
  ] as const) {
    const what = `an item: ${name}`;
    const told = content(await said(bench, what, read(itemAt(owner, itemId), headers), words));
    if (words === null) is(bench, what, told?.item_id, itemId);
  }
  const more = read(`${itemAt(owner, item(1))}/more`, headers);
  await same(bench.compare, "an address below an item", 200, more, { relayed: true });
  for (const uri of [itemAt(owner, ""), itemAt("", item(1))])
    await same(bench.compare, `the address ${uri}`, 200, read(uri, headers));
  await sameKept(bench, "what was kept of items", 14);
}

export async function files(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const sources = content(await said(bench, "where files come from", call(listSources, its, headers), null));
  is(bench, "what is said of where files come from", Object.keys(sources ?? {}).sort(), ["items", "total"]);
  const missing = "Import batch not found.";
  for (const [name, n] of [...Object.entries(batches), ["none", 999] as const]) {
    const words = name === "ofStranger" || name === "none" ? missing : null;
    for (const [what, ask] of [
      ["a file", call(getBatch, { ...its, batchId: batchId(n) }, headers)],
      ["the address of a file", read(batchAt(owner, batchId(n)), headers)],
    ] as const) {
      const answers = await same(bench.compare, `${what}: ${name}`, 200, ask);
      if (words !== null || name === "partial") expected(bench, `${what}: ${name}`, answers, words);
    }
  }
  for (const [given, words] of [
    ["", "batchId must start with imb_."],
    ["nothing", "batchId must start with imb_."],
    [` ${batchId(batches.partial)} `, null],
    ["imb_", missing],
    ["imb_a\u0000b", internal],
  ] as const)
    await said(bench, `the file ${JSON.stringify(given)}`, call(getBatch, { ...its, batchId: given }, headers), words);
  for (const [given, words] of [
    ["nothing", missing],
    ["%20", missing],
    [`%20${batchId(batches.partial)}`, missing],
    ["%00", internal],
  ] as const)
    await said(bench, `the address of the file ${given}`, read(batchAt(owner, given), headers), words);
  await same(bench.compare, "the address of a file without a name", 200, read(batchAt(owner, ""), headers));
  await sameKept(bench, "what was kept of files", 30);
}

export async function countedIn(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const { whole, plain, draft, unnamed, misshapen, twice, optional, accented, beside, awaiting } = cards;
  for (const [name, catalogItemIds, count] of [
    ["none", [], 0],
    ["one", [card(plain)], 1],
    ["all", [accented, whole, whole, plain, draft, unnamed, optional, beside, awaiting, 999].map(card), 7],
    ["none that is there", [card(999), card(draft), "nothing"], 0],
    ["one beside spaces", [` ${card(plain)} `, "", " "], undefined],
    ["one over and over", Array.from({ length: 150 }, () => card(plain)), 1],
    ["a hundred", Array.from({ length: 100 }, (_, n) => card(1_000 + n)), 0],
    ["more than a hundred", Array.from({ length: 101 }, (_, n) => card(n)), undefined],
    ["one that names a dimension twice", [card(plain), card(twice)], undefined],
    ["one nobody can read", [card(misshapen)], undefined],
    ["two in one text", [`${card(plain)},${card(whole)}`], undefined],
    ["one of a letter no text has", ["a\u0000b"], undefined],
  ] as const) {
    const what = `what to count in: ${name}`;
    const answers = await same(bench.compare, what, 200, call(listCards, { ...its, catalogItemIds }, headers));
    if (count !== undefined) is(bench, what, counts(content(answers)), [count, count, count]);
  }
  for (const catalogItemIds of [null, card(plain), [5], [null], {}])
    await same(
      bench.compare,
      `what to count in by ${JSON.stringify(catalogItemIds)}`,
      200,
      call(listCards, { ...its, catalogItemIds }, headers),
    );
  await sameKept(bench, "what was kept of what to count in", 17);
}

/** What is stored of stock, on both sides. */
async function stored({ databases }: Bench) {
  const counted = sides.map(async (side) => {
    const { rows } = await databases.on(side, "inventory").query<{ told: string }>(
      `SELECT concat_ws(' ', (SELECT count(*) FROM event_store_events), (SELECT count(*) FROM event_store_streams),
          (SELECT count(*) FROM inventory_items), (SELECT count(*) FROM inventory_mutation_attempts)) AS told`,
    );
    return rows[0]!.told;
  });
  return (await Promise.all(counted)).join(", ");
}

export async function costs(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  for (const side of sides)
    for (const [n, productId, amount, change] of [
      [cards.plain, product(cards.plain), "3.50", {}],
      [cards.whole, product(cards.whole), "10.01", {}],
      [cards.accented, product(cards.accented), "5.00", { currency_code: "EUR" }],
    ] as const)
      await insert(bench.databases.on(side, "pricing"), "pricing_market_price_estimates", {
        catalog_catalog_item_id: card(n),
        product_id: productId,
        estimate_version: 1,
        window_started_at: ago(30 * day),
        window_ended_at: ago(day),
        amount,
        currency_code: "USD",
        confidence: "high",
        estimated_at: ago(day),
        fresh_until: ago(-30 * day),
        disclosure: "public",
        updated_at: ago(day),
        ...change,
      });
  const before = await stored(bench);
  const [plain, mint] = [line(cards.plain, 2), line(cards.whole, 1, raw)];
  const known = [plain, mint];
  for (const [name, lines, cost, amounts] of [
    ["cards that all have a value", known, total("10"), ["4.12", "5.88"]],
    ["cards that cost nothing", known, total("0"), ["0.00", "0.00"]],
    ["one cent for two cards", known, total("0.01", "estimated", "JPY"), ["0.00", "0.01"]],
    ["cards of which one has no value", [plain, line(cards.accented, 1)], total("10", "estimated", "EUR"), undefined],
    ["a rate", known, rate(8_500), ["5.96", "8.51"]],
    ["a rate less something", known, rate(8_500, 30), ["5.36", "8.21"]],
    ["a rate of a card without a value", [line(cards.accented, 1)], rate(5_000), [null]],
    ["a hundred cards", Array.from({ length: 100 }, (_, n) => line(cards.plain, n + 1)), total("99.99"), undefined],
  ] as const) {
    const what = `the cost of ${name}`;
    const told = content(await said(bench, what, call(previewCost, { ...its, lines, cost }, headers), null));
    const has = (told?.lines as readonly Row[] | undefined)?.map(({ totalAmount }) => totalAmount);
    is(bench, what, told?.accountId, owner);
    if (amounts !== undefined) is(bench, what, has, amounts);
  }
  // Which card it is that is refused is told, and that nothing came of it.
  for (const [name, lines, at] of [
    ["one nobody knows", [plain, line(999, 1)], 2],
    ["one with space around it", [{ ...plain, catalogItemId: ` ${card(cards.plain)}` }], 1],
    ["one that is not active", [line(cards.draft, 1, raw)], 1],
    ["too many of one", [plain, line(cards.plain, 10_001)], 2],
    ["none of one", [line(cards.plain, 0)], 1],
    ["more than there can be", [line(cards.plain, 1e300)], 1],
    ["options it does not have", [line(cards.plain, 1, raw)], 1],
    ["too few options", [line(cards.whole, 1, [raw[0]])], 1],
    ["one choice twice", [mint, line(cards.whole, 1, [raw[0], raw[0]])], 2],
  ] as const) {
    const what = `the cost of cards: ${name}`;
    const ask = call(previewCost, { ...its, lines, cost: total("1") }, headers);
    const { native } = await same(bench.compare, what, 200, ask);
    const says = [`Line ${at} (`, "Nothing was added."];
    bench.compare.note(what, says.every((word) => native.text.includes(word)) ? null : "does not say which card");
  }
  for (const [name, given] of Object.entries({
    "no cards": { lines: [], cost: total("1") },
    "more than a hundred cards": { lines: Array.from({ length: 101 }, () => plain), cost: total("1") },
    "a card nobody can read": { lines: [line(cards.misshapen, 1, raw)], cost: total("1") },
    "a card of a letter no text has": { lines: [{ ...plain, catalogItemId: "a\u0000b" }], cost: total("1") },
    "a cost in no currency": { lines: known, cost: total("1", "actual", "usd") },
    "a cost below zero": { lines: known, cost: total("-0.01") },
    "a cost that is none": { lines: known, cost: total("much") },
    "a cost without an amount": { lines: known, cost: { kind: "actual" } },
    "a rate alone": { lines: known, cost: { kind: "market-rate-v2", rateBps: 1 } },
    "a rate in a currency": { lines: known, cost: { ...rate(1), currencyCode: "USD" } },
    "a rate above the whole": { lines: known, cost: rate(10_001) },
    "a deduction below zero": { lines: known, cost: rate(1, -1) },
    "a cost of another kind": { lines: known, cost: total("1", "free") },
    "a cost that is null": { lines: known, cost: null },
    "half a card": { lines: [line(cards.plain, 0.5)], cost: total("1") },
    "a card that says more": { lines: [{ ...plain, marketUnitAmount: "1" }], cost: total("1") },
    "a place": { lines: known, cost: total("1"), storageLocationId: id("loc", 1) },
  }))
    await same(bench.compare, `the cost with ${name}`, 200, call(previewCost, { ...its, ...given }, headers));
  is(bench, "what is stored after what was worked out", await stored(bench), before);
  await sameKept(bench, "what was kept of costs", 34);
}

export async function results(bench: Bench) {
  const { callers } = bench.fixture;
  for (const [name, attempt] of [
    ...Object.entries(attempts).map(([name, n]) => [name, attemptId(n)] as const),
    ["derived", derivedId],
    ["none", attemptId(999)],
    ["of another version", attemptId(attempts.done).replace("-4", "-7")],
    ["in capitals", attemptId(attempts.done).toUpperCase()],
    ["beside spaces", ` ${attemptId(attempts.done)} `],
    ["blank", " "],
    ["without a name", ""],
    ["of a letter no text has", "a\u0000b"],
  ] as const)
    for (const [caller, accountId] of [
      ["owner", owner],
      ["manager", owner],
      ["stranger", stranger],
      ["checkout guest", guest],
    ] as const) {
      const what = `a result: ${name}, to ${caller}`;
      const ask = call(getAttempt, { accountId, attemptId: attempt }, callers[caller].headers);
      const answers = await same(bench.compare, what, 200, ask);
      if (caller !== "owner") continue;
      if (["done", "derived", "beside spaces"].includes(name)) expected(bench, what, answers, null);
      if (["ofStranger", "none", "blank", "without a name", "of a letter no text has"].includes(name))
        expected(bench, what, answers, noResult);
    }
  await sameKept(bench, "what was kept of results", 76);
}

/** Whoever operates the platform reads what came back to the facility. */
export async function operating(bench: Bench) {
  /** The hours are counted from now, on each side. */
  const timeless = ({ text, ...rest }: Answer) =>
    readAs({ ...rest, text: text.replace(/(\\?"average_age_hours\\?":)[\d.]+/gu, "$10") } as Answer);
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers)) {
      const words = operates && name !== "agent without operations" ? null : unavailable;
      const list = await said(bench, `what came back for the ${name} ${when}`, call(listRecovered, {}, headers), words);
      if (words === null) is(bench, `what came back for the ${name} ${when}`, counts(content(list)), [4, 4, 4]);
      const what = `how many came back for the ${name} ${when}`;
      const answers = await same(bench.compare, what, 200, call(getMetrics, {}, headers), { told: timeless });
      expected(bench, what, answers, words);
    }
    if (when === during) await cameBack(bench, callers["platform admin"]!);
    await sameKept(bench, `what was kept of operators ${when}`);
  });
}

async function cameBack(bench: Bench, headers: Ask["headers"]) {
  for (const [given, told] of [
    [{ status: "sellable" }, [1, 1, 1]],
    [{ status: " sellable " }, [1, 1, 1]],
    [{ status: " " }, [4, 4, 4]],
    [{ status: "" }, [4, 4, 4]],
    [{ status: "a&b=c#d" }, [0, 0, 0]],
    [{ status: "sellable", offset: 1 }, [0, 1, 0]],
    [{ status: "a\u0000b" }, internal],
    ...pagesOf(4, 250),
  ] as readonly (readonly [Row, string | readonly number[]])[]) {
    const what = `what came back given ${JSON.stringify(given)}`;
    const words = typeof told === "string" ? told : null;
    const has = content(await said(bench, what, call(listRecovered, given, headers), words));
    if (words === null) is(bench, what, counts(has), told);
  }
  for (const [tool, given] of [
    [listRecovered, undefined],
    [listRecovered, null],
    [listRecovered, []],
    [listRecovered, { more: 1 }],
    [listRecovered, { status: 5 }],
    [listRecovered, { limit: null }],
    [getMetrics, { more: 1 }],
  ] as const)
    await same(bench.compare, `${tool} given ${JSON.stringify(given)}`, 200, call(tool, given, headers));
  const [table, away] = ["inventory_recovered_items", "inventory_recovered_items_away"];
  await everywhere(bench, `ALTER TABLE ${table} RENAME TO ${away}`);
  for (const tool of [listRecovered, getMetrics])
    await said(bench, `${tool} without what came back`, call(tool, {}, headers), internal);
  await everywhere(bench, `ALTER TABLE ${away} RENAME TO ${table}`);
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { compare, fixture, restart } = bench;
  const { headers } = fixture.callers.owner;
  const relay = { relayed: true };
  await same(compare, "orders of another context", 200, call("ordering.list-orders", its, headers), relay);
  const asks: Readonly<Record<string, Ask>> = {
    "an item": read(itemAt(owner, item(items.held)), headers),
    ...Object.fromEntries(Object.entries(right).map(([tool, given]) => [tool, call(tool, given, headers)])),
  };
  for (const [name, setting, left] of [
    ["without Inventory", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, Object.keys(asks)],
    ["with the list of items left", { PLATFORM_API_NATIVE_EXCEPT: "GET /api/inventory/items" }, [listItems]],
    ["with the places left", { PLATFORM_API_NATIVE_EXCEPT: "GET /api/inventory/storage-locations" }, [listItems]],
    // The preview is sent a body, so its route counts as a change here.
    ["with every change left", { PLATFORM_API_NATIVE_EXCEPT: "inventory:writes" }, [previewCost]],
  ] as const) {
    await restart(setting);
    for (const [what, ask] of Object.entries(asks))
      await same(compare, `${what} ${name}`, 200, ask, (left as readonly string[]).includes(what) ? relay : {});
  }
  await restart();
  await sameKept(bench, "what was kept under every setting", 29);
}

/** Where something cannot be read, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  const ask = (tool: string) => call(tool, right[tool], headers);
  for (const [table, asks] of Object.entries({
    inventory_items: [ask(listItems), read(itemAt(owner, item(items.held)), headers), ask(listCards)],
    inventory_storage_locations: [ask(listItems), call(listItems, { ...its, storageLocationName: "Main" }, headers)],
    inventory_import_batches: [ask(getBatch), read(batchAt(owner, batchId(batches.partial)), headers)],
    inventory_catalog_items: [ask(listCards), ask(previewCost)],
    inventory_mutation_attempts: [ask(getAttempt)],
  })) {
    await everywhere(bench, `ALTER TABLE ${table} RENAME TO ${table}_away`);
    const words = table === "inventory_mutation_attempts" ? noResult : internal;
    for (const [n, one] of asks.entries()) await said(bench, `${table} is away: ${n}`, one, words);
    await everywhere(bench, `ALTER TABLE ${table}_away RENAME TO ${table}`);
    await sameKept(bench, `what was kept without ${table}`, asks.length);
  }
  const estimates = "pricing_market_price_estimates";
  const move = async (from: string, to: string) => {
    for (const side of sides) await bench.databases.on(side, "pricing").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await move(estimates, `${estimates}_away`);
  // What was paid needs no price.
  await said(bench, "what a delivery cost without prices", ask(previewCost), null);
  const share = call(previewCost, { ...right[previewCost], cost: rate(5_000) }, headers);
  await said(bench, "a share of the prices without prices", share, internal);
  await move(`${estimates}_away`, estimates);
  await sameKept(bench, "what was kept without prices", 2);
}

/** No log says who somebody is, how they are reached or what only a seller may see. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
