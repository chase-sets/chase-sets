import { expect } from "vitest";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import { all, until, type Pass } from "./bulk-review-jobs-native-runner-parity.test-support";
import {
  JOBS,
  wait,
  type ProbeInput,
  type Reply,
  type Settings,
  type World,
} from "./integration-jobs-native-runner-parity.test-support";

const UNIT = "tcgdex:pokemon:single-card:source-observation-import";
const API = "https://api.tcgdex.net/v2/";
const json = (value: unknown): Reply => ({ body: JSON.stringify(value) });

/** A card as TCGdex writes it, with what `given` says of it instead. */
const card = (id: string, given: JsonObject = {}): JsonObject => ({
  category: "Pokemon",
  id,
  illustrator: "Someone",
  image: "https://assets.tcgdex.net/en/any/" + id,
  localId: id.slice(id.indexOf("-") + 1),
  name: "Card " + id,
  rarity: "Rare",
  updated: "2026-01-02T03:04:05Z",
  variants: { firstEdition: false, holo: false, normal: true, reverse: false, wPromo: false },
  ...given,
});
const cards = (set: string, count: number) => Array.from({ length: count }, (_, i) => card(`${set}-${i + 1}`));

/** A set and its cards, each at its address. */
function sets(id: string, of: readonly JsonObject[], about: JsonObject = {}, language = "en"): World {
  const world: Record<string, Reply> = {
    [`${API}${language}/sets/${id.toLowerCase()}`]: json({
      ...{ id, name: "Set " + id, releaseDate: "2020-08-14", serie: { id: "swsh", name: "Sword & Shield" } },
      ...{ cardCount: { official: 189, reverse: 150, total: of.length }, abbreviation: { official: "DAA" } },
      cards: of.map(({ id: own, name, localId }) => ({ id: own!, name: name!, localId: localId! })),
      ...about,
    }),
  };
  for (const one of of) world[`${API}${language}/cards/${encodeURIComponent(String(one.id))}`] = json(one);
  return world;
}
const slowly = (world: World, ms: number, of: (address: string) => boolean = () => true): World =>
  Object.fromEntries(
    Object.entries(world).map(([at, reply]) => [at, of(at) ? { ...reply, held: () => wait(ms) } : reply]),
  );

const version = (type: string, tcgplayer: number | null, more: JsonObject = {}, cardmarket?: number): JsonObject => ({
  ...{ type, size: "standard", ...more },
  thirdParty: { ...(tcgplayer && { tcgplayer }), ...(cardmarket && { cardmarket }) },
});
const sold = (productId: number, ...sections: readonly string[]): JsonObject => ({
  tcgplayer: { unit: "USD", ...Object.fromEntries(sections.map((name) => [name, { productId }])) },
});
const first = { stamp: ["1st-edition"] };
const marks = (...names: readonly string[]): JsonObject => Object.fromEntries(names.map((name) => [name, true]));
const filled = [{ type: "normal", size: "standard", variantId: "generated" }];
/** What is no version of a card. */
const odd: readonly JsonValue[] = [42, true, "", "ab", ["a", 1], {}, { type: 5 }, { type: null, stamp: 1 }];
const logo = [
  { type: "normal", size: "standard" },
  { type: "normal", size: "standard", stamp: ["set-logo"] },
];
const oddly = { rarity: "None", variants: marks("normal", "reverse"), variants_detailed: [...odd, ...logo] };

/** What the cards of a set say of the variants they were printed in. */
const printed: Readonly<Record<string, readonly JsonObject[]>> = {
  base1: [
    {
      variants: { ...marks("firstEdition", "holo"), normal: false },
      variants_detailed: [
        version("holo", 42382, { subtype: "unlimited" }, 273699),
        version("holo", 106999, { subtype: "shadowless", ...first }, 660224),
        version("holo", 106999, { subtype: "shadowless" }, 660224),
        version("holo", null, { subtype: "1999-2000-copyright" }),
      ],
      pricing: { tcgplayer: { holofoil: { productId: 42382 } }, cardmarket: { idProduct: 273699 } },
    },
    {
      localId: "58",
      variants: marks("normal", "firstEdition"),
      variants_detailed: [
        version("normal", 42402, { subtype: "unlimited" }),
        version("normal", 107055, { subtype: "shadowless", ...first }),
        version("normal", 107055, { subtype: "shadowless" }),
        version("normal", 147229, { subtype: "shadowless-red-cheek" }),
        version("normal", 147229, { subtype: "shadowless-red-cheek", ...first }),
        version("normal", null, { subtype: "1999-2000-copyright" }),
        version("normal", 362859, { size: "jumbo" }),
        version("normal", 275586, { subtype: "unlimited", stamp: ["poketour-99"] }),
      ],
    },
    { variants: marks("reverse") },
    { variants: marks("holo", "reverse"), variants_detailed: [{ type: "reverse" }] },
    {
      variants: marks("firstEdition", "holo"),
      pricing: {
        tcgplayer: { "1st-edition-holofoil": { productId: 45120 }, "unlimited-holofoil": { productId: 45120 } },
      },
    },
  ],
  base2: [
    {
      variants: marks("holo", "firstEdition"),
      variants_detailed: [
        version("holo", 45129, {}, 273800),
        version("holo", 45129, { subtype: "missing-expansion-symbol" }, 273800),
        version("holo", 45129, first, 273800),
      ],
    },
  ],
  base3: [
    {
      localId: "15",
      variants: marks("holo"),
      variants_detailed: [version("holo", 44424), version("holo", null, { subtype: "evolution-box-error" })],
    },
  ],
  base5: [
    {
      localId: "5",
      variants: marks("holo", "firstEdition"),
      variants_detailed: [
        version("holo", 84584, {}, 274058),
        version("holo", 84584, { subtype: "no-holo-error" }, 274058),
        version("holo", 84584, first, 274058),
        version("holo", 84584, { ...first, subtype: "no-holo-error" }),
      ],
    },
  ],
  xy4: [
    ...[
      ["normal", "reverse-holofoil"],
      ["holofoil", "reverse-holofoil"],
      ["holofoil"],
      ["reverse-holofoil"],
      ["normal", "holofoil"],
      ["unlimited-holofoil"],
    ].map((sections, i) => ({ variants_detailed: filled, pricing: sold(700 + i, ...sections) })),
    { variants_detailed: filled },
    { variants_detailed: filled, pricing: { tcgplayer: { unit: "USD", holofoil: { lowPrice: 1 } } } },
    {
      variants: marks("normal", "reverse"),
      variants_detailed: [
        version("normal", 610356),
        version("reverse", 610356),
        version("reverse", 610536, { foil: "pokeball" }),
        version("reverse", 610637, { foil: "masterball" }),
      ],
    },
    {
      variants: marks("holo", "normal", "reverse"),
      variants_detailed: [
        version("holo", 276954),
        version("reverse", 276954),
        version("normal", 637603, { stamp: ["jesse-parker"] }, 815464),
      ],
      pricing: sold(276954, "holofoil", "reverse-holofoil"),
    },
    { variants: marks("holo"), variants_detailed: [version("holo", 1, { foil: "cosmos" }), version("holo", 2)] },
    { variants: marks("holo"), variants_detailed: [version("holo", 3, { size: "jumbo" })] },
    {
      variants: marks("normal"),
      variants_detailed: [version("normal", 7), version("normal", 7, { subtype: "shadowless" })],
    },
    { variants: marks("wPromo", "someFoil", "cosmos2Holo", "Zebra", "zebra"), image: null },
    { variants: {}, illustrator: null, rarity: null, updated: null },
    { variants: null, name: "\u00c9toile \u2606", localId: 7, boosters: [{ id: "b" }], hp: 1.5 },
    { variants: marks("holo", " normal ", ""), updated: "2026-02-30T00:00:00Z", description: "long ".repeat(12_000) },
  ],
  smp: [{ pricing: sold(158169, "holofoil"), variants_detailed: [version("normal", 158169)], rarity: "Rare" }, {}],
  // Its cards name no picture, and TCGdex keeps theirs under the main set.
  "swsh12.5gg": [
    { image: null, localId: "GG01", variants: marks("holo", "reverse") },
    { image: "", localId: 2 },
    { localId: "GG03" },
    { localId: "GG35", rarity: "Ultra Rare" },
    { localId: "GG67", rarity: "Secret Rare" },
  ],
  ex7: [
    {
      variants: marks("holo", "reverse"),
      variants_detailed: [version("holo", 83682), version("reverse", 83682, { stamp: ["set-logo"] })],
    },
    { variants: marks("normal", "reverse"), variants_detailed: [version("normal", 83700), version("reverse", 83700)] },
  ],
  swsh1: [
    { variants: marks("holo", "reverse"), variants_detailed: [version("reverse", 208512, { foil: "quickball" })] },
  ],
  lc: [
    {
      variants: marks("normal", "reverse"),
      variants_detailed: [version("normal", null), version("reverse", null)],
      pricing: sold(86002, "holofoil", "reverse-holofoil"),
    },
    { variants: marks("normal", "reverse"), variants_detailed: [version("normal", 86001), version("reverse", 86001)] },
  ],
  "me02.5": [
    {
      variants: marks("normal", "reverse"),
      variants_detailed: [
        version("normal", 675813),
        version("reverse", 676852, { foil: "pokeball" }),
        version("reverse", 676992, { foil: "energy" }),
      ],
    },
    {
      variants: marks("normal", "reverse"),
      variants_detailed: [
        version("normal", 675856),
        version("reverse", 676888, { foil: "duskball" }),
        version("reverse", 677028, { foil: "team-rocket" }),
        version("reverse", 677029, { foil: "tinsel" }),
      ],
    },
    {
      variants: marks("holo", "normal", "reverse"),
      variants_detailed: [
        version("normal", 679001),
        version("reverse", 679001),
        version("holo", 679249, { foil: "cosmos" }),
        version("normal", 679300, { stamp: ["pokemon-center"] }),
        version("holo", null, { stamp: ["staff", "pre-release"] }),
        version("normal", 679301, { stamp: ["snowflake"] }),
        version("holo", 679302, { stamp: ["snowflake"] }),
      ],
    },
  ],
  // The last, which is imported again below.
  ex13: [{ variants_detailed: logo, pricing: sold(84687, "normal", "reverse-holofoil") }, { variants_detailed: logo }],
};

const ball = (foil: string, more: JsonObject = {}) => version("reverse", null, { foil, ...more });
/** A card marked in normal and reverse foil, whose reverse foils are these. */
const reversed = (reverses: readonly JsonObject[], more: JsonObject = {}): JsonObject => ({
  variants: marks("normal", "reverse"),
  variants_detailed: [version("normal", null), ...reverses],
  ...more,
});
const unrated = (localId: string | number, official?: number | null): JsonObject => ({
  ...{ rarity: "None", localId },
  set: { id: "any", ...(official !== undefined && { cardCount: { official } }) },
});

/** Cards with ball patterns, and cards that TCGdex says have no rarity. */
const corrected: Readonly<Record<string, readonly JsonObject[]>> = {
  SV2a: [
    reversed([ball("pokeball"), ball("masterball")]),
    reversed([ball("pokeball"), ball("masterball"), version("reverse", null)]),
    reversed([ball("pokeball"), ball("energy")]),
    reversed([version("reverse", null), ball("energy"), ball("quickball")]),
    reversed([ball("pokeball")], { pricing: sold(610, "normal", "reverse-holofoil") }),
    reversed([ball("pokeball")], { pricing: sold(611, "normal") }),
    { variants: marks("reverse"), variants_detailed: [ball("masterball")] },
    reversed([ball("pokeball", { stamp: ["a-prize"] })]),
    reversed([ball("pokeball"), ball("masterball", { stamp: ["a-prize"] })]),
    reversed([ball("pokeball"), version("reverse", null, { size: "jumbo" })]),
  ],
  SV7: [
    ...[unrated("048", 172), unrated("207", 187), unrated("146a", 162), unrated("9"), unrated("10", null)],
    ...[unrated("094", 102), unrated(96, 102), unrated(95, 102), unrated("000", 102)],
    { rarity: "None" },
  ],
  svp: [unrated("048", 172), unrated("207", 187)],
};
/** Cards of Asian sets that TCGdex marks as ordinary, and single cards it has wrong, each in its language. */
const sinnoh = ["Torchic", "Empoleon", "Infernape", "Torterra LV.X"].map((name, i) => ({
  localId: String(119 + i),
  name,
}));
const secret = [
  ...[unrated("188", 187), unrated("100", 187), unrated("142", 187), unrated("190"), unrated("189")],
  { ...unrated("1", 187), name: "\u30ec\u30b7\u30e9\u30e0ex" },
  { ...unrated("188", 187), id: "priced", pricing: sold(620, "normal") },
  {
    ...unrated("187", 187),
    id: "both",
    variants: marks("normal", "reverse"),
    variants_detailed: reversed([ball("")]).variants_detailed!,
  },
  { ...unrated("152", 187), id: "filled", variants_detailed: filled },
  { ...unrated("149", 187), id: "foil", variants: marks("holo") },
];
const holos = [
  ...[unrated("048", 172), unrated("047", 172)],
  {
    ...unrated("52", 172),
    id: "both",
    variants: marks("normal", "reverse"),
    variants_detailed: reversed([ball("")]).variants_detailed!,
  },
  { ...unrated("49", 172), id: "priced", pricing: sold(630, "normal") },
];
const mirrored = [
  ...[unrated("135", 173), unrated("006", 173), unrated("011", 173)],
  { ...unrated("012", 173), rarity: "Rare Holo", variants: marks("holo") },
  { ...unrated("021", 173), rarity: "Rare Holo", variants: marks("holo") },
  { ...unrated("135", 173), id: "none", variants: marks() },
  { ...unrated("014", 173), id: "priced", pricing: sold(640, "normal") },
];
/** A print with this stamp, beside the ordinary one. */
const stamped = (stamp: string, more: JsonObject = {}) => version("normal", null, { stamp: [stamp], ...more });
const editions = [
  { variants_detailed: [stamped("1st edition"), version("normal", null, { subtype: "unlimited" })] },
  { variants_detailed: [version("normal", null), stamped("1st Edition")] },
  {
    variants: marks("normal", "firstEdition"),
    variants_detailed: [
      version("normal", 650, { stamp: ["1st-edition"] }, 950),
      version("normal", 650, { subtype: "unlimited" }, 950),
    ],
  },
  { variants_detailed: [version("normal", 651, { stamp: ["1st edition"] }, 951), version("normal", 651, {}, 951)] },
  // Both prints are listed twice.
  {
    variants_detailed: [
      ...[version("normal", null), version("normal", null)],
      ...[stamped("1st edition"), stamped("1st edition")],
    ],
  },
  { variants_detailed: [version("normal", null)] },
  { variants_detailed: [version("normal", null), stamped("1st-edition-error")] },
  { variants_detailed: [version("normal", null), stamped("1st edition", { size: "jumbo" })] },
  { variants_detailed: [stamped("1st-edition")] },
].map((given) => ({ variants: marks("normal"), rarity: "Common", ...given }));
const marked: readonly (readonly [set: string, language: string, cards: readonly JsonObject[]])[] = [
  ["dp1", "en", sinnoh],
  ["dp1", "fr", sinnoh],
  ["xy10", "en", [{ localId: "111a" }, { localId: "111b" }, { localId: "111a", id: "right", rarity: "Ultra Rare" }]],
  ["SV8a", "ja", secret],
  ["SV8a", "zh-tw", secret],
  ["MF", "ja", secret],
  ["SV-P", "ja", secret.slice(0, 2)],
  ["S12a", "ja", holos],
  ["SM12a", "ja", mirrored],
  ["E1", "ja", editions],
];
/** Cards that TCGdex names no picture of, but for the last one. pokemon-tcg-data has those of two by this number and name. */
const unpictured = [
  { localId: "001", name: "Grass Energy", image: null, variants: marks("normal", "reverse") },
  { localId: "001", name: "Fire Energy", image: null },
  { localId: "1", name: "Grass Energy", image: null },
  { localId: "009", name: "Grass Energy" },
].map((one, i) => card(`sve-${i + 1}`, one));

const numbered = (set: string) => (printed[set] ?? corrected[set]!).map((given, i) => card(`${set}-${i + 1}`, given));

/** A set in another language, and what English has at the same ids. */
function translated(language: string): Record<string, Reply> {
  const own = numbered("ex13").concat(cards("ex13", 9).slice(2));
  own[0] = { ...own[0]!, dexId: [25, 0], variants_detailed: [version("normal", 1), version("reverse", 2)] };
  own[1] = { ...own[1]!, dexId: [150], category: " pokemon " };
  own[2] = { ...own[2]!, dexId: [25], name: own[0]!.name! };
  own[3] = { ...own[3]!, dexId: [25], category: "Trainer" };
  own[4] = { ...own[4]!, dexId: [0, "7"] };
  const card = (id: number) => `${API}en/cards/ex13-${id}`;
  const called = (id: number, name: JsonObject[string]) => json({ id: `ex13-${id}`, name });
  return {
    ...sets("ex13", own, { name: "\u30c9\u30e9\u30b4\u30f3", serie: { id: "EX", name: "\u62e1\u5f35" } }, language),
    [`${API}en/sets/ex13`]: json({ id: " ex13 ", name: " Dragon  Frontiers " }),
    [`${API}en/series/EX`]: json({ id: "EX", name: "EX" }),
    [card(1)]: called(1, "Mew"),
    [card(2)]: called(2, "Mew"),
    [card(3)]: called(3, "Mewtwo"),
    [card(4)]: called(4, "Trainer"),
    [card(5)]: called(5, "Someone"),
    [card(6)]: called(5, "Another"),
    [card(7)]: called(7, 7),
    [card(8)]: { status: 500 },
    [card(9)]: { body: "<html>" },
  };
}

const references = (db: PgQueryable) =>
  all(
    db,
    `SELECT stream_id,stream_version,tenant_id,stream_context_name,stream_category,event_type,payload::text AS payload,metadata::text AS metadata,
        performed_by_user_id,for_account_id,trace_id,event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$' AS minted,occurred_at=recorded_at AS one_time,
        row_number() OVER (ORDER BY global_position) AS turn
        FROM event_store_events WHERE stream_id LIKE 'catalog.reference-%' ORDER BY stream_id,stream_version`,
  );

export type ItemEvent = Readonly<{ eventType: string; payload: JsonObject; metadata?: JsonObject }>;

export type Bench = Readonly<{
  native: PgTransactionalPool;
  inc: PgTransactionalPool;
  control: PgTransactionalPool;
  provider: { says: (world: World) => void; heard: () => string[] };
  imported: (scope: JsonObject, more?: { run?: string; payload?: JsonObject; row?: string }) => Promise<string>;
  both: (tag: string, job: string, settings?: Settings) => Promise<void>;
  note: (tag: string, ...said: string[]) => void;
  copy: () => Promise<unknown>;
  gone: () => Promise<unknown>;
  project: () => Promise<unknown>;
  parity: (whole?: boolean, isOneTurn?: boolean) => Promise<void>;
  start: (input?: ProbeInput) => Pass;
  worked: () => Promise<string>;
  ts: () => Promise<string>;
  lapse: (dbs: readonly PgQueryable[]) => Promise<void>;
  placed: (scopeRecordId: string, given: JsonObject) => Promise<void>;
  state: (db: PgQueryable, job: string) => Promise<string>;
  outcomes: (db: PgQueryable, job: string) => Promise<string>;
  facts: (db: PgQueryable) => Promise<string>;
  review: (how: "promote" | "ignore" | "defer", ...of: string[]) => Promise<void>;
  item: (id: string, ...events: ItemEvent[]) => Promise<void>;
  linked: (externalKey: string) => ItemEvent;
  appliedTo: (of: string, catalogItemId: string, finishField?: string) => Promise<void>;
  holder: (observation: string) => Promise<string>;
  choices: (db: PgQueryable, from: string) => Promise<string>;
}>;

/** Sets of TCGdex, whose cards are asked for one after another. */
export async function setsOfTcgdex(bench: Bench) {
  const native: PgTransactionalPool = bench.native;
  const control: PgTransactionalPool = bench.control;
  const { inc, provider, note, copy, gone, project, parity, worked, ts, lapse } = bench;
  const { state, outcomes, facts, start, placed } = bench;
  const imported = (setId: string, given: JsonObject = {}, more: { run?: string; row?: string } = {}) =>
    bench.imported({ provider: "tcgdex", ingestionUnitKey: UNIT, language: "en", setId, ...given }, more);
  const told = async (tag: string) => {
    const [own, theirs] = [await references(native), await references(inc)];
    for (const row of own) expect(Object.values(row)).not.toContain(false);
    expect(own).toEqual(theirs);
    note(tag + "-references", String(own.length));
  };
  const both = async (tag: string, job: string) => {
    await bench.both(tag, job);
    await told(tag);
  };

  /** What English calls what was recorded. */
  const called = async (db: PgQueryable) => {
    const names = await all(
      db,
      `SELECT alias_type||' '||alias_text||' '||observation_id AS name FROM catalog_source_observation_alias_candidates
        WHERE alias_language_code='en' AND source_language_code<>'en' ORDER BY alias_type,alias_text`,
    );
    return names.map(({ name }) => String(name));
  };

  for (const set of Object.keys(printed)) {
    provider.says(sets(set, numbered(set)));
    await both("u-" + set, await imported(set));
  }
  // The same once more, before and after the read models show the set, then with other facts of it.
  await both("u-again", await imported("ex13"));
  await project();
  await both("u-shown", await imported(" EX13 ", { setName: "Dragon Frontiers", seriesId: "ex" }));
  const other = numbered("ex13").map((one) => ({ ...one, name: "Another", pricing: sold(9, "normal") }));
  provider.says(sets("ex13", other, { abbreviation: null, tcgOnline: "DF", cardCount: { total: 2 }, serie: null }));
  await both("u-changed", await imported("ex13", { seriesId: "ex" }));
  await gone();
  for (const set of Object.keys(corrected)) {
    provider.says(sets(set, numbered(set)));
    await both("u-" + set, await imported(set));
    const rarities = await all(
      native,
      `SELECT payload#>>'{normalized,cardNumber}' AS number,coalesce(payload#>>'{normalized,rarity}','missing') AS rarity
         FROM event_store_events WHERE event_type='catalog.source-observation.recorded'
          AND payload#>>'{normalized,setId}'='${set}' ORDER BY stream_id COLLATE "C"`,
    );
    note("u-" + set + "-rarities", rarities.map((row) => `${row.number} ${row.rarity}`).join(", "));
  }
  await gone();

  console.info("u: sets of TCGdex");
  // What TCGdex refuses, and what it says that is no set or no card. Nothing of the set is recorded.
  const three = sets("sv1", cards("sv1", 3));
  const unnumbered = [null, "", " ", null, null, null].map((localId, i) => card(`sv1-${i + 3}`, { localId }));
  const partly = [...cards("sv1", 2), ...unnumbered];
  const at = (id: string) => `${API}en/${id}`;
  const wrong: Readonly<Record<string, World>> = {
    "no-set": {},
    "no-card": { ...three, [at("cards/sv1-3")]: { status: 404, body: "{}" } },
    "busy-card": { ...three, [at("cards/sv1-2")]: { status: 500 } },
    "hung-up": { ...three, [at("cards/sv1-3")]: { hangsUp: true } },
    empty: sets("sv1", []),
    "no-list": { [at("sets/sv1")]: json({ id: "sv1", name: "Set sv1", cardCount: null }) },
    fewer: sets("sv1", cards("sv1", 2), { cardCount: { official: 3, reverse: 1 } }),
    more: sets("sv1", cards("sv1", 2), { cardCount: { official: 3, total: 1 } }),
    unnamed: sets("sv1", cards("sv1", 2), { name: null }),
    nameless: sets("sv1", [card("sv1-1"), card("sv1-2", { name: null }), card("sv1-3")]),
    unnumbered: sets("sv1", [card("sv1-1", { localId: "" })]),
    "some-unnumbered": sets("sv1", [...cards("sv1", 2), unnumbered[0]!, card("sv1-9", { localId: 0 })]),
    "fewer-unnumbered": sets("sv1", partly, { cardCount: { total: 201 } }),
    // What is no version on the list of versions names none, and a card goes on without it.
    "odd-versions": sets("sv1", [
      card("sv1-1", { variants: marks("normal", "holo"), variants_detailed: [42, version("normal", 7), ...odd] }),
      card("sv1-2", { variants: marks("holo"), variants_detailed: odd }),
      card("sv1-3", { variants: marks("holo"), variants_detailed: [42, version("holo", 8, { stamp: ["staff"] })] }),
      card("sv1-4", { variants: marks("normal"), variants_detailed: [...filled, 42] }),
      card("sv1-5", { variants: 42, variants_detailed: null, pricing: 42 }),
      card("sv1-6", { image: false }),
      card("sv1-7", { image: 0, set: 42 }),
    ]),
    "odd-date": sets("sv1", cards("sv1", 1), { releaseDate: 0 }),
  };
  for (const [what, world] of Object.entries(wrong)) {
    provider.says(world);
    await both("v-" + what, await imported("sv1"));
    await gone();
  }
  // Cards whose corrections change some versions on the list.
  for (const set of ["base2", "ex13"]) {
    provider.says(sets(set, [card(set + "-1", oddly)]));
    await both("v-odd-" + set, await imported(set));
    await gone();
  }
  // Told in words of its own.
  const own: Readonly<Record<string, readonly [World, JsonObject?]>> = {
    page: [{ ...three, [at("sets/sv1")]: { body: "<html>" } }],
    nothing: [{ ...three, [at("sets/sv1")]: json({ id: "sv1" }) }],
    "card-page": [{ ...three, [at("cards/sv1-2")]: { body: "<html>" } }],
    "null-version": [sets("sv1", [card("sv1-1", { variants_detailed: [version("normal", null), null] })])],
    "versions-number": [sets("sv1", [card("sv1-1", { variants_detailed: 42 })])],
    "image-number": [sets("sv1", [card("sv1-1", { image: 42 })])],
    "cut-short": [{ ...three, [at("cards/sv1-2")]: { body: "{", cutShort: true } }],
    "led-away": [{ ...three, [at("cards/sv1-2")]: { status: 302, to: "https://cards.fixture.invalid/2" } }],
    "late-english": [
      slowly({ ...sets("sv1", cards("sv1", 2), {}, "ja"), ...three }, 42_000, (at) =>
        /en\/(sets\/sv1|cards\/sv1-1)$/.test(at),
      ),
      { language: "ja" },
    ],
    // What English calls a card is kept with the card.
    "refused-later": [
      { ...sets("sv1", [card("sv1-1"), card("sv1-2", { description: "\u0000" })], {}, "ja"), ...three },
      { language: "ja" },
    ],
    late: [slowly(three, 42_000, (address) => address.endsWith("sets/sv1"))],
    "late-card": [slowly(three, 42_000, (address) => address.endsWith("sv1-1"))],
  };
  for (const [what, [world, scope]] of Object.entries(own)) {
    provider.says(world);
    const job = await imported("sv1", scope);
    await copy();
    note("v-" + what, await worked(), await state(native, job), await outcomes(native, job), await facts(native));
    if (scope) note(`v-${what}-names`, (await called(native)).join("; "));
    await gone();
  }

  console.info("v: what TCGdex refuses");
  // What passes is asked for again after a pause, three times at most.
  const refuses = (status: number, retryAfter?: string): Reply => ({
    status,
    body: "{}",
    ...(retryAfter && { retryAfter }),
  });
  const later = (address: string, ...before: readonly Reply[]) => ({ [address]: { ...three[address]!, before } });
  const passing: Readonly<Record<string, World>> = {
    again: {
      ...later(at("sets/sv1"), refuses(429, "2")),
      ...later(at("cards/sv1-1"), refuses(502), refuses(504, "0")),
      ...later(at("cards/sv1-2"), { hangsUp: true }),
      ...later(at("cards/sv1-3"), { body: "{", cutShort: true }),
    },
    still: { ...three, [at("cards/sv1-2")]: refuses(503) },
    "too-long": { ...three, [at("cards/sv1-2")]: refuses(503, "31") },
  };
  for (const [what, world] of Object.entries(passing)) {
    provider.says(world);
    await both("v4-" + what, await imported("sv1"));
    await gone();
  }
  // A pause that does not fit a turn goes on in the worker's next ones, and counts there too.
  provider.says({ ...three, ...later(at("cards/sv1-2"), refuses(503, "25"), refuses(503, "25")) });
  const long = await imported("sv1");
  await copy();
  provider.heard();
  const began = Date.now();
  const did = await start({ passes: 3 }).receipt();
  note("v4-turns", did, `asked ${provider.heard().length}`, await state(native, long), await facts(native), await ts());
  expect(Date.now() - began).toBeGreaterThan(50_000);
  await parity(true, false);
  await gone();
  // A worker that stops, and a job that somebody stops, end the wait.
  for (const what of ["worker", "job"]) {
    provider.says({ [at("sets/sv1")]: refuses(503, "30") });
    const job = await imported("sv1");
    await copy();
    provider.heard();
    const pass = start();
    await wait(4_000);
    const stopped = Date.now();
    if (what === "worker") pass.stop();
    else {
      const cancelled =
        "status='failed',error_message='Stopped.',completed_at=now(),claim_owner_id=NULL,claimed_until=NULL";
      await native.query(`UPDATE ${JOBS} SET ${cancelled} WHERE job_id=$1`, [job]);
    }
    note("v4-stopped-" + what, await pass.receipt(), `asked ${provider.heard().length}`, await state(native, job));
    expect(Date.now() - stopped).toBeLessThan(15_000);
    await gone();
  }

  console.info("v4: what passes");
  // Sets in other languages. English is asked once for each card, where the incumbent asks for each of its variants.
  const abroad = async (tag: string, given: JsonObject, set = "ex13") => {
    const job = await imported(set, given);
    await copy();
    provider.heard();
    const did = await worked();
    const asked = provider.heard();
    note(tag, did, await ts(), await facts(native), `asked ${asked.length}`, await state(native, job));
    expect([...new Set(provider.heard())].sort()).toEqual([...new Set(asked)].sort());
    await parity();
    await told(tag);
    note(tag + "-names", (await called(native)).join("; "));
  };
  for (const language of ["ja", "id", "zh-tw"]) {
    provider.says(translated(language));
    await abroad("v2-" + language, { language });
  }
  provider.says({
    ...translated("fr"),
    [`${API}en/sets/ex13`]: { hangsUp: true },
    [`${API}en/series/EX`]: { status: 404 },
  });
  await abroad("v2-only-cards", { language: "fr" });
  // One lost answer leaves the names of the set and the series to the next card.
  const it = translated("it");
  for (const of of ["sets/ex13", "series/EX"]) it[at(of)] = { ...it[at(of)]!, before: [{ hangsUp: true }] };
  provider.says(it);
  await abroad("v2-lost-once", { language: "it" });
  provider.says(sets("ex13", cards("ex13", 2), { serie: null }, "de"));
  await abroad("v2-none", { language: "de" });
  // Cards whose corrections change every version on the list, or only some.
  for (const id of ["SM12a-11", "SM12a-13", "SV8a-190"]) {
    const set = id.split("-")[0]!;
    provider.says(sets(set, [card(id, oddly)], {}, "ja"));
    await abroad("v2-odd-" + id, { language: "ja" }, set);
  }
  await gone();
  for (const [set, language, given] of marked) {
    provider.says(
      sets(
        set,
        given.map((one, i) =>
          card(`${set}-${String(one.id ?? i + 1)}`, { ...one, id: `${set}-${String(one.id ?? i + 1)}` }),
        ),
        {},
        language,
      ),
    );
    if (language === "en") await both(`v2-${set}-en`, await imported(set));
    else await abroad(`v2-${set}-${language}`, { language }, set);
    const facts = await all(
      native,
      `SELECT concat_ws(' ',payload#>>'{normalized,cardNumber}',payload#>>'{normalized,name}',payload#>>'{normalized,rarity}',
          payload#>>'{normalized,cardVariantLabel}') AS facts FROM event_store_events
         WHERE event_type='catalog.source-observation.recorded' AND payload#>>'{normalized,setId}'='${set}'
          AND lower(payload->>'languageCode')='${language}' ORDER BY stream_id COLLATE "C"`,
    );
    note(`v2-${set}-${language}-facts`, facts.map((row) => row.facts).join(", "));
    // The prints that TCGdex gives no mark of are known the next time.
    if (set === "E1") await abroad(`v2-${set}-again`, { language }, set);
  }
  await gone();
  for (const language of ["en", "fr"]) {
    provider.says(sets("sve", unpictured, {}, language));
    if (language === "en") await both("v2-sve-en", await imported("sve"));
    else await abroad("v2-sve-" + language, { language }, "sve");
    const pictures = await all(
      native,
      `SELECT concat_ws(' ',payload#>>'{normalized,cardNumber}',payload#>>'{normalized,name}',
          coalesce(payload#>>'{normalized,imageBaseUrl}','none')) AS picture FROM event_store_events
         WHERE event_type='catalog.source-observation.recorded' AND lower(payload->>'languageCode')='${language}'
         ORDER BY stream_id COLLATE "C"`,
    );
    note(`v2-sve-${language}-pictures`, pictures.map((row) => row.picture).join(", "));
  }
  await gone();

  // An import that names no set takes each one that TCGdex lists, and lists them again for each.
  const every = { setId: null, setName: null };
  const listing = (sets: JsonObject[string]): World => ({
    [at("sets")]: json(sets),
    [at("series/swsh")]: json({ id: "swsh", name: "Sword & Shield", sets }),
    [`${API}ja/sets`]: json(sets),
  });
  const named = (...ids: readonly string[]) => ids.map((id) => ({ id, name: "Set " + id }));
  const some = { ...sets("sv1", cards("sv1", 2)), ...sets("sv2", cards("sv2", 1)) };
  /** Each lane takes a set in a turn, until the job is over. */
  const several = async (tag: string, given: JsonObject) => {
    const job = await imported("", given);
    await copy();
    const taken = async (db: PgTransactionalPool, turn: () => Promise<string>) => {
      const did: string[] = [];
      provider.heard();
      while (!/^(completed|failed)/.test(await state(db, job)) && did.length < 9) {
        did.push(await turn());
        await lapse([db]);
      }
      return { did, asked: provider.heard() };
    };
    const [own, theirs] = [await taken(native, worked), await taken(inc, ts)];
    note(tag, own.did.join("; "), theirs.did.join("; "), await facts(native), `asked ${own.asked.length}`);
    note(tag + "-says", await state(native, job), await outcomes(native, job));
    expect([await state(native, job), await outcomes(native, job)]).toEqual([
      await state(inc, job),
      await outcomes(inc, job),
    ]);
    // What the jobs said between their turns is each lane's own.
    await parity(false, false);
    await told(tag);
    return [own.asked, theirs.asked] as const;
  };
  const listed: JsonObject[] = [
    ...named("sv1", "sv9", "sv2", "sv1"),
    { id: "sv3" },
    { id: "sv4", name: " " },
    { name: "None" },
  ];
  listed.push({ id: null, name: "Null" }, { id: 5, name: "Five" }, { id: " ", name: "Blank" });
  provider.says({ ...some, ...listing(listed) });
  for (const [what, given] of Object.entries({ language: every, series: { ...every, seriesId: " SWSH " } })) {
    const [own, theirs] = await several("v3-" + what, given);
    expect(own).toEqual(theirs);
  }
  const japanese = { ...sets("sv1", cards("sv1", 2), {}, "ja"), ...sets("sv2", cards("sv2", 1), {}, "ja") };
  provider.says({ ...some, ...japanese, ...listing(named("sv1", "sv2")) });
  await several("v3-ja", { ...every, language: "ja" });
  note("v3-ja-names", (await called(native)).join("; "));
  await gone();
  const lists: Readonly<Record<string, World>> = {
    none: listing([]),
    "not-there": {},
    busy: { [at("sets")]: { status: 503 } },
    "hung-up": { [at("sets")]: { hangsUp: true } },
    "busy-once": {
      ...some,
      [at("sets")]: { ...listing(named("sv1"))[at("sets")]!, before: [refuses(520), refuses(429, "2")] },
    },
  };
  for (const [what, world] of Object.entries(lists)) {
    provider.says(world);
    await both("v3-" + what, await imported("", every));
    await gone();
  }
  // Told in words of its own.
  const unlisted: Readonly<Record<string, World>> = {
    page: { [at("sets")]: { body: "<html>" } },
    "no-set": listing([null]),
    late: slowly(listing(named("sv1")), 42_000),
  };
  for (const [what, world] of Object.entries(unlisted)) {
    provider.says(world);
    const job = await imported("", every);
    await copy();
    note("v3-" + what, await worked(), await state(native, job), await outcomes(native, job), await facts(native));
    await gone();
  }
  // A set with an outcome is not asked for again, and a list that cannot be read leaves the job what it has.
  const outcome = { providerKey: "tcgdex", languageCode: "en", expansionId: "sv1", status: "imported", observed: 2 };
  const had = { requested: 2, imported: 1, observed: 2, reapplied: 0, skipped: 0, failed: 0 };
  const result = JSON.stringify({ ...had, outcomes: [{ ...outcome, reapplied: 0, reason: null }] });
  for (const [what, world] of Object.entries({ ends: listing(named("sv1", "sv2")), stops: {} })) {
    provider.says({ ...some, ...world });
    await both("v3-begun-" + what, await imported("", every, { row: `result='${result}'::jsonb` }));
    await gone();
  }

  console.info("v3: every set of a language or a series");
  // Some take several turns, and each keeps what English calls the cards it recorded.
  const twice = { ...sets("sv2", cards("sv2", 60), {}, "ja"), ...sets("sv2", cards("sv2", 60)) };
  provider.says(slowly(twice, 450));
  const slow = await imported("sv2", { language: "ja" });
  await copy();
  note("v2-turn", await start().receipt(), await state(native, slow));
  note("v2-turn-has-names", String((await called(native)).length > 25));
  provider.says(twice);
  note("v2-next", await worked(), await state(native, slow), await facts(native), await ts());
  await parity(true, false);
  note("v2-next-names", String((await called(native)).length));
  await gone();

  console.info("v2: sets in other languages");
  // For a sync run it makes candidates, in the order of the set.
  await placed("scope_xy4", { provider_key: "tcgdex", unit_key: UNIT, set_id: "xy4", set_name: "Set xy4" });
  await project();
  provider.says(sets("xy4", numbered("xy4")));
  await both("w-run", await imported("xy4", {}, { run: "run_unknown" }));
  await project();
  const renamed = numbered("xy4").map((one, i) => (i % 2 ? one : { ...one, illustrator: "Another" }));
  provider.says(sets("xy4", renamed));
  await both("w-another-run", await imported("xy4", {}, { run: "run_other" }));

  // The same run asks only for the last card once more, which another worker may have left half done.
  await project();
  const again = await imported("xy4", {}, { run: "run_other" });
  await copy();
  provider.heard();
  note("w-kept", await worked(), `asked ${provider.heard().length}`, await state(native, again), await facts(native));
  note("w-kept-incumbent", await ts(), `asked ${provider.heard().length}`);
  await parity();
  await gone();

  console.info("w: TCGdex sets of a sync run");
  await finishes(bench, imported, both);
  console.info("f: cards whose finish TCGdex learns after their review");
  // Someone else creates sets. It waits for that, and later its attempt ends.
  provider.says(three);
  const held = (seconds: number) =>
    native.query(
      `INSERT INTO catalog_sync_fanout_leases (lease_key,holder_id,expires_at) VALUES ('catalog-scope-creation','other',clock_timestamp()+make_interval(secs=>$1))
        ON CONFLICT (lease_key) DO UPDATE SET holder_id=EXCLUDED.holder_id,expires_at=EXCLUDED.expires_at`,
      [seconds],
    );
  const waiting = await imported("sv1");
  await copy();
  await held(4);
  note("x-waited", await worked(), await state(native, waiting), await facts(native), await ts());
  await parity();
  await told("x-waited");
  await gone();
  const refused = await imported("sv1", {}, { row: "attempt_count=3" });
  await copy();
  await held(300);
  note("x-busy", await worked(), await state(native, refused), await facts(native));
  await lapse([native]);
  note("x-busy-last", await worked(), await state(native, refused), await outcomes(native, refused));
  await gone();

  console.info("x: a set that another worker creates");
  // A set that takes longer than a turn is read goes on with the cards that are missing.
  // Once with a card that has no number, which each turn finds out for itself.
  const sixty = cards("sv2", 60);
  const numberless = sixty.map((one, i) => (i === 2 ? { ...one, localId: null } : one));
  for (const run of [undefined, "run_unknown"]) {
    const tag = run ? "y-run" : "y";
    const world = sets("sv2", run ? numberless : sixty);
    provider.says(slowly(world, 900));
    const slow = await imported("sv2", {}, { run });
    await copy();
    provider.heard();
    const pass = await start().receipt();
    const asked = provider.heard().length;
    note(tag + "-turn", pass, await state(native, slow), String(asked > 30 && asked < 46));
    const left = 61 - (asked - 1);
    note(tag + "-next", await worked(), await state(native, slow), await facts(native));
    // The set, the last card once more, and those that were missing. One more may have been cut off.
    expect(provider.heard().length - left - 1).toBeLessThanOrEqual(run ? 3 : 2);
    note(tag + "-says", await outcomes(native, slow));
    provider.says(world);
    note(tag + "-incumbent", await ts());
    await parity();
    await told(tag);
    await gone();
  }
  console.info("y: a set that takes several turns");
  // One that dies keeps what it recorded, and the next asks for the rest.
  provider.says(slowly(sets("sv2", cards("sv2", 40)), 900));
  const died = await imported("sv2");
  await copy();
  const pass = start();
  await wait(24_000);
  await until("cards that are recorded", async () => (await facts(native)) !== "");
  await pass.crash();
  await control.query("DELETE FROM platform_control_leases");
  await lapse([native]);
  provider.says(sets("sv2", cards("sv2", 40)));
  note("z-crashed", await state(native, died), await facts(native));
  provider.heard();
  note("z-crashed-finished", await worked(), `asked ${provider.heard().length}`, await state(native, died), await ts());
  await parity(false);
  await gone();
  console.info("z: a worker that dies between two cards");
}

/** TCGdex says a card is ordinary until it knows better. Its candidate may have been reviewed by then. */
async function finishes(
  { inc, native, provider, note, gone, project, placed, ...bench }: Bench,
  imported: (setId: string, given: JsonObject, more: { run: string }) => Promise<string>,
  both: (tag: string, job: string) => Promise<void>,
) {
  const FIELD = "fld_finish";
  const [ORDINARY, FOIL] = ["Standard Set", "Standard Set Foil"];
  const named = (at: number) => "tcgdex_en_xy4_" + at;
  const plain = (at: number, product: number) =>
    card("xy4-" + at, { variants: marks("normal"), pricing: sold(product, "normal") });
  const foil = (at: number, product?: number) =>
    card("xy4-" + at, { variants: marks("holo"), ...(product && { pricing: sold(product, "holofoil") }) });
  const gather = async (tag: string, of: readonly JsonObject[]) => {
    await project();
    provider.says(sets("xy4", of));
    // Another run each time, because one run asks for a card once.
    const job = await imported("xy4", {}, { run: "run_" + tag });
    const [now] = await all(inc, "SELECT clock_timestamp()::text AS at");
    await both(tag, job);
    note(tag + "-decided", await bench.choices(native, String(now!.at)));
  };
  const states = (value: string, by?: string): ItemEvent => ({
    eventType: "catalog.catalog-item.field-value-set",
    payload: { fieldId: FIELD, value },
    ...(by && { metadata: { correctedByCandidateId: by } }),
  });
  const unlinked = (externalKey: string, by?: string): ItemEvent => ({
    eventType: "catalog.catalog-item.external-catalog-item-reference-unlinked",
    payload: { providerKey: "tcgplayer", externalKey },
    ...(by && { metadata: { correctedByCandidateId: by } }),
  });

  await placed("scope_xy4", { provider_key: "tcgdex", unit_key: UNIT, set_id: "xy4", set_name: "Set xy4" });
  const first = [plain(1, 1001), plain(2, 1002), plain(3, 1003), plain(4, 1004), foil(5, 1005), foil(6), foil(7)];
  await gather("f-first", [...first, plain(8, 1008), plain(9, 1009), plain(10, 1010)]);
  await bench.review("promote", ...[1, 2, 5, 6, 7, 8, 9, 10].map(named));
  await bench.review("defer", named(3));
  const { linked } = bench;
  const items: Readonly<Record<number, (by: string) => readonly ItemEvent[]>> = {
    1: () => [states(ORDINARY), linked("product:1001")],
    // Somebody knew the finish before TCGdex did.
    2: () => [states(FOIL)],
    // An Item whose finish is another than that of its record, and one with the same.
    6: () => [states(ORDINARY)],
    7: () => [states(FOIL)],
    // Corrected by a later promotion, and the same where a person unlinked the product.
    8: (by) => [states(ORDINARY), linked("product:1008"), states(FOIL, by), unlinked("product:1008", by)],
    9: (by) => [states(ORDINARY), states(FOIL, by), linked("product:2009"), unlinked("product:2009")],
    // Corrected and back again.
    10: (by) => [states(FOIL, by), linked("product:1010"), unlinked("product:1010", by), states(ORDINARY, by)],
  };
  for (const [at, events] of Object.entries(items)) {
    const of = named(Number(at));
    await bench.item("itm_f" + at, ...events(await bench.holder(of)));
    await bench.appliedTo(of, "itm_f" + at, Number(at) > 7 ? FIELD : undefined);
  }
  const learned = [
    ...[foil(1, 2001), foil(2, 2002), foil(3, 2003), foil(4, 2004)],
    // The old finish of a reviewed card is recorded anew, beside the one it was printed in too.
    card("xy4-5", { variants: marks("normal", "holo"), pricing: sold(1005, "normal", "holofoil") }),
    ...[foil(6, 2006), foil(7, 2007), foil(8, 2008), foil(9, 2009), plain(10, 1010)],
    // Nothing tells the finish of this one.
    card("xy4-11", { variants_detailed: filled }),
  ];
  await gather("f-learned", learned);
  await gather("f-learned-again", learned);
  await gone();
}
