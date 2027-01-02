import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, refusal, type CallerName } from "./callers";
import { trap } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { sides } from "./databases";
import { blocking, waiting } from "./identity-attempts";
import {
  answer,
  answers,
  asked,
  dimension,
  everywhere,
  has,
  invalid,
  listing,
  misread,
  post,
  printing,
  refusedAs,
  schema,
  setAside,
  stands,
  tables,
  then,
} from "./inventory-channel-skus";
import { locations } from "./inventory-fixtures";
import { cutOff } from "./inventory-returns";
import { card, item, type Row } from "./inventory-words";

const another = refusedAs("channel_sku_another_printing", "another-printing");
const [first, unlimited] = ["1st Edition", "Unlimited"] as const;
const optionOf = (named: string) => `printing:${named.toLowerCase().replace(/[^a-z0-9]/gu, "")}`;

type Listed = readonly [sku: number | string, revision: number];
/** The one answer for the printings of several listings. */
const confirm = (bench: Bench, skus: unknown, caller?: CallerName) =>
  post(bench, "confirm-printings", { skus }, caller ? { caller } : {});
const page = (...skus: readonly Listed[]) => skus.map(([sku, revision]) => ({ skuId: String(sku), revision }));

/** Cards of which nobody knows whether they have another printing. */
const cards = { dragon: 921, wizard: 922, knight: 923, graded: 924, tin: 925 } as const;
const numbers: Readonly<Record<number, string>> = {
  921: "TST-EN001",
  922: "TST-EN002",
  923: "TST-EN003",
  924: "TST-EN004",
  // Printed in its first edition only, which settles that edition without a question.
  925: "MP18-EN132",
};
const plain = schema(dimension("Condition", ["near-mint", "good"]));
const gradable = schema(dimension("Form", ["raw", "graded"]), dimension("Condition", ["near-mint", "good"]));

const prepared = new WeakSet<Bench>();
async function prepare(bench: Bench) {
  if (prepared.has(bench)) return;
  prepared.add(bench);
  for (const side of sides) {
    const db = bench.databases.on(side, "inventory");
    for (const n of Object.values(cards)) {
      await insert(db, "inventory_catalog_items", {
        catalog_item_id: card(n),
        title: `Seen ${n}`,
        status: "active",
        language_code: "en",
        product_schema: n === cards.graded || n === cards.tin ? gradable : plain,
        card_variant: null,
        card_number: numbers[n],
        ...(n === cards.tin ? { blueprint_id: catalogSeedIds.blueprints.yugiohCardPrint } : {}),
        updated_at: then,
      });
      await insert(db, "inventory_catalog_external_catalog_item_references", {
        provider_key: "tcgplayer",
        external_key: `product:${n}`,
        catalog_item_id: card(n),
        updated_at: then,
      });
    }
  }
}

/** A listing whose seller is asked whether it is this printing. */
const open = (sku: number, of: number, named: string, change: Row = {}): Row => {
  const row = listing(sku, of, asked(printing, [optionOf(named)], "choose-printing"));
  return {
    ...row,
    listing: {
      ...(row.listing as Readonly<Record<string, unknown>>),
      productName: `Seen ${of}`,
      number: numbers[of],
    },
    facts: { ...(row.facts as Readonly<Record<string, unknown>>), printing: named },
    ...change,
  };
};
/** One that nobody has read yet. */
const unread = (sku: number, like: number, change: Row = {}): Row => ({
  ...open(sku, like, first),
  state: "matching",
  reason: null,
  facts: null,
  catalog_item_id: null,
  dimension_id: null,
  question_options: "[]",
  ...change,
});
const numbered = (row: Row, number: string): Row => ({
  ...row,
  listing: { ...(row.listing as Readonly<Record<string, unknown>>), number },
});
const matched = (row: Row, of: number): Row => ({
  ...row,
  state: "matched",
  reason: null,
  dimension_id: null,
  question_options: "[]",
  product_id: `${card(of)}::condition:near-mint`,
});

async function lists(bench: Bench, rows: readonly Row[]) {
  await prepare(bench);
  await has(bench, rows);
}

/** Says the same of each listing on both sides, in the order they were sent in. */
let door: Door = "back";
async function becomes(bench: Bench, name: string, skus: readonly Listed[], right: readonly string[]) {
  door = door === "front" ? "back" : "front";
  const { native } = await bench.compare.same(name, 200, confirm(bench, page(...skus)), { door });
  const of = (outcome: string) => right.filter((one) => one === outcome).length;
  const [confirmed, changed] = [of("confirmed"), of("changed")];
  const told = JSON.stringify({
    kind: "confirmed",
    confirmed,
    changed,
    needsLook: right.length - confirmed - changed,
    skus: skus.map(([sku], n) => ({ skuId: String(sku), outcome: right[n] })),
  });
  bench.compare.note(name, native.text === told ? null : `says ${native.text}`);
}
async function isRefused(bench: Bench, name: string, ask: Ask) {
  const { native } = await bench.compare.same(name, 409, ask);
  bench.compare.note(name, native.text === another ? null : `says ${native.text}`);
}

export async function refused(bench: Bench) {
  await lists(bench, [open(7701, cards.dragon, first)]);
  const { compare } = bench;
  const many = (count: number) => page(...Array.from({ length: count }, (_, n) => [8_000_000 + n, 1] as const));
  for (const [name, ask, told] of [
    ["no JSON", post(bench, "confirm-printings", "{"), misread],
    ["nothing", post(bench, "confirm-printings", ""), misread],
    ["a list", post(bench, "confirm-printings", page([7701, 1])), misread],
    ["no listings", post(bench, "confirm-printings", {}), misread],
    ["listings in a text", confirm(bench, "7701"), misread],
    ["listings by name", confirm(bench, { 7701: 1 }), misread],
    ["null", confirm(bench, [null]), misread],
    ["a listing in a list", confirm(bench, [["7701", 1]]), misread],
    ["a listing that is a number", confirm(bench, [{ skuId: 7701, revision: 1 }]), misread],
    ["a listing without its revision", confirm(bench, [{ skuId: "7701" }]), misread],
    ["a listing at a text", confirm(bench, [{ skuId: "7701", revision: "1" }]), misread],
    ["one that is right and one that is not", confirm(bench, [...page([7701, 1]), {}]), misread],
    ["none", confirm(bench, []), invalid],
    ["more than a page", confirm(bench, many(101)), invalid],
    ["one twice", confirm(bench, page([7701, 1], [7701, 2])), invalid],
    ["what is no SKU", confirm(bench, page(["sku-7701", 1])), invalid],
    ["a SKU that begins with zero", confirm(bench, page(["07701", 1])), invalid],
    ["a SKU that is too long", confirm(bench, page(["12345678901234567", 1])), invalid],
    ["a revision before the first", confirm(bench, page([7701, 0])), invalid],
    ["half a revision", confirm(bench, page([7701, 1.5])), invalid],
    ["a revision nobody can count to", confirm(bench, page([7701, 9_007_199_254_740_992])), invalid],
  ] as const satisfies readonly (readonly [string, Ask, string])[]) {
    const { native } = await compare.same(`printings of ${name}`, 400, ask);
    compare.note(`printings of ${name}`, native.text === told ? null : `says ${native.text}`);
  }
  await compare.same("printings of a whole page nobody has", 200, confirm(bench, many(100)));
  await compare.same("a printing with more said of it", 200, confirm(bench, [{ skuId: "7999", revision: 1, more: 1 }]));
  await stands(bench, "what was refused", { 7701: `needs-you choose-printing ${printing}` });
}

export async function callers(bench: Bench) {
  await lists(bench, []);
  for (const [name, caller] of Object.entries(bench.fixture.callers))
    await bench.compare.same(
      `a page of printings by ${name}`,
      refusal(caller, "inventory.manage") ?? 200,
      confirm(bench, page([7701, 1]), name as CallerName),
    );
}

const isMatched = "matched condition:near-mint";
const isAsked = `needs-you choose-printing ${printing}`;

export async function confirmed(bench: Bench) {
  const rows = [
    open(7701, cards.dragon, first),
    open(7702, cards.dragon, first),
    open(7703, cards.wizard, first),
    open(7704, cards.wizard, unlimited),
    open(7705, cards.knight, unlimited),
  ];
  const shown = [7705, 7701, 7703, 7702, 7704].map((sku) => [sku, 1] as const);
  const apart = "another-printing";
  await lists(bench, rows);
  await becomes(bench, "three cards, one in two printings", shown, [
    "confirmed",
    "confirmed",
    apart,
    "confirmed",
    apart,
  ]);
  const right = { 7701: isMatched, 7702: isMatched, 7703: isAsked, 7704: isAsked, 7705: isMatched };
  await stands(bench, "three cards", right);
  await becomes(bench, "the same once more", shown, ["changed", "changed", apart, "changed", apart]);
  await stands(bench, "three cards once more", right);

  await lists(bench, [
    open(7711, cards.dragon, first),
    open(7712, cards.dragon, unlimited),
    open(7713, cards.dragon, "1ST EDITION"),
  ]);
  await answers(bench, "the first printing of a card", 7711, optionOf(first), 1, "matched");
  await isRefused(bench, "a second printing of it", answer(bench, 7712, optionOf(unlimited)));
  await bench.compare.same("the first one set aside", 200, setAside(bench, 7711, true, 2));
  await isRefused(bench, "a second one after that", answer(bench, 7712, optionOf(unlimited)));
  await answers(bench, "another listing of the first", 7713, optionOf(first), 1, "matched");
  await stands(bench, "one printing of a card", { 7711: `${isMatched} ignored`, 7712: isAsked, 7713: isMatched });

  // A question that is set aside is nobody's printing, and is not answered with the others.
  await lists(bench, [
    open(7721, cards.dragon, first),
    open(7722, cards.dragon, unlimited, { ignored: true }),
    matched(open(7723, cards.wizard, first), cards.wizard),
    open(7724, cards.knight, first),
    open(7724, cards.knight, unlimited, { account_id: accounts.stranger }),
  ]);
  await becomes(
    bench,
    "what else may be on a page",
    [
      [7722, 1],
      [7999, 1],
      [7723, 1],
      [7724, 2],
      [7721, 1],
    ],
    ["changed", "changed", "changed", "changed", "confirmed"],
  );
  await becomes(bench, "one that another seller has too", [[7724, 1]], ["confirmed"]);
  await stands(bench, "what else was on a page", { 7721: isMatched, 7722: `${isAsked} ignored`, 7724: isMatched });
  await everywhere(bench, `DELETE FROM ${tables.links} WHERE account_id = $1`, [accounts.stranger]);

  // A printing that was confirmed for one card counts for the card its listing is of by now.
  const moved = (sku: number, named: string): Row =>
    open(sku, cards.graded, named, {
      ...asked("form", ["raw", "graded"], "choose-form"),
      seller_selection: JSON.stringify([{ dimensionId: printing, optionId: optionOf(named) }]),
    });
  await lists(bench, [moved(7731, first), moved(7732, unlimited), open(7733, cards.graded, first)]);
  await isRefused(bench, "the form of one whose card has another printing", answer(bench, 7731, "raw"));
  await isRefused(bench, "the printing of one whose card has another", answer(bench, 7733, optionOf(first)));
  await everywhere(bench, `UPDATE ${tables.links} SET facts = jsonb_set(facts, '{printing}', '"1st Edition"')`);
  await answers(bench, "the form, once all are of one printing", 7732, "raw", 1, "needs-you");
  await answers(bench, "the form of the first of them", 7731, "raw", 1, "matched");

  await lists(bench, [
    open(7741, cards.dragon, first, { facts: { ...(open(7741, 999, first).facts as Row) } }),
    open(7742, cards.wizard, first),
  ]);
  await becomes(
    bench,
    "one whose card is no more",
    [
      [7741, 1],
      [7742, 1],
    ],
    ["changed", "confirmed"],
  );
  await stands(bench, "one whose card is no more", { 7741: "excluded not-in-catalog", 7742: isMatched });
}

export async function doubtful(bench: Bench) {
  const facts = (of: number, named: string) => open(7752, of, named).facts as Row;
  const reference = { provider_key: "tcgplayer", external_key: "sku:7759", updated_at: then };
  await prepare(bench);
  for (const side of sides)
    await insert(bench.databases.on(side, "inventory"), "inventory_catalog_external_product_references", {
      ...reference,
      catalog_item_id: card(cards.dragon),
      selected_options: "[]",
    });
  for (const [name, other, right] of [
    ["one nobody has read", unread(7752, cards.dragon), "still-matching"],
    ["one without a number", numbered(unread(7752, cards.dragon), "001"), "still-matching"],
    ["one of another number", numbered(unread(7752, cards.dragon), "OTH-001"), "confirmed"],
    [
      "one that is read for it",
      numbered(unread(7752, cards.dragon, { candidate_product_id: "921" }), "OTH-001"),
      "still-matching",
    ],
    ["one that is read for another", unread(7752, cards.wizard, { candidate_product_id: "922" }), "confirmed"],
    ["one that is not it", unread(7752, cards.dragon, { refused_product_ids: "{921}" }), "confirmed"],
    ["one that is set aside", unread(7752, cards.dragon, { ignored: true }), "confirmed"],
    ["one that Catalog names", unread(7759, cards.wizard), "still-matching"],
    ["one of another printing", unread(7752, cards.wizard, { facts: facts(921, unlimited) }), "another-printing"],
    ["one of the same printing", unread(7752, cards.wizard, { facts: facts(921, first) }), "confirmed"],
    ["one that is known to be another", unread(7752, cards.dragon, { facts: facts(922, unlimited) }), "confirmed"],
  ] as const satisfies readonly (readonly [string, Row, string])[]) {
    await lists(bench, [open(7751, cards.dragon, first), other]);
    await becomes(bench, `beside ${name}`, [[7751, 1]], [right]);
  }
  // Whoever answers for one listing alone need not wait.
  await lists(bench, [open(7751, cards.dragon, first), unread(7752, cards.dragon)]);
  await answers(bench, "one alone beside one nobody has read", 7751, optionOf(first), 1, "matched");

  const stocked = async (n: number, product: string, quantity: number) => {
    for (const side of sides)
      await insert(bench.databases.on(side, "inventory"), "inventory_items", {
        item_id: item(n),
        account_id: accounts.owner,
        catalog_catalog_item_id: card(n),
        product_id: product,
        storage_location_id: id("loc", locations.main),
        total_quantity: quantity,
        last_stream_version: 1,
        created_at: then,
        updated_at: then,
      });
  };
  await stocked(cards.dragon, `${card(cards.dragon)}::condition:good`, 1);
  await stocked(cards.wizard, `${card(cards.wizard)}::condition:near-mint`, 2);
  await stocked(cards.knight, `${card(cards.knight)}::condition:good`, 0);
  await lists(bench, [
    open(7761, cards.dragon, first),
    matched(open(7762, cards.wizard, first), cards.wizard),
    open(7763, cards.wizard, first),
    open(7764, cards.knight, first),
  ]);
  await becomes(
    bench,
    "cards that are in stock",
    [
      [7761, 1],
      [7763, 1],
      [7764, 1],
    ],
    ["other-stock", "confirmed", "confirmed"],
  );
  await answers(bench, "one alone of a card that is in stock", 7761, optionOf(first), 1, "matched");
  await stands(bench, "cards that are in stock", { 7761: isMatched, 7763: isMatched, 7764: isMatched });
  for (const n of [cards.dragon, cards.wizard, cards.knight])
    await everywhere(bench, "DELETE FROM inventory_items WHERE item_id = $1", [item(n)]);
}

/** Another answer has the card, and is done before this one looks. */
const takes = (of: number, other: number) => async (client: PgPoolClient) => {
  const lock = `inventory.channel-sku-printing:${accounts.owner}:${card(of)}`;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lock]);
  await client.query(
    `UPDATE ${tables.links} SET state = 'matched', reason = NULL, dimension_id = NULL, question_options = '[]',
        product_id = 'taken', revision = revision + 1 WHERE account_id = $1 AND sku_id = $2`,
    [accounts.owner, String(other)],
  );
};

export async function heldUp(bench: Bench) {
  await lists(bench, [
    open(7771, cards.dragon, first),
    open(7772, cards.dragon, unlimited),
    open(7773, cards.wizard, first),
    open(7774, cards.wizard, unlimited),
  ]);
  for (const [name, status, ask, of, other] of [
    ["an answer about a card that is being answered about", 409, answer(bench, 7772, optionOf(unlimited)), 921, 7771],
    ["a page with a card that is being answered about", 200, confirm(bench, page([7773, 1])), 922, 7774],
  ] as const)
    await blocking(
      bench,
      takes(of, other),
      async (free) => {
        const told = bench.compare.same(name, status, ask);
        await waiting(bench, "inventory");
        await free();
        const { native } = await told;
        bench.compare.note(name, native.text.includes('"another-printing"') ? null : `says ${native.text}`);
      },
      "inventory",
    );
  await stands(bench, "one printing of each", { 7772: isAsked, 7773: isAsked });

  // Two printings of a card at once, at either host.
  const { databases, compare } = bench;
  for (let round = 0; round < 3; round++) {
    await lists(
      bench,
      Array.from({ length: 12 }, (_, n) => open(7780 + n, cards.dragon, n % 4 < 2 ? first : unlimited)),
    );
    const asks = Array.from({ length: 12 }, (_, n) => answer(bench, 7780 + n, optionOf(n % 4 < 2 ? first : unlimited)));
    const told = await atOnce(bench, "two printings at once", [200, 409], asks);
    const { rows } = await databases.on("native", "inventory").query<{ printings: string; listings: string }>(
      `SELECT count(DISTINCT facts ->> 'printing') AS printings, count(*) AS listings FROM ${tables.links}
        WHERE account_id = $1 AND state = 'matched'`,
      [accounts.owner],
    );
    const isOne = rows[0]!.printings === "1" && rows[0]!.listings === "6";
    compare.note("two printings at once", isOne ? null : JSON.stringify(rows[0]));
    compare.note("how many were told", told.filter(({ status }) => status === 200).length === 6 ? null : "not six");
  }
}

/** One whose seller is asked what form the card has, and then, of most printings, whether it is that one. */
const formOf = (sku: number, named: string, change: Row = {}): Row => ({
  ...open(sku, cards.tin, named),
  ...asked("form", ["raw", "graded"], "choose-form"),
  ...change,
});
/** One with its raw product ready for the answer about all of them. */
const ready = (sku: number, named: string): Row =>
  formOf(sku, named, {
    reason: "confirm-raw-listings",
    raw_candidate: {
      productId: `${card(cards.tin)}::form:raw|condition:near-mint`,
      selectedOptions: [
        { dimensionId: "form", optionId: "raw" },
        { dimensionId: "condition", optionId: "near-mint" },
      ],
    },
  });
const isRaw = "matched form:raw|condition:near-mint seller-answer";

/** A card that was printed in one edition settles that printing, unless its seller has another one of it. */
export async function settled(bench: Bench) {
  const byThem = JSON.stringify([{ dimensionId: printing, optionId: optionOf(unlimited) }]);
  for (const [name, other, state] of [
    ["nothing else", open(7802, cards.dragon, unlimited), "matched"],
    ["another printing", matched(open(7802, cards.tin, unlimited), cards.tin), "needs-you"],
    [
      "another printing that is set aside",
      { ...matched(open(7802, cards.tin, unlimited), cards.tin), ignored: true },
      "needs-you",
    ],
    ["another printing that waits for the answer about all", ready(7802, unlimited), "needs-you"],
    ["another printing its seller confirmed", formOf(7802, unlimited, { seller_selection: byThem }), "needs-you"],
    ["another printing nobody confirmed", open(7802, cards.tin, unlimited), "matched"],
    ["one confirmed for another card", open(7802, cards.tin, unlimited, { seller_selection: byThem }), "matched"],
    [
      "another printing that is held out",
      formOf(7802, unlimited, { state: "excluded", reason: "not-in-catalog" }),
      "matched",
    ],
    ["the same by another name", matched(open(7802, cards.tin, "First Edition"), cards.tin), "matched"],
    ["the same by its short name", matched(open(7802, cards.tin, "1st"), cards.tin), "matched"],
    ["the same in foil", matched(open(7802, cards.tin, "1st Edition Holofoil"), cards.tin), "needs-you"],
    [
      "another seller's printing",
      { ...matched(open(7802, cards.tin, unlimited), cards.tin), account_id: accounts.stranger },
      "matched",
    ],
  ] as const satisfies readonly (readonly [string, Row, string])[]) {
    await lists(bench, [formOf(7801, first), other]);
    await answers(bench, `a card of one edition beside ${name}`, 7801, "raw", 1, state);
    await stands(bench, `a card of one edition beside ${name}`, { 7801: state === "matched" ? isRaw : isAsked });
    if (state === "needs-you")
      await isRefused(bench, `its edition beside ${name}`, answer(bench, 7801, optionOf(first), 2));
  }
  await everywhere(bench, `DELETE FROM ${tables.links} WHERE account_id = $1`, [accounts.stranger]);

  // One that waits with its product ready has its printing, for a single answer and for a page.
  await lists(bench, [ready(7811, first), open(7812, cards.tin, unlimited), open(7813, cards.tin, "First Edition")]);
  await isRefused(bench, "a printing beside one that waits", answer(bench, 7812, optionOf(unlimited)));
  await becomes(bench, "a page with a printing beside one that waits", [[7812, 1]], ["another-printing"]);
  await answers(bench, "the same printing beside one that waits", 7813, optionOf("First Edition"), 1, "needs-you");

  // Any card's edition is one printing under all its names.
  await lists(bench, [
    matched(open(7821, cards.dragon, unlimited), cards.dragon),
    open(7822, cards.dragon, "Unlimited Edition"),
    open(7823, cards.dragon, "unlimited"),
    open(7824, cards.dragon, "Limited"),
    matched(open(7825, cards.wizard, "Limited"), cards.wizard),
    open(7826, cards.wizard, "Limited Edition"),
  ]);
  await answers(bench, "an edition by another name", 7822, optionOf("Unlimited Edition"), 1, "matched");
  await isRefused(bench, "another edition", answer(bench, 7824, optionOf("Limited")));
  await becomes(
    bench,
    "a page of editions by other names",
    [
      [7823, 1],
      [7826, 1],
      [7824, 1],
    ],
    ["another-printing", "confirmed", "another-printing"],
  );
  await stands(bench, "editions by other names", { 7822: isMatched, 7823: isAsked, 7824: isAsked, 7826: isMatched });
}

/** Such an answer waits for one about the card's other printing, and the other for it. */
export async function settledAtOnce(bench: Bench) {
  const { databases, compare } = bench;
  await lists(bench, [formOf(7831, first), open(7832, cards.tin, unlimited)]);
  await blocking(
    bench,
    takes(cards.tin, 7832),
    async (free) => {
      const told = compare.same("the form of a card that is being answered about", 200, answer(bench, 7831, "raw"));
      await waiting(bench, "inventory");
      await free();
      const { native } = await told;
      compare.note(
        "the form, once the other is done",
        native.text.includes('"needs-you"') ? null : `says ${native.text}`,
      );
    },
    "inventory",
  );
  await stands(bench, "a card that was answered about", { 7831: isAsked });
  // No other answer has to wait for it.
  await lists(bench, [formOf(7833, unlimited), open(7834, cards.tin, first)]);
  await blocking(
    bench,
    takes(cards.tin, 7834),
    async () => {
      await compare.same("the form of a printing the card does not settle", 200, answer(bench, 7833, "raw"));
    },
    "inventory",
  );

  for (let round = 0; round < 3; round++) {
    const isFirst = (n: number) => n % 4 < 2;
    const open12 = Array.from({ length: 12 }, (_, n) =>
      isFirst(n) ? formOf(7840 + n, first) : open(7840 + n, cards.tin, unlimited, { seller_selection: saidRaw }),
    );
    await lists(bench, open12);
    const asks = open12.map((_, n) => answer(bench, 7840 + n, isFirst(n) ? "raw" : optionOf(unlimited)));
    await atOnce(bench, "a card's own edition and another at once", [200, 409], asks);
    for (const side of sides) {
      const { rows } = await databases.on(side, "inventory").query<{ printings: string; listings: string }>(
        `SELECT count(DISTINCT facts ->> 'printing') AS printings, count(*) AS listings FROM ${tables.links}
          WHERE account_id = $1 AND state = 'matched'`,
        [accounts.owner],
      );
      const isOne = rows[0]!.printings === "1" && rows[0]!.listings === "6";
      compare.note(`a card's own edition and another at once (${side})`, isOne ? null : JSON.stringify(rows[0]));
    }
  }
}
const saidRaw = JSON.stringify([{ dimensionId: "form", optionId: "raw" }]);

/** The host dies at the second of three listings, and the page is sent again. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const shown = [7791, 7792, 7793].map((sku) => [sku, 1] as const);
  for (const isStored of [false, true]) {
    await lists(bench, [
      open(7791, cards.dragon, first),
      open(7792, cards.wizard, first),
      open(7793, cards.knight, first),
    ]);
    const name = `a page cut off ${isStored ? "at a commit" : "in the middle"}`;
    const write = {
      table: tables.links,
      on: isStored
        ? `AFTER UPDATE ON ${tables.links} DEFERRABLE INITIALLY DEFERRED`
        : `BEFORE UPDATE ON ${tables.links}`,
      when: "NEW.sku_id = '7792'",
      ...(isStored ? { kind: "CONSTRAINT" as const } : {}),
    };
    const ask = confirm(bench, page(...shown));
    const undo = [await trap(databases.on("native", "inventory"), !isStored, write)];
    // The other side has what was done before, as it fails at the same listing.
    undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    await compare.alone(`${name}, on the other side`, "typescript", ask, "front", 500);
    await cutOff(bench, name, ask);
    for (const drop of undo) await drop();
    await bench.restart();
    if (isStored)
      await compare.alone(
        `${name}, its listing on the other side`,
        "typescript",
        confirm(bench, page([7792, 1])),
        "front",
        200,
      );
    await becomes(bench, `${name}, sent again`, shown, ["changed", isStored ? "changed" : "confirmed", "confirmed"]);
    await stands(bench, name, { 7791: isMatched, 7792: isMatched, 7793: isMatched });
  }
}
