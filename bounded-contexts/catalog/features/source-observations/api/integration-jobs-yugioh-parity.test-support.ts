import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import { cutShort, type World } from "./integration-jobs-native-runner-parity.test-support";
import type { Bench } from "./integration-jobs-tcgdex-parity.test-support";

const CARDS = "ygoprodeck:yugioh:single-card:reference-data";
const SETS = "ygoprodeck:yugioh:set:reference-data";
const PRO = "https://db.ygoprodeck.com/api/v7/";
const LIST = PRO + "cardsets.php";
const DECK = "Starter Deck: Yugi";
const DECK_CARDS = PRO + "cardinfo.php?cardset=Starter+Deck%3A+Yugi";

const FILE_SETS = "ygojson:yugioh:set:reference-data";
const SEALED = "ygojson:yugioh:sealed-product:reference-data";
const FILES = "https://raw.githubusercontent.com/iconmaster5326/YGOJSON/refs/heads/v1/individual/";
const ID = "11111111-1111-4111-8111-111111111111";
const BOX = "22222222-2222-4222-8222-222222222222";
const SET_FILE = `${FILES}sets/${ID}.json`;
const BOX_FILE = `${FILES}sealedProducts/${BOX}.json`;

/** A print as YGOPRODeck lists it. */
const print = (number: string, rarity: JsonValue = "Ultra Rare", given: JsonObject = {}): JsonObject => ({
  set_name: DECK,
  set_code: "SDY-" + number,
  set_rarity: rarity,
  set_rarity_code: "(UR)",
  set_price: "1.23",
  ...given,
});
const picture = (id: JsonValue): JsonObject => ({
  id,
  image_url: `https://images.ygoprodeck.com/images/cards/${id}.jpg`,
  image_url_small: `https://images.ygoprodeck.com/images/cards_small/${id}.jpg`,
});
const card = (id: number, prints: JsonValue, given: JsonObject = {}): JsonObject => ({
  ...{ id, name: "Card " + id, type: "Normal Monster", frameType: "normal", desc: "Says something." },
  ...{ race: "Spellcaster", attribute: "DARK", archetype: "Card", card_sets: prints },
  ...{ card_images: [picture(id)], card_prices: [{ tcgplayer_price: "0.10" }], ...given },
});
const answer = (of: JsonValue) => ({ body: JSON.stringify(of) });
/** What YGOPRODeck answers instead of data. */
const complaint = (error: string) => answer({ error });
const listed: JsonValue = [
  { set_name: "SDY", set_code: "XX", num_of_cards: 1 },
  { set_name: DECK, set_code: "SDY", num_of_cards: 50, tcg_date: "2002-03-29", set_image: "https://images/sdy.jpg" },
  { set_name: "Without A Date", set_code: "WAD" },
  { set_name: null, set_code: "NUL", num_of_cards: 2, tcg_date: "2003-01-01" },
];

/** A set or sealed product as YGOJSON writes it. */
const file = (id: string, given: JsonObject = {}): JsonObject => ({
  ...{
    id,
    name: { en: "Blue Eyes", fr: "Yeux Bleus" },
    contents: [{ locales: ["en"], packs: [{ set: ID, qty: 24 }] }],
  },
  locales: { en: { language: "en", date: "2002-03-08", image: "https://ms.yugipedia.com/a.png" } },
  ...{ externalIDs: { yugipedia: { id: 67890, name: "Blue Eyes" }, dbIDs: [100000002] }, ...given },
});

/** Sets, cards and sealed products of both providers of Yu-Gi-Oh!. */
export async function setsOfYugioh(bench: Bench) {
  const { native, inc, provider, both, note, copy, gone, project, parity, worked, ts, placed, state, facts } = bench;
  type More = Parameters<Bench["imported"]>[1];
  const cards = (given: JsonObject = {}, more?: More) =>
    bench.imported(
      { ...{ provider: "ygoprodeck", ingestionUnitKey: CARDS, setId: "SDY", setName: DECK }, ...given },
      more,
    );
  const asSet = { ingestionUnitKey: SETS };
  /** No request can name one card. */
  const alone = (productId: string) =>
    cards({}, { payload: { scope: { provider: "ygoprodeck", ingestionUnitKey: CARDS, productId } } });

  // Each way a print says its rarity, rows that say a print twice, prints of other sets, and pictures.
  const second = DECK_CARDS + "&num=30&offset=30";
  const several = [
    ...Array.from({ length: 27 }, (_, i) => card(i + 1, [print(String(i + 1))])),
    card(40, [print("040"), print("040", "Common"), print("040", " ultra rare "), print("040", "New")]),
    card(41, [print("041", "New Artwork"), print("041", "2"), print("E41", "European debut")]),
    card(42, [print("042", "cr"), print("142", "Short Print"), print("242", "Starfoil"), print("342", "Extra Secret")]),
    card(43, [print("043", null), print("143", ""), print("243", 5), print("343", "Platinum Secret Rare")]),
    card(44, [
      print("044", "Common", { set_name: "Another Deck" }),
      print("044", "Common", { set_name: " starter DECK: yugi " }),
    ]),
  ];
  const rest = [
    card(45, null),
    card(46, [print("046")], { card_images: [picture(46), picture(460)] }),
    card(47, [print("006")], { name: "Dark Magician", card_images: [picture(47), picture(47)] }),
    card(48, [print("006")], { name: "Dark Magician", card_images: [picture(48), { id: 9 }] }),
    card(49, [print("049")], {
      card_images: null,
      card_prices: null,
      name: "Zoe\u0308 \u00a0",
      "10": 1,
      "9": { z: 1e21 },
    }),
    card(50, [print("050")], { desc: "\u00e9 long ".repeat(9_000) }),
    card(51, [print("051", "Common", { set_code: null })], { race: null, attribute: null, archetype: null }),
  ];
  provider.says({
    [DECK_CARDS]: answer({ data: several, meta: { current_rows: 32, next_page: second } }),
    [second]: answer({ data: rest, meta: { current_rows: 7 } }),
    [LIST]: answer(listed),
  });
  await both("ka-cards", await cards());
  await both("ka-cards-again", await cards());
  await both("ka-by-code", await cards({ setName: null }));
  await both("ka-set", await cards(asSet));
  await both("ka-set-again", await cards(asSet));
  for (const [what, code] of [
    ["name-before-code", "SDY"],
    ["undated", "wad"],
    ["nameless", "NUL"],
    ["unknown", "none"],
  ] as const) {
    await both("ka-set-" + what, await cards({ ...asSet, setId: code, setName: null }));
  }
  provider.says({ [PRO + "cardinfo.php?id=40"]: answer({ data: [several[0]!, several[27]!] }) });
  await both("ka-one-card", await alone("40"));
  provider.says({ [PRO + "cardinfo.php?id=45"]: answer({ data: [rest[0]!] }) });
  await both("ka-printless", await alone("45"));
  await both("ka-no-such-card", await alone("46"));
  provider.says({ [PRO + "cardinfo.php?id=46"]: answer({ data: [rest[0]!], meta: null }) });
  await both("ka-another-card", await alone("46"));
  await gone();
  await placed("scope_tsp", { provider_key: "ygoprodeck", unit_key: CARDS, set_id: "SDY", set_name: DECK });
  provider.says({ [DECK_CARDS]: answer({ data: several.slice(25) }) });
  for (const turn of ["run", "run-again"]) {
    await both("kb-" + turn, await cards({}, { run: "run_cards" }));
    await project();
  }
  await gone();
  console.info("ka, kb: cards and sets of YGOPRODeck");

  const page = (data: JsonValue, given: JsonObject = {}): World => ({ [DECK_CARDS]: answer({ data, ...given }) });
  const wrong: Readonly<Record<string, World>> = {
    "not-found": {},
    busy: { [DECK_CARDS]: { status: 429, body: "{}" } },
    "hung-up": { [DECK_CARDS]: { hangsUp: true } },
    "cut-short": { [DECK_CARDS]: cutShort('{"data":[') },
    told: { [DECK_CARDS]: complaint("No card matching your query was found in the database.") },
    "told-later": {
      [DECK_CARDS]: answer({ data: [card(1, [print("1")])], meta: { next_page: second } }),
      [second]: complaint("Too far."),
    },
    "no-data": { [DECK_CARDS]: answer({ meta: {} }) },
    empty: page([]),
    "no-more": page([card(1, [print("1")])], { meta: { next_page: "" } }),
    nameless: page([card(1, [print("1")]), card(2, [print("2")], { name: null }), card(3, [print("3")])]),
    idless: page([card(1, [print("1")]), card(2, [print("2")], { id: null })]),
    "blank-id": page([card(1, [print("1")], { id: " " })]),
  };
  for (const [what, world] of Object.entries(wrong)) {
    provider.says(world);
    await both("kc-" + what, await cards());
    await gone();
  }
  provider.says({ [LIST]: complaint("Closed.") });
  await both("kc-list-told", await cards({ setName: null }));
  await both("kc-set-told", await cards(asSet));
  provider.says({ [LIST]: answer(listed) });
  await both("kc-unknown-code", await cards({ setId: "none", setName: null }));
  await both("kc-nameless-code", await cards({ setId: "nul", setName: null }));
  const undated = { set_name: "Without A Date", set_code: "WAD-001" };
  const named = PRO + "cardinfo.php?cardset=Without+A+Date";
  provider.says({ [LIST]: answer(listed), [named]: answer({ data: [card(1, [print("1", "Common", undated)])] }) });
  await both("kc-by-code", await cards({ setId: "wad", setName: null }));
  await gone();
  console.info("kc: what YGOPRODeck refuses");

  const files = (given: JsonObject = {}, more?: More) =>
    bench.imported(
      { ...{ provider: "ygojson", ingestionUnitKey: FILE_SETS, setId: ID, setName: "Blue Eyes" }, ...given },
      more,
    );
  const box = { ingestionUnitKey: SEALED, language: "en", setId: null, setName: null, productId: BOX };
  provider.says({ [SET_FILE]: answer(file(ID)), [BOX_FILE]: answer(file(BOX, { boxOf: [ID, "another"] })) });
  await both("la-set", await files());
  await both("la-set-again", await files());
  await both("la-set-by-name", await files({ setId: null, setName: ID }));
  await both("la-set-named", await files({ setId: null, setName: "Blue Eyes" }));
  await both("la-box", await files(box));
  await both("la-box-again", await files(box));
  provider.says({
    [SET_FILE]: answer(file(ID, { name: { en: "Blue Eyes!" }, locales: { fr: { date: "2003-01-01" } } })),
    [BOX_FILE]: answer(file(BOX, { name: { fr: " Bo\u0308ite " }, boxOf: null, text: "\u00e9 long ".repeat(9_000) })),
  });
  await both("la-set-changed", await files());
  await both("la-box-changed", await files(box));
  await gone();
  await placed("scope_tsp", { provider_key: "ygojson", unit_key: SEALED, set_id: ID, set_name: "Blue Eyes" });
  provider.says({ [BOX_FILE]: answer(file(BOX, { boxOf: [ID] })) });
  for (const turn of ["run", "run-again"]) {
    await both("lb-" + turn, await files(box, { run: "run_boxes" }));
    await project();
  }
  await gone();
  const odd: Readonly<Record<string, World>> = {
    "not-found": {},
    busy: { [SET_FILE]: { status: 503, body: "{}" } },
    "hung-up": { [SET_FILE]: { hangsUp: true } },
    "cut-short": { [SET_FILE]: cutShort('{"id":"') },
    "another-id": { [SET_FILE]: answer(file("another")) },
    "number-id": { [SET_FILE]: answer(file(ID, { id: 7 })) },
    "null-id": { [SET_FILE]: answer(file(ID, { id: null })) },
    "blank-id": { [SET_FILE]: answer(file(ID, { id: " " })) },
    "object-id": { [SET_FILE]: answer(file(ID, { id: {} })) },
    nameless: { [SET_FILE]: answer(file(ID, { name: null })) },
    dateless: { [SET_FILE]: answer(file(ID, { locales: null })) },
    "a-list": { [SET_FILE]: { body: "[1]" } },
    "a-number": { [SET_FILE]: { body: "5" } },
  };
  for (const [what, world] of Object.entries(odd)) {
    provider.says(world);
    await both("lc-" + what, await files());
    await gone();
  }
  console.info("la, lb, lc: files of YGOJSON");

  // JavaScript has words of its own for what it cannot read, and the lane asks at no other address.
  const unreadable: Readonly<Record<string, readonly [World, () => Promise<string>]>> = {
    "file-page": [{ [SET_FILE]: { body: "<html>" } }, files],
    "file-null": [{ [SET_FILE]: { body: "null" } }, files],
    page: [{ [DECK_CARDS]: { body: "<html>" } }, cards],
    null: [{ [DECK_CARDS]: { body: "null" } }, cards],
    "null-card": [page([card(1, [print("1")]), null]), cards],
    "list-object": [{ [LIST]: { body: "{}" } }, () => cards(asSet)],
    elsewhere: [page([card(1, [print("1")])], { meta: { next_page: "https://example.com/next" } }), cards],
  };
  for (const [what, [world, asking]] of Object.entries(unreadable)) {
    provider.says(world);
    const job = await asking();
    await copy();
    note(
      "ld-" + what,
      await worked(),
      await ts(),
      await facts(native),
      await state(native, job),
      await state(inc, job),
    );
    note("ld-" + what + "-says", await bench.outcomes(native, job));
    await parity(false);
    await gone();
  }
  console.info("ld: answers that cannot be read");
}
