import { withPgTransaction, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import { all } from "./bulk-review-jobs-native-runner-parity.test-support";
import {
  JOBS,
  wait,
  type Reply,
  type Settings,
  type World,
} from "./integration-jobs-native-runner-parity.test-support";
import type { Bench } from "./integration-jobs-tcgdex-parity.test-support";

const PIRATES = "https://api.scrydex.com/onepiece/v1/";
const INK = "https://api.scrydex.com/lorcana/v1/";
const ACCOUNT = "https://api.scrydex.com/account/v1/usage";
const unit = (game: string, form: string) =>
  `scrydex:${game}:${form}:${form === "set" ? "reference-data" : "source-observation-import"}`;
const SET_FIELDS = "id,name,code,total,release_date,language,language_code";
const CARD_FIELDS =
  "id,name,number,printed_number,rarity,rarity_code,type,images,language,language_code,expansion,printings,variants";
const INK_FIELDS =
  "id,name,number,printed_number,rarity,rarity_code,supertype,ink_types,ink_type,images,language,language_code,expansion,printings,variants,tcgplayer_id";
const SEALED_FIELDS = "id,name,type,images,language,language_code,expansion";
const KEYED: Settings = { DEPLOYMENT_ENVIRONMENT: "staging", SCRYDEX_API_KEY: "a-key", SCRYDEX_TEAM_ID: "a-team" };

const answer = (of: JsonValue): Reply => ({ body: JSON.stringify(of) });
/** The address of a page of a list. */
const listed = (place: string, page: number, size: number, select: string, q?: string) =>
  `${place}?${new URLSearchParams({ page: String(page), page_size: String(size), ...(q && { q }), select }).toString()}`;
const cardsOf = (set: string, page = 1) => listed(PIRATES + "cards", page, 250, CARD_FIELDS, "printings:" + set);
const inkOf = (set: string, page = 1) => listed(INK + "cards", page, 250, INK_FIELDS, "expansion.id:" + set);
const sealedOf = (base: string, set: string, page = 1) =>
  listed(`${base}expansions/${encodeURIComponent(set)}/sealed`, page, 100, SEALED_FIELDS);
const setsOf = (base: string, page = 1) => listed(base + "expansions", page, 100, SET_FIELDS);

/** A list in pages of `size`, each of which says how much there is, or what `given` says of it instead. */
function pages(at: (page: number) => string, of: readonly JsonValue[], size: number, given: JsonObject = {}): World {
  const count = Math.max(1, Math.ceil(of.length / size));
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => {
      const data = of.slice(i * size, (i + 1) * size);
      const page = { data, page: i + 1, page_size: size, count: data.length, total_count: of.length };
      return [at(i + 1), answer({ ...page, ...given })];
    }),
  );
}

/** What the account says of itself. */
const account = (given: JsonObject = {}): World => ({
  [ACCOUNT]: answer({
    data: {
      ...{ credits_remaining: 48_900, total_credits_consumed: 1_100, overage_credits_consumed: 0 },
      ...{ period_start: "2026-01-01T00:00:00.000Z", period_end: "2126-02-01T00:00:00.000Z" },
      ...given,
    },
  }),
});

const dawn: JsonObject = { id: "OP01", name: "Romance Dawn", code: "OP01", total: 121, release_date: "2022/12/02" };
const english: JsonObject = { language: "English", language_code: "EN" };
/** A card, a set and a sealed product as Scrydex writes them. */
const pirate = (number: number, given: JsonObject = {}): JsonObject => {
  const id = "OP01-" + String(number).padStart(3, "0");
  return {
    ...{ id, name: "Pirate " + number, number: String(number), printed_number: id, rarity: "Rare", rarity_code: "R" },
    ...{ type: "Character", ...english, expansion: { ...dawn, ...english }, printings: ["OP01"] },
    images: [{ type: "front", small: `https://cards/${id}-s`, large: `https://cards/${id}-l` }],
    variants: [{ name: "normal", printings: ["OP01"] }],
    ...given,
  };
};
const glimmer = (number: number, given: JsonObject = {}): JsonObject => ({
  ...{ id: "TFC-" + number, name: "Elsa - Snow Queen " + number, number: String(number), rarity: "Rare" },
  ...{ printed_number: `${number}/204`, supertype: "Character", ink_types: ["Amethyst"], language: "English" },
  ...{ expansion: { id: "TFC", name: "The First Chapter", code: "1" }, tcgplayer_id: 500_000 + number },
  images: [{ type: "front", large: `https://cards/tfc-${number}` }],
  variants: [{ name: "normal" }, { name: "coldFoil" }],
  ...given,
});
const box = (id: string, name: string, given: JsonObject = {}): JsonObject => ({
  ...{ id, name, type: "Booster Box", ...english, expansion: { ...dawn, ...english } },
  images: [{ large: "https://boxes/" + id }],
  ...given,
});

/** Sets of both games of Scrydex, whose requests are paid for. */
export async function setsOfScrydex(bench: Bench) {
  const native: PgTransactionalPool = bench.native;
  const inc: PgTransactionalPool = bench.inc;
  const { provider, note, copy, gone, project, placed, state, outcomes, facts, start } = bench;
  type More = Parameters<Bench["imported"]>[1];
  const asked = (game: string, form: string) => (given?: JsonObject, more?: More) => {
    const set =
      game === "lorcana" ? { setId: "TFC", setName: "The First Chapter" } : { setId: "OP01", setName: "Romance Dawn" };
    return bench.imported({ provider: "scrydex", ingestionUnitKey: unit(game, form), ...set, ...given }, more);
  };
  const [pirates, set, boxes] = ["single-card", "set", "sealed-product"].map((form) => asked("one-piece", form)) as [
    ReturnType<typeof asked>,
    ReturnType<typeof asked>,
    ReturnType<typeof asked>,
  ];
  // Nobody can ask for sealed products of Lorcana yet: their profile is only for tests.
  const [glimmers, chapter] = ["single-card", "set"].map((form) => asked("lorcana", form)) as [
    ReturnType<typeof asked>,
    ReturnType<typeof asked>,
  ];
  /** What is kept of the account's checks, and of the lists that were read. */
  const keeps = async (tag: string) => {
    const [kept] = await all(
      native,
      `SELECT (SELECT count(*) FROM catalog_scope_sync_count_history)||' checks; '||COALESCE((SELECT string_agg(
          concat_ws(' ',query_kind,parent_value,item_count,total_count,page_size),', ' ORDER BY cache_key)
          FROM catalog_provider_option_query_cache),'nothing listed') AS line`,
    );
    note(tag + "-keeps", String(kept!.line));
  };
  const both = async (tag: string, job: string, settings: Settings = KEYED) => {
    await bench.both(tag, job, settings);
    await keeps(tag);
  };

  // Each printing of a card, what it leaves out, and a set of several pages, counted or not.
  const several = [
    ...Array.from({ length: 27 }, (_, i) => pirate(i + 1)),
    pirate(40, {
      variants: [
        { name: "normal", printings: ["OP01"] },
        { name: "mangaAltArt", printings: ["OP01"], images: [{ large: "https://cards/manga" }] },
        { name: "altArt", printings: ["OP01", "OP09"] },
        { name: "reprint", printings: ["OP09"] },
      ],
    }),
    pirate(41, { variants: null, printings: null, images: null }),
    pirate(42, { variants: [{ name: "foil", printings: ["op01"] }], rarity: null, rarity_code: null }),
    pirate(43, { expansion: { id: "ST01", name: "Starter", code: "ST-01" }, printings: ["ST01", "OP01"] }),
    pirate(44, { name: " Zoe\u0308 \u00a0", printed_number: null, language: null, language_code: null }),
    pirate(45, {
      images: ["http://cards/plain", "https://cards/kept", "https://cards/kept"],
      type: "\u00e9 long ".repeat(9_000),
    }),
    pirate(46, { id: 46, number: 46, tcgplayer_id: 9 }),
  ];
  const whole = pages((page) => cardsOf("OP01", page), several, 20);
  provider.says({ ...account(), ...whole });
  await both("sa-cards", await pirates());
  await both("sa-cards-again", await pirates());
  const changed = several.map((one, i) => (i % 3 ? one : { ...one, rarity: "Common" }));
  provider.says({ ...account(), ...pages((page) => cardsOf("OP01", page), changed, 250) });
  await both("sa-cards-changed", await pirates());
  provider.says({ ...account(), [cardsOf("OP01")]: answer(several.slice(0, 3)) });
  await both("sa-cards-uncounted", await pirates());
  const one = { provider: "scrydex", ingestionUnitKey: unit("one-piece", "single-card"), cardId: "OP01-001" };
  provider.says({ ...account(), [PIRATES + "cards/OP01-001"]: answer(pirate(1, { id: null })) });
  await both("sa-by-card-id", await pirates({}, { payload: { scope: one } }));
  const byProduct = () => pirates({}, { payload: { scope: { ...one, cardId: null, productId: "OP01-001" } } });
  await both("sa-product", await byProduct());
  provider.says({ ...account(), [PIRATES + "cards/OP01-001"]: answer({ data: pirate(1) }) });
  await both("sa-product-in-data", await byProduct());
  await gone();
  console.info("sa: cards of One Piece");

  // A set by its own address, and one that only the list of all sets has.
  provider.says({ ...account(), [PIRATES + "expansions/OP01"]: answer({ data: { ...dawn, ...english, code: null } }) });
  await both("sb-set", await set());
  await both("sb-set-again", await set());
  const sets = [
    { id: "OP02", name: "Paramount War" },
    { ...dawn, ...english },
  ];
  const list = pages((page) => setsOf(PIRATES, page), sets, 1);
  provider.says({ ...account(), ...list });
  await both("sb-set-listed", await set({ setId: "romance dawn" }));
  provider.says({ ...account(), ...list, [PIRATES + "expansions/OP01"]: answer({ data: { id: "OP01" } }) });
  await both("sb-set-nameless", await set());
  provider.says({ ...account(), ...pages((page) => setsOf(PIRATES, page), sets.slice(0, 1), 100) });
  await both("sb-set-unknown", await set());
  await gone();
  console.info("sb: sets of One Piece");

  // Sealed products, also of a set that Scrydex knows by another id.
  const sealed = [
    ...[box("b1", "Romance Dawn Booster Box"), box("b2", "Romance Dawn Booster Pack", { type: "Booster Pack" })],
    box("b3", "Romance Dawn Booster Box Case", { images: null }),
    { sealed_product: { product_id: 9, productType: "Starter Deck", expansion: { code: "ST01" } } },
  ];
  provider.says({ ...account(), ...pages((page) => sealedOf(PIRATES, "OP01", page), sealed, 3) });
  await both("sc-sealed", await boxes());
  await both("sc-sealed-again", await boxes());
  provider.says({
    ...account(),
    ...list,
    ...pages((page) => sealedOf(PIRATES, "OP01", page), sealed.slice(0, 1), 100),
  });
  await both("sc-sealed-listed", await boxes({ setId: "Romance Dawn" }));
  provider.says({ ...account(), ...list });
  await both("sc-sealed-none", await boxes());
  await both("sc-sealed-unknown", await boxes({ setId: "OP77" }));
  const product = { provider: "scrydex", ingestionUnitKey: unit("one-piece", "sealed-product"), sealedProductId: "b1" };
  provider.says({ ...account(), [PIRATES + "sealed/b1"]: answer({ data: sealed[0]! }) });
  await both("sc-by-sealed-id", await boxes({}, { payload: { scope: product } }));
  const byProductId = { ...product, sealedProductId: null, productId: "b1" };
  await both("sc-product", await boxes({}, { payload: { scope: byProductId } }));
  await gone();
  console.info("sc: sealed products of One Piece");

  const song = { supertype: null, type: "Song", variants: [], ink_types: null, ink_type: "Ruby" };
  const inked = [
    ...Array.from({ length: 4 }, (_, i) => glimmer(i + 1)),
    glimmer(5, { ink_types: ["Ruby", "Steel"], tcgplayer_id: null, tcgplayerId: "77", language_code: "EN" }),
    glimmer(6, song),
  ];
  provider.says({ ...account(), ...pages((page) => inkOf("TFC", page), inked, 4) });
  await both("sd-cards", await glimmers());
  await both("sd-cards-again", await glimmers());
  const spoken = [...inked.slice(0, 5), glimmer(6, { ...song, language: "German" })];
  provider.says({ ...account(), ...pages((page) => inkOf("TFC", page), spoken, 4) });
  await both("sd-cards-german", await glimmers());
  const first = { id: "TFC", name: "The First Chapter", code: "1", ...english };
  provider.says({ ...account(), [INK + "expansions/TFC"]: answer({ data: [first] }) });
  await both("sd-set", await chapter());
  await gone();
  console.info("sd: sets of Lorcana");

  // For a sync run it makes candidates, in the order of the set.
  const single = unit("one-piece", "single-card");
  await placed("scope_tsp", { provider_key: "scrydex", unit_key: single, set_id: "OP01", set_name: "Romance Dawn" });
  provider.says({ ...account(), ...pages((page) => cardsOf("OP01", page), several.slice(25), 250) });
  for (const turn of ["run", "run-again"]) {
    await both("se-" + turn, await pirates({}, { run: "run_scrydex" }));
    await project();
  }
  await gone();
  console.info("se: a sync run");

  // What Scrydex refuses, and what it sends that is no set.
  const [CARDS, counted] = [cardsOf("OP01"), { page: 1, page_size: 2, total_count: 3 }];
  const noCredit = "No credit left.";
  const two = [pirate(1), pirate(2)];
  const endlessly = (at: (page: number) => string, says: (page: number) => object): World =>
    Object.fromEntries(Array.from({ length: 45 }, (_, i) => [at(i + 1), answer({ data: two, ...says(i + 1) })]));
  const wrong: Readonly<Record<string, World>> = {
    "no-key": { [CARDS]: { status: 401, body: "{}" } },
    "no-credits": { [CARDS]: { status: 402, body: "{}" } },
    denied: { [CARDS]: { status: 403, body: "{}" } },
    "not-found": {},
    "credits-in-words": { [CARDS]: { ...answer({ error: noCredit }), status: 404 } },
    busy: { [CARDS]: { status: 429, body: "{}", retryAfter: "7" } },
    broken: { [CARDS]: { status: 503, body: "{}" } },
    moved: { [CARDS]: { status: 302, body: "{}", to: "https://elsewhere.test/cards" } },
    empty: pages(() => CARDS, [], 250),
    idless: pages(() => CARDS, [pirate(1), pirate(2, { id: null })], 250),
    nameless: pages(() => CARDS, [pirate(1), pirate(2, { name: null })], 250),
    "second-page": { [CARDS]: answer({ ...counted, data: two }), [cardsOf("OP01", 2)]: { status: 500, body: "{}" } },
    "other-total": {
      [CARDS]: answer({ ...counted, data: two }),
      [cardsOf("OP01", 2)]: answer({ data: two, page: 2, page_size: 2, total_count: 4 }),
    },
    "fewer-than-said": { [CARDS]: answer({ ...counted, data: two.slice(1) }) },
    elsewhere: { [CARDS]: answer({ data: two, next_page: "https://elsewhere.test/cards?page=2" }) },
    "a-next-page": {
      [CARDS]: answer({ data: two, next_page: "cards?page=2" }),
      [PIRATES + "cards?page=2"]: answer([]),
    },
    // Each page costs a credit, so nobody asks without end. None of these says how much there is.
    endless: endlessly(
      (page) => cardsOf("OP01", page),
      () => ({ total_pages: 99 }),
    ),
    "ever-next": {
      ...endlessly(
        (page) => PIRATES + `cards?page=${page}`,
        (page) => ({ next_page: `cards?page=${page + 1}` }),
      ),
      [CARDS]: answer({ data: two, next_page: "cards?page=2" }),
    },
    "back-again": {
      [CARDS]: answer({ data: two, next_page: "cards?page=2" }),
      [PIRATES + "cards?page=2"]: answer({ data: two, next_page: "cards?page=3" }),
      [PIRATES + "cards?page=3"]: answer({ data: two, next_page: CARDS }),
    },
  };
  for (const [what, world] of Object.entries(wrong)) {
    provider.says({ ...account(), ...world });
    await both("sf-" + what, await pirates());
    await gone();
  }
  console.info("sf: what Scrydex refuses");

  // What the account says changes what an import is estimated with, and is kept.
  const cards = pages(() => CARDS, two, 250);
  const accounts: Readonly<Record<string, World>> = {
    spent: account({ credits_remaining: 0, total_credits_consumed: 50_000 }),
    over: account({ credits_remaining: 0, total_credits_consumed: 50_500, overage_credits_consumed: 500 }),
    unreadable: account({ credits_remaining: "many" }),
    refused: { [ACCOUNT]: { status: 401, body: "{}" } },
    broken: { [ACCOUNT]: { status: 503, body: "{}" } },
    page: { [ACCOUNT]: { body: "<html>" } },
  };
  for (const [what, world] of Object.entries(accounts)) {
    provider.says({ ...cards, ...world });
    await both("sg-" + what, await pirates());
    await gone();
  }
  const { SCRYDEX_TEAM_ID: _team, ...teamless } = KEYED;
  provider.says({ ...account(), ...cards });
  await both("sg-no-key", await pirates(), { DEPLOYMENT_ENVIRONMENT: "staging" });
  await gone();
  await both("sg-no-team", await pirates(), teamless);
  await gone();
  console.info("sg: what the account says");

  // JavaScript has words of its own for what it cannot read.
  const unreadable: Readonly<Record<string, World>> = {
    page: { [CARDS]: { body: "<html>" } },
    "hung-up": { [CARDS]: { hangsUp: true } },
  };
  for (const [what, world] of Object.entries(unreadable)) {
    provider.says({ ...account(), ...world });
    const job = await pirates();
    await copy();
    note(
      "sh-" + what,
      await start({ settings: KEYED }).receipt(),
      await state(native, job),
      await outcomes(native, job),
    );
    await gone();
  }
  console.info("sh: answers that cannot be read");

  // What was paid for is not asked for again in the next turn of the same worker.
  const held = pages(
    () => CARDS,
    Array.from({ length: 60 }, (_, i) => pirate(i + 1)),
    250,
  );
  const blocked = async () => {
    await wait(36_000);
    void withPgTransaction(native, async (db: PgPoolClient) => {
      await db.query("LOCK TABLE event_store_events IN SHARE ROW EXCLUSIVE MODE");
      await wait(10_000);
    });
  };
  provider.says({ ...account(), [CARDS]: { ...held[CARDS]!, held: blocked } });
  const long = await pirates();
  await copy();
  provider.heard();
  // A job that is put back is not due again at once.
  const turns = await start({ passes: 2, rest: 4_000, settings: KEYED }).receipt();
  note("si-turns", turns, `asked ${provider.heard().length}`, await state(native, long), await facts(native));
  await keeps("si-turns");
  await gone();
  // Nor is a page of a set that an earlier turn read, whether the time of that turn was up or Catalog's
  // database failed between two pages.
  const paged = pages((page) => cardsOf("OP01", page), several.slice(0, 6), 2);
  const batches = "catalog_scope_sync_batches";
  const between: Readonly<Record<string, () => Promise<unknown>>> = {
    slow: () => wait(22_000),
    "database-failed": async () => {
      await native.query(`ALTER TABLE ${batches} RENAME TO ${batches}_aside`);
      void wait(2_500).then(() => native.query(`ALTER TABLE ${batches}_aside RENAME TO ${batches}`));
    },
    // The worker takes up an import of another provider and one of Scrydex before it goes on.
    "others-between": async () => {
      await wait(22_000);
      void wait(500).then(() =>
        native.query(`UPDATE ${JOBS} SET next_eligible_at=now()+interval '5 seconds' WHERE attempt_count=1`),
      );
    },
  };
  for (const [what, held] of Object.entries(between)) {
    const isAmongOthers = what === "others-between";
    const chapters = { [INK + "expansions/TFC"]: answer({ data: [first] }) };
    provider.says({ ...account(), ...paged, ...chapters, [CARDS]: { ...paged[CARDS]!, held } });
    const job = await pirates();
    const others = isAmongOthers ? [await bench.imported({ setId: "tsp" }), await chapter()] : [];
    await copy();
    provider.heard();
    const passes = isAmongOthers ? { passes: 3, rest: 3_000 } : { passes: 2, rest: 4_000 };
    const turns = await start({ ...passes, settings: KEYED }).receipt();
    const asked = provider.heard().map((one) =>
      one
        .split(" ")
        .at(-1)!
        .replace(/^.*onepiece.*[?&]page=(\d+).*$/u, "page $1"),
    );
    note("si-" + what, turns, asked.join(", "), await state(native, job), await facts(native));
    for (const other of others) note(`si-${what}-too`, await state(native, other));
    await keeps("si-" + what);
    await gone();
  }
  console.info("si: a set that takes two turns");

  // Each page costs a credit, so none is asked for once the batch that pays for the import was cancelled.
  const batched = async (status: string, { says = true, linked = false, selected = true } = {}) => {
    const scope = { reference: { kind: "set", scopeRecordId: "scope_op01" } };
    await inc.query(
      `INSERT INTO ${JOBS} (job_id,job_kind,status,payload,progress,event_context,attempt_count,next_eligible_at,created_at,updated_at,completed_at)
        VALUES ('run_paid','catalog-sync-scope','completed',$1::text::jsonb,'{}','{}',1,now(),now(),now(),now())`,
      [JSON.stringify({ scope, selectedUnits: [], ...(says && { batchId: "batch_paid" }) })],
    );
    await inc.query(
      `INSERT INTO catalog_scope_sync_batches (batch_id,selection,budget,plan_fingerprint,preview,status,event_context,created_at)
        VALUES ('batch_paid','{}','{}','plan','{}',$1,'{}',now()-interval '10 minutes')`,
      [status],
    );
    await inc.query(
      `INSERT INTO catalog_scope_sync_batch_units (batch_id,scope_record_id,ordinal,plan,state,sync_run_id,claimed_until)
        VALUES ('batch_paid','scope_op01',0,$1::text::jsonb,'running',$2,now()+interval '30 minutes')`,
      [
        JSON.stringify({ participationPreview: { units: [{ unitKey: single, selected }] } }),
        linked ? "run_paid" : null,
      ],
    );
    return pirates({}, { run: "run_paid" });
  };
  const four = pages((page) => cardsOf("OP01", page), several.slice(0, 4), 2);
  /** The batch is cancelled while the first page is on its way: for the one lane, and then for the other. */
  const cancels = () => {
    const lanes = [native, inc];
    const held = () => {
      const lane: PgTransactionalPool = lanes.shift()!;
      return lane.query("UPDATE catalog_scope_sync_batches SET status='cancelled'");
    };
    return { ...four, [CARDS]: { ...four[CARDS]!, held } };
  };
  const ends: Readonly<Record<string, readonly [World, string, Parameters<typeof batched>[1]?]>> = {
    running: [four, "running"],
    cancelled: [four, "cancelled"],
    "cancelled-between-pages": [cancels(), "running"],
    "cancelled-and-linked": [four, "cancelled", { says: false, linked: true }],
    "cancelled-before-the-run": [four, "cancelled", { says: false }],
    "cancelled-without-it": [four, "cancelled", { selected: false }],
  };
  for (const [what, [world, status, given]] of Object.entries(ends)) {
    provider.says({ ...account(), ...world });
    await both("sj-" + what, await batched(status, given));
    await gone();
  }
  console.info("sj: batches that were cancelled");
}
