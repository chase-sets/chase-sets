import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import type { World } from "./integration-jobs-native-runner-parity.test-support";
import type { Bench } from "./integration-jobs-tcgdex-parity.test-support";

const CAST = "https://api.lorcast.com/v0/sets/";
const CAST_CARDS = "lorcast:lorcana:single-card:reference-data";
const CAST_SETS = "lorcast:lorcana:set:reference-data";
const FILES = "https://lorcanajson.org/files/current/en/";
const FILE_CARDS = "lorcanajson:lorcana:single-card:reference-data";
const FILE_SETS = "lorcanajson:lorcana:set:reference-data";
const FIRST = "The First Chapter";

const answer = (of: JsonValue) => ({ body: JSON.stringify(of) });

/** A set and a card as Lorcast writes them. */
const castSet = (given: JsonObject = {}): JsonObject => ({
  ...{ id: "set_first", name: FIRST, code: "1", released_at: "2023-08-18", prereleased_at: "2023-08-01", ...given },
});
const cast = (number: string, given: JsonObject = {}): JsonObject => ({
  ...{ id: "crd_" + number, name: "Elsa " + number, version: "Snow Queen", layout: "normal", lang: "en" },
  ...{ released_at: "2023-08-18", ink: "Amethyst", type: ["Character"], rarity: "Uncommon" },
  image_uris: { digital: { small: `https://cards/${number}s.avif`, large: `https://cards/${number}.avif` } },
  ...{ collector_number: number, tcgplayer_id: Number(number) + 500_000, prices: { usd: "0.10" } },
  ...{ set: { id: "set_first", code: "1", name: FIRST }, ...given },
});

/** A card as LorcanaJSON writes it. */
const filed = (number: number, given: JsonObject = {}): JsonObject => ({
  ...{ id: number, fullName: `Elsa ${number} - Snow Queen`, simpleName: "elsa snow queen", name: "Elsa", number },
  ...{ rarity: "Uncommon", type: "Character", color: "Amethyst", setCode: "1", foilTypes: ["None", "Silver"] },
  images: { full: `https://api/${number}.jpg`, thumbnail: `https://api/${number}t.jpg` },
  ...{ externalLinks: { tcgPlayerId: number + 600_000, cardmarketId: 7 }, ...given },
});
const metadata = { formatVersion: "2.3.1", generatedOn: "2026-10-01T10:00:00", language: "en" };
const file = (cards: JsonValue, given: JsonObject = {}): JsonObject => ({
  ...{ metadata, code: "1", name: FIRST, releaseDate: "2023-08-18", type: "expansion", cards, ...given },
});

/** Sets and cards of both providers of Disney Lorcana. */
export async function setsOfLorcana(bench: Bench) {
  const { native, inc, provider, both, note, copy, gone, project, parity, worked, ts, placed, state, facts } = bench;
  type More = Parameters<Bench["imported"]>[1];
  const lorcast = (given: JsonObject = {}, more?: More) =>
    bench.imported(
      { ...{ provider: "lorcast", ingestionUnitKey: CAST_CARDS, setId: "1", setName: FIRST }, ...given },
      more,
    );
  const lorcana = (given: JsonObject = {}, more?: More) =>
    bench.imported(
      { ...{ provider: "lorcanajson", ingestionUnitKey: FILE_CARDS, setId: "1", setName: FIRST }, ...given },
      more,
    );
  const castAsSet = { ingestionUnitKey: CAST_SETS };
  const fileAsSet = { ingestionUnitKey: FILE_SETS };
  const [SET, CARDS] = [CAST + "1", CAST + "1/cards"];

  // What a card of Lorcast says of its name, type, pictures and day, and what it leaves out.
  const several = [
    ...Array.from({ length: 27 }, (_, i) => cast(String(i + 1))),
    cast("40", { version: null, tcgplayer_id: null, type: ["Action", "Song"] }),
    cast("41", { version: "elsa", ink: null, rarity: null, type: null }),
    cast("42", { image_uris: null, released_at: null, type: [] }),
    cast("43", { image_uris: { digital: null }, released_at: "soon", type: "Item", version: " " }),
    cast("44", { name: " Zoe\u0308 \u00a0", tcgplayer_id: "  77 ", type: ["A", null, 5] }),
    cast("45", { set: { code: " p1 ", name: "Promo" }, text: "\u00e9 long ".repeat(9_000) }),
    cast("46", { name: "Long ".repeat(9_000) }),
  ];
  provider.says({ [CARDS]: answer(several), [SET]: answer(castSet()), [CAST + "P1"]: answer(castSet({ id: null })) });
  await both("na-cards", await lorcast());
  await both("na-cards-again", await lorcast());
  await both("na-set", await lorcast(castAsSet));
  await both("na-set-again", await lorcast(castAsSet));
  await both("na-set-small", await lorcast({ ...castAsSet, setId: "p1" }));
  await both("na-by-code-alone", await lorcast({ ...castAsSet, setId: null, setName: "1" }));
  await both("na-by-name", await lorcast({ ...castAsSet, setId: null }));
  await both("na-odd-code", await lorcast({ setId: "a/b c'd" }));
  provider.says({ [CARDS]: answer([cast("1", { rarity: "Rare" })]), [SET]: answer(castSet({ released_at: null })) });
  await both("na-cards-changed", await lorcast());
  await both("na-set-changed", await lorcast(castAsSet));
  await gone();
  await placed("scope_tsp", { provider_key: "lorcast", unit_key: CAST_CARDS, set_id: "1", set_name: FIRST });
  provider.says({ [CARDS]: answer(several.slice(25)) });
  for (const turn of ["run", "run-again"]) {
    await both("nb-" + turn, await lorcast({}, { run: "run_lorcast" }));
    await project();
  }
  await gone();
  const wrong: Readonly<Record<string, World>> = {
    "not-found": {},
    busy: { [CARDS]: { status: 429, body: "{}" } },
    "hung-up": { [CARDS]: { hangsUp: true } },
    "cut-short": { [CARDS]: { body: "[{", cutShort: true } },
    empty: { [CARDS]: answer([]) },
    idless: { [CARDS]: answer([cast("1"), cast("2", { id: " " }), cast("3")]) },
    nameless: { [CARDS]: answer([cast("1"), cast("2", { name: null })]) },
    numberless: { [CARDS]: answer([cast("1", { collector_number: null })]) },
    setless: { [CARDS]: answer([cast("1", { set: null })]) },
    "set-nameless": { [CARDS]: answer([cast("1", { set: { code: "1" } })]) },
    "null-card": { [CARDS]: answer([cast("1"), null]) },
    "a-number": { [CARDS]: answer([5]) },
  };
  for (const [what, world] of Object.entries(wrong)) {
    provider.says(world);
    await both("nc-" + what, await lorcast());
    await gone();
  }
  provider.says({ [SET]: answer({ name: FIRST }) });
  await both("nc-codeless", await lorcast(castAsSet));
  provider.says({ [SET]: answer({ code: "1" }) });
  await both("nc-untitled", await lorcast(castAsSet));
  const one = { provider: "lorcast", ingestionUnitKey: CAST_CARDS, productId: "crd_1" };
  await both("nc-one-card", await lorcast({}, { payload: { scope: one } }));
  await gone();
  console.info("na, nb, nc: sets of Lorcast");

  // Each finish, each picture, promo cards in a set and a grouping of them, and sets that have none.
  const [SET_FILE, ALL] = [FILES + "sets/setdata.1.json", FILES + "allCards.json"];
  const cards = [
    ...Array.from({ length: 14 }, (_, i) => filed(i + 1)),
    filed(40, { foilTypes: ["None"], images: { full: "https://api/40.jpg", fullFoil: "https://api/40f.jpg" } }),
    filed(41, {
      foilTypes: ["Silver", "Magma"],
      images: { full: "https://api/41.jpg", fullFoil: "https://api/41f.jpg" },
    }),
    filed(42, { images: { full: "https://api/42.jpg", fullFoil: " https://api/42f.jpg " } }),
    filed(43, { foilTypes: null, images: null, externalLinks: null }),
    filed(44, { foilTypes: [], fullName: null, rarity: null, color: null, type: null }),
    filed(45, { foilTypes: [5], fullName: null, simpleName: null, typeText: "Action \u2022 Song", number: " 45a " }),
    filed(46, { promoGrouping: " p1 " }),
    filed(47, { promoGrouping: " ", text: "\u00e9 long ".repeat(9_000) }),
    filed(48, { promoGrouping: "P1", foilTypes: ["Silver"] }),
  ];
  const sets = { "1": { name: FIRST }, Q1: { name: "Quest", code: " q1 " }, "2": { code: 2 } };
  const all = { metadata, sets, cards };
  const world = {
    [SET_FILE]: answer(file(cards)),
    [ALL]: answer(all),
    [FILES + "sets/setdata.Q1.json"]: answer(file([], { code: null, name: "Quest" })),
  };
  provider.says(world);
  await both("oa-cards", await lorcana());
  await both("oa-cards-again", await lorcana());
  await both("oa-set", await lorcana(fileAsSet));
  await both("oa-set-again", await lorcana(fileAsSet));
  await both("oa-quest", await lorcana({ ...fileAsSet, setId: " q1 " }));
  await both("oa-quest-cards", await lorcana({ setId: "Q1" }));
  await both("oa-promos", await lorcana({ setId: "p1", setName: "P1" }));
  await both("oa-promo-set", await lorcana({ ...fileAsSet, setId: "P1", setName: null }));
  await both("oa-by-name", await lorcana({ setId: null }));
  const later = { metadata: { ...metadata, generatedOn: null }, releaseDate: "2023", cards: cards.slice(0, 2) };
  provider.says({ [SET_FILE]: answer(file([], later)) });
  await both("oa-cards-changed", await lorcana());
  await both("oa-set-changed", await lorcana(fileAsSet));
  provider.says({ [SET_FILE]: answer(file(null, { metadata: null, releaseDate: null })) });
  await both("oa-set-bare", await lorcana(fileAsSet));
  await both("oa-no-cards", await lorcana());
  await gone();
  await placed("scope_tsp", { provider_key: "lorcanajson", unit_key: FILE_CARDS, set_id: "1", set_name: FIRST });
  provider.says({ [SET_FILE]: answer(file(cards.slice(12))) });
  for (const turn of ["run", "run-again"]) {
    await both("ob-" + turn, await lorcana({}, { run: "run_lorcana" }));
    await project();
  }
  await gone();
  const odd: Readonly<Record<string, World>> = {
    "not-found": {},
    busy: { [SET_FILE]: { status: 503, body: "{}" } },
    "hung-up": { [SET_FILE]: { hangsUp: true } },
    "cut-short": { [SET_FILE]: { body: '{"cards":[', cutShort: true } },
    nameless: { [SET_FILE]: answer(file([filed(1)], { name: " " })) },
    "card-idless": { [SET_FILE]: answer(file([filed(1), filed(2, { id: null }), filed(3)])) },
    "card-nameless": { [SET_FILE]: answer(file([filed(1), filed(2, { fullName: " " })])) },
    "card-numberless": { [SET_FILE]: answer(file([filed(2, { number: null })])) },
    "a-number": { [SET_FILE]: answer(file([5])) },
  };
  for (const [what, world] of Object.entries(odd)) {
    provider.says(world);
    await both("oc-" + what, await lorcana());
    await gone();
  }
  const collides = { a: { code: " p1 " } };
  for (const [what, given] of Object.entries({
    collides: { ...all, sets: collides },
    setless: { ...all, sets: null },
    none: { ...all, cards: null },
  })) {
    provider.says({ [ALL]: answer(given) });
    await both("oc-promo-" + what, await lorcana({ setId: "P1" }));
    await gone();
  }
  console.info("oa, ob, oc: files of LorcanaJSON");

  // JavaScript has words of its own for what it cannot read.
  const promos = () => lorcana({ setId: "P1" });
  const unreadable: Readonly<Record<string, readonly [World, () => Promise<string>]>> = {
    "cast-page": [{ [CARDS]: { body: "<html>" } }, lorcast],
    "cast-null": [{ [CARDS]: { body: "null" } }, lorcast],
    "cast-object": [{ [CARDS]: { body: "{}" } }, lorcast],
    "cast-set-null": [{ [SET]: { body: "null" } }, () => lorcast(castAsSet)],
    page: [{ [SET_FILE]: { body: "<html>" } }, lorcana],
    null: [{ [SET_FILE]: { body: "null" } }, lorcana],
    "null-card": [{ [SET_FILE]: answer(file([filed(1), null])) }, lorcana],
    "cards-object": [{ [SET_FILE]: answer(file({ a: 1 })) }, lorcana],
    "foils-number": [{ [SET_FILE]: answer(file([filed(1), filed(2, { foilTypes: 5 })])) }, lorcana],
    "null-set": [{ [ALL]: answer({ ...all, sets: { a: null } }) }, promos],
  };
  for (const [what, [world, asking]] of Object.entries(unreadable)) {
    provider.says(world);
    const job = await asking();
    await copy();
    note(
      "od-" + what,
      await worked(),
      await ts(),
      await facts(native),
      await state(native, job),
      await state(inc, job),
    );
    note("od-" + what + "-says", await bench.outcomes(native, job));
    await parity(false);
    await gone();
  }
  console.info("od: answers that cannot be read");
}
