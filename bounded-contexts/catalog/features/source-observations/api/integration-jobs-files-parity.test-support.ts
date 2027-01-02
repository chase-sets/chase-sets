import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import { cutShort, type World } from "./integration-jobs-native-runner-parity.test-support";
import type { Bench } from "./integration-jobs-tcgdex-parity.test-support";

const CARDS = "mtgjson:mtg:single-card:reference-data";
const SETS = "mtgjson:mtg:set:reference-data";
const TSP = "https://mtgjson.com/api/v5/TSP.json";

/** A card as MTGJSON writes it, with what `given` says of it instead. */
const card = (number: string, given: JsonObject = {}): JsonObject => ({
  artist: "Someone",
  finishes: ["nonfoil"],
  identifiers: { scryfallId: "scryfall-" + number, tcgplayerProductId: "1" + number },
  layout: "normal",
  name: "Card " + number,
  number,
  rarity: "uncommon",
  type: "Creature \u2014 Sliver",
  uuid: "uuid-" + number,
  ...given,
});
const meta = { date: "2026-10-01", version: "5.2.2+20261001" };
const about: JsonObject = {
  ...{ baseSetSize: 301, block: "Time Spiral", booster: { default: { boosters: [] } }, code: "TSP" },
  ...{ isFoilOnly: false, isOnlineOnly: false, keyruneCode: "TSP", languages: ["English", "Japanese"] },
  ...{ mcmId: 48, mcmName: null, name: "Time Spiral", releaseDate: "2006-10-06", sealedProduct: [{ name: "Box" }] },
  ...{ tokens: [{ uuid: "token", name: "Half \ud83d" }], totalSetSize: 301, translations: {}, type: "expansion" },
};
const file = (cards: JsonValue, set: JsonObject = {}, whole: JsonObject = { meta }): World => ({
  [TSP]: { body: JSON.stringify({ ...whole, data: { ...about, cards, ...set } }) },
});
const without = (of: JsonObject, ...members: readonly string[]): JsonObject =>
  Object.fromEntries(Object.entries(of).filter(([member]) => !members.includes(member)));

/** Sets of a provider that sends each of them in one file. */
export async function setsInOneFile(bench: Bench) {
  const { native, inc, provider, both, note, copy, gone, project, parity, worked, ts, placed, state, facts } = bench;
  const imported = (given: JsonObject = {}, more?: Parameters<Bench["imported"]>[1]) =>
    bench.imported(
      { ...{ provider: "mtgjson", ingestionUnitKey: CARDS, setId: "tsp", setName: "Time Spiral" }, ...given },
      more,
    );
  const asSet = { ingestionUnitKey: SETS };

  // Each finish, what a card does not say, a land, members named by an index and a text of several events.
  const several = [
    ...Array.from({ length: 27 }, (_, i) => card(String(i + 1))),
    card("40", { finishes: ["etched", "nonfoil", "foil"] }),
    card("41", { finishes: ["foil"] }),
    card("42", { finishes: ["etched", "signed"] }),
    card("43", { finishes: [] }),
    card("44", { finishes: null, rarity: null, identifiers: {}, artist: null }),
    without(card("45"), "finishes", "rarity", "identifiers", "artist", "layout"),
    card("46", { name: "Forest", rarity: "common", type: "Basic Land \u2014 Forest" }),
    card("007", { name: " Zoe\u0308 \u00a0", "10": 1, "9": { z: 1e21, a: 1e-7 } }),
    card("48", { text: "\u00e9 long ".repeat(9_000) }),
  ];
  provider.says(file(several));
  await both("ja-cards", await imported());
  await both("ja-cards-again", await imported({ setId: " TsP " }));
  await both("ja-set", await imported(asSet));
  await both("ja-set-again", await imported(asSet));
  // Another version of the file changes each card, and a set another name.
  const later = { ...meta, version: "5.3.0" };
  provider.says(file(several.slice(0, 3), { name: "Time Spiral!", totalSetSize: null }, { meta: later }));
  await both("ja-cards-changed", await imported());
  await both("ja-set-changed", await imported(asSet));
  provider.says(file([card("1")], {}, {}));
  await both("ja-no-meta", await imported());
  await gone();
  provider.says(file([card("1")], {}, { meta: null }));
  await both("ja-null-meta", await imported());
  await both("ja-by-name", await imported({ setId: null, setName: "tsp" }));
  await gone();

  // What belongs to a sync run becomes candidates.
  await placed("scope_tsp", { provider_key: "mtgjson", unit_key: CARDS });
  provider.says(file(several.slice(25)));
  for (const turn of ["run", "run-again"]) {
    await both("jb-" + turn, await imported({}, { run: "run_files" }));
    await project();
  }
  await gone();
  console.info("ja, jb: sets in one file");

  const wrong: Readonly<Record<string, World>> = {
    "not-found": {},
    busy: { [TSP]: { status: 429, body: "{}" } },
    "hung-up": { [TSP]: { hangsUp: true } },
    "cut-short": { [TSP]: cutShort('{"data":{}') },
    marked: { [TSP]: { body: "\ufeff" + JSON.stringify({ data: { ...about, cards: [card("1")] } }) } },
    empty: { [TSP]: { body: "{}" } },
    "no-data": { [TSP]: { body: JSON.stringify({ meta: {}, data: "" }) } },
    "a-list": { [TSP]: { body: JSON.stringify({ data: [{ cards: [1] }] }) } },
    "no-cards": file([]),
    "null-cards": file(null),
    nameless: file([card("1"), card("2", { name: null }), card("3")]),
    "a-number": file([card("1"), 5]),
    "finishes-text": file([card("1", { finishes: "foil" }), card("2", { finishes: "nonfoil" })]),
    "odd-members": file([card("1", { finishes: [5, "foil", null], identifiers: 5, artist: 5, layout: null })]),
    "set-nameless": file([card("1")], { name: null }),
  };
  for (const [what, world] of Object.entries(wrong)) {
    provider.says(world);
    await both("jc-" + what, await imported());
    await gone();
  }
  provider.says(file([], { code: null }));
  await both("jc-codeless-set", await imported(asSet));
  provider.says(file([card("1")]));
  // No request can name one card.
  const one = { provider: "mtgjson", ingestionUnitKey: CARDS, productId: "1" };
  await both("jc-one-card", await imported({}, { payload: { scope: one } }));
  // A year of World Championship decks, by its code and in the file of another set.
  await both("jc-decks", await imported({ setId: null, setName: "WC97" }));
  provider.says(file([card("1")], { code: "WC97" }));
  await both("jc-decks-sent", await imported());
  await gone();
  // JavaScript has words of its own for what it cannot read.
  const unreadable: Readonly<Record<string, World>> = {
    page: { [TSP]: { body: "<html>" } },
    null: { [TSP]: { body: "null" } },
    "cards-object": file({ a: card("1") }),
    "null-card": file([card("1"), null, card("3")]),
    "finishes-number": file([card("1"), card("2", { finishes: 5 })]),
  };
  for (const [what, world] of Object.entries(unreadable)) {
    provider.says(world);
    const job = await imported();
    await copy();
    note(
      "jd-" + what,
      await worked(),
      await ts(),
      await facts(native),
      await state(native, job),
      await state(inc, job),
    );
    note("jd-" + what + "-says", await bench.outcomes(native, job));
    await parity(false);
    await gone();
  }
  console.info("jc, jd: files that cannot be read");
}
