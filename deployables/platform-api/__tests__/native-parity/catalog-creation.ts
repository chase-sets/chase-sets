import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { historyOf, mappingId, observed, propose, recordOf } from "./catalog-acceptance";
import { told } from "./catalog-decisions";
import { providers, well, withScrydex } from "./catalog-readiness";
import { sides } from "./databases";
import { startFreeProviders, type Reply, type StandIn } from "./scrydex";

type Row = Readonly<Record<string, unknown>>;
type Item = Readonly<{ proposalId: string; outcome: string; error?: { code: string } } & Row>;
type Answered = Readonly<{ items: readonly Item[]; counts: Readonly<Record<string, number>> }>;

const path = "/provider-scope-discovery/canonical-scope-record-proposals/create";
const admin = "platform admin";
const scopes = "catalog_scope_records";
const versions = "catalog_provider_integration_profile_versions";
const lines = { pokemon: "pokemon-trading-card-game", magic: "magic-the-gathering" } as const;
const lineOf = (game: keyof typeof lines) => `ref_creation_line_${game}`;

/** What is left of a request, in the order it came to be. */
export const tables = {
  events: `SELECT (to_jsonb(one) - 'global_position')::text AS row FROM event_store_events one ORDER BY global_position`,
  proposals: `SELECT to_jsonb(one)::text AS row FROM catalog_scope_record_proposals one ORDER BY proposal_id`,
  leases: `SELECT to_jsonb(one)::text AS row FROM catalog_sync_fanout_leases one ORDER BY lease_key`,
} as const;

/** What may be asked of both sides, with a stand-in for each provider they could ask. */
const creating = (bench: Bench, scrydex: StandIn, tcgdex: StandIn) => {
  const { compare, databases, at } = bench;
  const it = providers(bench, scrydex);
  const start = async (settings: Readonly<Record<string, string>> = {}) => {
    scrydex.answer(well);
    await it.start({ NATIVE_CATALOG_PROVIDERS_BASE_URL: tcgdex.address, ...settings });
  };
  const asking = (proposalsToMake: unknown) =>
    at(path, admin, { method: "POST", body: { proposals: proposalsToMake } });
  const kept = async (name: string) => {
    for (const [table, sql] of Object.entries(tables))
      await compare.rows(`${table} ${name}`, (side) => databases.on(side, "catalog"), sql);
  };
  /** What was asked of TCGdex, whichever set was first. */
  const sets = (name: string, expected?: readonly string[]) => {
    const [typescript, native] = sides.map((side) =>
      tcgdex
        .asked(side)
        .map((one) => one.path)
        .sort(),
    );
    const is = JSON.stringify(native);
    compare.note(`${name}, asked`, JSON.stringify(typescript) === is ? null : `${JSON.stringify(typescript)} is ${is}`);
    if (expected) {
      const wanted = JSON.stringify([...expected].sort());
      compare.note(`${name}, asked`, wanted === is ? null : `is ${is}, not ${wanted}`);
    }
  };
  /**
   * Makes sets of these proposals. Both sides tell and store the same. `come` says what becomes of each: an
   * outcome, or the end of the code of a refusal.
   */
  const make = async (name: string, items: readonly Row[], come: readonly string[], asked?: readonly string[]) => {
    const { native } = await compare.same(name, 200, asking(items));
    sets(name, asked);
    await kept(name);
    if (native.status !== 200) return null;
    const own = native.json<Answered>();
    const came = own.items.map(({ outcome, error }) => error?.code.replace("scope_record_proposal_", "") ?? outcome);
    for (const [n, is] of came.entries())
      compare.note(name, is === come[n] ? null : `${own.items[n]!.proposalId} is ${is}, not ${come[n]}`);
    compare.note(name, came.length === come.length ? null : `tells ${came.length}`);
    return own;
  };
  return { ...it, start, asking, kept, sets, make };
};
type Creating = ReturnType<typeof creating>;

/** The lines that new sets belong to, and none of the sets that other phases made. */
async function prepare({ both }: Creating, { databases }: Bench) {
  const { rows } = await databases
    .on("native", "catalog")
    .query(`SELECT FROM ${scopes} WHERE scope_record_id = $1`, [lineOf("pokemon")]);
  if (rows.length > 0) return;
  await both(`DELETE FROM ${scopes}`);
  for (const game of ["pokemon", "magic"] as const)
    for (const side of sides)
      await insert(databases.on(side, "catalog"), scopes, {
        scope_record_id: lineOf(game),
        product_domain: game,
        scope_kind: "product-line",
        reference_type_key: "product-line",
        reference_record_id: lineOf(game),
        reference_record_key: lines[game],
        name: `The line of ${game}`,
        lifecycle_status: "active",
        updated_at: "2026-01-02T03:04:05.678Z",
      });
}

export const withTcgdex = (run: (bench: Bench, it: Creating, tcgdex: StandIn) => Promise<void>) =>
  withScrydex(async (bench, scrydex) => {
    const tcgdex = await startFreeProviders();
    try {
      const it = creating(bench, scrydex, tcgdex);
      await it.start();
      await prepare(it, bench);
      await run(bench, it, tcgdex);
    } finally {
      await tcgdex.close();
    }
  });

/** A set of TCGdex as a proposal has it: neither its code nor when it came out. */
export const unknown = (setId: string, more: Row = {}, said: Row = {}): Row => ({
  product_domain: "pokemon",
  scope_kind: "expansion",
  official_set_code: null,
  release_date: null,
  evidence: { [setId]: { providerKey: "tcgdex", externalId: setId, label: setId, languageCode: "en", ...said } },
  ...more,
});
export const reply = (body: unknown, more: Partial<Reply> = {}): Reply => ({
  status: 200,
  text: typeof body === "string" ? body : JSON.stringify(body),
  ...more,
});
const setsAt = (language: string, ...ids: readonly string[]) =>
  ids.map((one) => `api.tcgdex.net/v2/${language}/sets/${one}`);
export const named = (proposalId: string, more: Row = {}) => ({ proposalId, ...more });

/** Who may make sets, and what a request has to look like. */
export const creationRefused = withTcgdex(async (bench, { asking, both, kept, make, sets }) => {
  const { compare, at } = bench;
  const body = { proposals: [named("nobody")] };
  await everyCaller(bench, "catalog.manage", [["POST", path, 200, { body }]]);
  const plain = await propose(bench, "many plain", { product_domain: "magic" });
  const many = (count: number) => Array.from({ length: count }, (_, n) => named(`nobody ${n}`));
  for (const wrong of [
    "{",
    "",
    "null",
    [],
    {},
    { proposals: null },
    { proposals: {} },
    { proposals: [] },
    { proposals: many(51) },
    { proposals: [named(plain)], more: 1 },
    { proposals: [plain] },
    { proposals: [null] },
    { proposals: [[]] },
    { proposals: [{}] },
    { proposals: [named(" \n")] },
    { proposals: [{ proposalId: 7 }] },
    { proposals: [named(plain), named(` ${plain}`)] },
    { proposals: [named(plain, { parentScopeRecordId: null })] },
    { proposals: [named(plain, { name: "a" })] },
    { proposals: [named(plain, { releaseDate: "2023-02-29" })] },
    { proposals: [named(plain, { releaseDate: 2024 })] },
    { proposals: [named(plain, { officialSetCode: " " })] },
    { proposals: [named("nobody"), named(plain, { officialSetCode: [] })] },
  ]) {
    const name = `many of ${JSON.stringify(wrong).slice(0, 80)}`;
    await compare.same(name, 400, at(path, admin, { method: "POST", body: wrong }));
  }
  await make(
    "as many as may be",
    many(50),
    many(50).map(() => "not_found"),
    [],
  );

  const rejected = await propose(bench, "many rejected", { product_domain: "magic", review_status: "rejected" });
  const bare = { product_domain: "magic", release_date: null, official_set_code: null };
  const lacking = await propose(bench, "many lacking", bare);
  const filled = await propose(bench, "many filled", bare);
  const other = await propose(bench, "many other", { product_domain: "magic" });
  const line = await propose(bench, "many line", { product_domain: "magic", scope_kind: "product-line" });
  const lineless = await propose(bench, "many lineless", { product_domain: "yugioh" });
  const all = [
    named(rejected),
    named(` ${plain}\n`),
    named(lacking),
    named(filled, { releaseDate: " 2024-05-01 ", officialSetCode: " Filled 1 " }),
    named(other, { officialSetCode: "another" }),
    named(line),
    named(lineless),
    named(plain.toUpperCase()),
  ];
  const refused = ["field_not_fillable", "kind_not_creatable", "product_line_missing", "not_found"];
  await make(
    "sets that can be made and sets that cannot",
    all,
    ["rejected", "created", "attribute_missing", "created", ...refused],
    [],
  );
  await make(
    "the same again",
    all,
    ["rejected", "already-created", "attribute_missing", "already-created", ...refused],
    [],
  );

  // The next set of the same request must know of the one before, which nothing shows yet.
  const twins = [
    await propose(bench, "twin one", { product_domain: "magic", official_set_code: "TWIN 1" }),
    await propose(bench, "twin two", { product_domain: "magic", official_set_code: "twin1" }),
    await propose(bench, "twin three", { product_domain: "magic", name: "Proposed Twin One" }),
  ];
  const ofTwins = ["created", "candidates_exist", "candidates_exist"];
  await make(
    "sets that are one",
    twins.map((one) => named(one)),
    ofTwins,
    [],
  );
  await bench.sync();
  await make(
    "sets that are one, once it is shown",
    twins.map((one) => named(one)),
    ["already-created", ...ofTwins.slice(1)],
    [],
  );

  // One cannot be stored. Those after it are not begun, and the same request finishes them.
  const three = [
    await propose(bench, "stored one", { product_domain: "magic" }),
    await propose(bench, "stored two", { product_domain: "magic" }),
    await propose(bench, "stored three", { product_domain: "magic" }),
  ];
  await both(`CREATE FUNCTION parity_refuses() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'refused by the parity spec'; END $$`);
  await both(`CREATE TRIGGER parity_refuses BEFORE INSERT ON event_store_events FOR EACH ROW
    WHEN (NEW.stream_id = '${historyOf(recordOf(three[1]!))}') EXECUTE FUNCTION parity_refuses()`);
  try {
    const { native } = await compare.same("one that cannot be stored", 200, asking(three.map((one) => named(one))));
    const came = native
      .json<Answered>()
      .items.map(({ outcome }) => outcome)
      .join();
    compare.note("one that cannot be stored", came === "created,failed,not-started" ? null : `is ${came}`);
  } finally {
    await both("DROP TRIGGER parity_refuses ON event_store_events");
    await both("DROP FUNCTION parity_refuses()");
  }
  sets("one that cannot be stored", []);
  await kept("one that cannot be stored");
  await make(
    "the same once it can",
    three.map((one) => named(one)),
    ["already-created", "created", "created"],
    [],
  );
});

/** What TCGdex says of a set, whatever it says. */
export const creationAsked = withTcgdex(async (bench, { both, make, start }, tcgdex) => {
  const answers: Readonly<Record<string, readonly [told: Reply, comes: string]>> = {
    full: [
      reply({ id: "full", releaseDate: "2023-03-31", abbreviation: { official: "SVI" }, serie: { id: "sv" } }),
      "created",
    ],
    "Other-Case": [reply({ id: "other-CASE", releaseDate: " 2024-01-26 ", tcgOnline: " PAF " }), "created"],
    nocode: [reply({ id: "nocode", releaseDate: "2023-03-31", abbreviation: {} }), "attribute_missing"],
    blank: [
      reply({ id: "blank", releaseDate: "2023-03-31", abbreviation: { official: "" }, tcgOnline: "BLA" }),
      "attribute_missing",
    ],
    noday: [reply({ id: "noday", releaseDate: "2023/03/31", abbreviation: { official: "NOD" } }), "attribute_missing"],
    app: [reply({ id: "app", releaseDate: "2024-10-30", tcgOnline: "A1", serie: { id: "tcgp" } }), "never_printed"],
    another: [reply({ id: "one", releaseDate: "2023-03-31", tcgOnline: "ANO" }), "provider_unavailable"],
    nameless: [reply({ releaseDate: "2023-03-31", tcgOnline: "NAM" }), "provider_unavailable"],
    number: [reply({ id: "number", releaseDate: 2023, tcgOnline: "NUM" }), "provider_unavailable"],
    codes: [reply({ id: "codes", releaseDate: "2023-03-31", tcgOnline: ["COD"] }), "provider_unavailable"],
    list: [reply([]), "provider_unavailable"],
    nothing: [reply("null"), "provider_unavailable"],
    text: [reply("<html>"), "provider_unavailable"],
    missing: [reply({ id: "missing" }, { status: 404 }), "provider_unavailable"],
    busy: [reply("", { status: 429, headers: { "retry-after": "1" } }), "provider_unavailable"],
    broken: [reply({ id: "broken" }, { status: 503 }), "provider_unavailable"],
    gone: [{ text: "" }, "provider_unavailable"],
    "a b/c?d#\u00e9": [reply({ id: "a b/c?d#\u00e9", releaseDate: "2023-03-31", tcgOnline: "ODD" }), "created"],
  };
  const answer = (path: string) => {
    const last = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
    return answers[last]?.[0] ?? reply({ id: last, releaseDate: "2022-02-02", tcgOnline: `T-${last}` });
  };
  tcgdex.answer(answer);
  const all: string[] = [];
  for (const setId of Object.keys(answers)) all.push(await propose(bench, `asked ${setId}`, unknown(setId)));
  const comes = Object.values(answers).map(([, one]) => one);
  const asked = setsAt("en", ...Object.keys(answers).map((one) => encodeURIComponent(one)));
  await make(
    "whatever TCGdex answers",
    all.map((one) => named(one)),
    comes,
    asked,
  );
  const again = comes.map((one) => (one === "created" ? "already-created" : one));
  const others = asked.filter((_, n) => comes[n] !== "created");
  await make(
    "whatever TCGdex answers, again",
    all.map((one) => named(one)),
    again,
    others,
  );

  // Who is asked about, and whose word counts.
  const two = (label: string) => ({
    a: { providerKey: "tcgdex", externalId: "first", label: "First", languageCode: "en" },
    b: { providerKey: "tcgdex", externalId: "second", label },
    c: { providerKey: "tcgdex", externalId: "second", label },
    d: { providerKey: "scrydex", externalId: "third", label },
    e: { providerKey: "tcgdex", externalId: 7, label },
    f: ["tcgdex"],
  });
  const own = { official_set_code: "OWN", release_date: "2021-01-01" };
  const given = { releaseDate: "2020-02-02", officialSetCode: "GIV" };
  const cases: readonly (readonly [Row, Row, string, readonly string[]])[] = [
    [unknown("words"), given, "created", setsAt("en", "words")],
    [unknown("mine", own), {}, "created", setsAt("en", "mine")],
    [
      unknown("mine2", { ...own, official_set_code: "OWN2" }),
      { officialSetCode: "no" },
      "field_not_fillable",
      setsAt("en", "mine2"),
    ],
    [unknown("half", { release_date: "2021-01-01" }), {}, "created", setsAt("en", "half")],
    [unknown("jap", { language_editions: ["ja"] }, { languageCode: " JA " }), {}, "created", setsAt("ja", "jap")],
    [unknown("unsaid", {}, { languageCode: "" }), {}, "created", setsAt("en", "unsaid")],
    [unknown("", { name: "Second Named", evidence: two("Second Named") }), {}, "created", setsAt("en", "second")],
    [unknown("", { name: "Unnamed", evidence: two("Second") }), {}, "attribute_missing", []],
    [unknown("other", {}, { providerKey: "TCGdex" }), {}, "attribute_missing", []],
    [unknown("era", { scope_kind: "series" }), {}, "created", []],
    [unknown("mtg", { product_domain: "magic", scope_kind: "set" }), {}, "attribute_missing", []],
    [unknown("rejected", { review_status: "rejected" }), {}, "rejected", []],
  ];
  const items: Row[] = [];
  for (const [n, [row, more]] of cases.entries()) items.push(named(await propose(bench, `case ${n}`, row), more));
  await make(
    "sets with words of their own",
    items,
    cases.map(([, , one]) => one),
    cases.flatMap(([, , , one]) => one),
  );

  // Nobody is asked when it was said not to, or how is not known.
  const waiting = [named(await propose(bench, "waiting", unknown("waiting"))), named("nobody")];
  await start({ CATALOG_INTEGRATION_PROVIDER_OPTION_QUERY_PROVIDERS_DISABLED: "tcgdex" });
  await make("requests that are stopped", waiting, ["provider_stopped", "not_found"], []);
  await start();
  await both(`UPDATE ${versions} SET active = false WHERE provider_key = 'tcgdex'`);
  await make("no version of TCGdex in force", waiting, ["provider_unavailable", "not_found"], []);
  await both(`UPDATE ${versions} SET active = true WHERE provider_key = 'tcgdex' AND lifecycle = 'active'`);
  await make("a version of TCGdex in force", waiting, ["created", "not_found"], setsAt("en", "waiting"));
  await bench.sync();
});

/** Nobody waits for TCGdex for long, and what there was no time for is not begun. */
export const creationLate = withTcgdex(async (bench, { asking, kept }, tcgdex) => {
  const { compare } = bench;
  tcgdex.answer({ status: 200, text: "{}", after: 9_000 });
  const all: Row[] = [];
  for (let n = 0; n < 12; n += 1) all.push(named(await propose(bench, `late ${n}`, unknown(`late-${n}`))));
  // Which of them there was no time for is up to the order they are read in.
  const counts = { told: ({ text }: { text: string }) => JSON.stringify((JSON.parse(text) as Answered).counts) };
  const { native } = await compare.same("sets that TCGdex is late for", 200, asking(all), counts);
  const own = native.json<Answered>().counts;
  const is = own.refused === 10 && own["not-started"] === 2;
  compare.note("sets that TCGdex is late for", is ? null : `are ${JSON.stringify(own)}`);
  const last = native.json<Answered>().items.slice(-2);
  compare.note("the last two", last.every(({ outcome }) => outcome === "not-started") ? null : "were asked about");
  for (const side of sides) tcgdex.asked(side);
  await kept("after sets that TCGdex is late for");
});

/** What becomes of what providers call a set that was made. */
export const creationSettled = withTcgdex(async (bench, { make }) => {
  const { compare } = bench;
  const from = (name: string) => `proposed-scope-${name}`;
  const unit = (unitKey: string) => ({ providerKey: "zz", unitKey });
  const call = (scope: string, unitKey: string, more: JsonObject) =>
    told(bench, `catalog.provider-scope-mapping-${mappingId(scope, "zz", unitKey)}`, [
      ["catalog.provider-scope-mapping.proposed", observed(scope, unitKey, more)],
    ]);
  const seen = (name: string, ...units: readonly string[]) =>
    propose(bench, name, {
      product_domain: "magic",
      name: `Proposed ${name}`,
      evidence: Object.fromEntries(units.map((one) => [one, { ...unit(one), externalId: name }])),
    });
  const as = (setId: string, label: string, more: JsonObject = {}): JsonObject => ({
    coordinates: { setId, setName: label, language: { languageCode: "en" } },
    evidence: { label, ...more },
  });

  const clear = await seen("settled clear", "cards", "sealed", "told");
  for (const one of ["cards", "sealed"]) await call(from("settled clear"), one, as("clear", "Proposed settled clear"));

  const shared = await seen("settled shared", "named", "unnamed");
  for (const one of ["named", "unnamed"])
    for (const [setId, label] of [
      ["one", one === "named" ? "Proposed settled shared" : "First"],
      ["two", "Second"],
      ["three", "Third"],
    ] as const)
      await call(from("settled shared"), one, as(setId, label));

  const doubted = await seen("settled doubted", "others", "dated", "moved", "used", "over", "decided");
  const onto = recordOf(doubted);
  const ours = { canonicalScopeRecordProposalId: doubted, repointedFromScopeRecordId: from("settled doubted") };
  const label = "Proposed settled doubted";
  for (const one of ["others", "moved", "used", "over", "decided"])
    await call(from("settled doubted"), one, as(one, label));
  await call(from("settled doubted"), "dated", as("dated", label, { matchedBy: "release-date-proximity" }));
  await call(onto, "others", as("others", label));
  await call(onto, "moved", as("elsewhere", label, ours));
  await call(onto, "over", { ...as("over", label, ours), reviewStatus: "rejected" });
  await call(onto, "decided", { ...as("decided", label), reviewStatus: "accepted" });
  // Two other sets, of which one is no longer called so, and the same in another language.
  await call(from("another"), "used", as("used", "Another"));
  await call(from("yet another"), "used", as("used", "Yet another"));
  await call(from("a third"), "used", { ...as("used", "A third"), reviewStatus: "rejected" });
  await call(from("in French"), "used", { coordinates: { setId: "used", language: { languageCode: "fr" } } });
  await bench.sync();

  const all = [named(clear), named(shared), named(doubted)];
  const first = await make("what providers call new sets", all, ["created", "created", "created"], []);
  const reasons = (first?.items ?? []).map(({ mappingsAccepted, mappingsNeedingReview }) => {
    const review = mappingsNeedingReview as readonly { unitKey: string; reason: string }[];
    return [mappingsAccepted, ...review.map(({ unitKey, reason }) => `${unitKey} ${reason}`)].join();
  });
  const expected = [
    "2",
    "1,unnamed provider-names-differ",
    [
      "1,dated matched-by-release-date,moved provider-set-differs,used provider-set-used-elsewhere",
      "others mapped-by-someone-else",
    ].join(),
  ];
  for (const [n, is] of reasons.entries())
    compare.note(`what providers call set ${n}`, is === expected[n] ? null : `is ${is}, not ${expected[n]}`);
  const again = ["already-created", "already-created", "already-created"];
  await make("what providers call new sets, again", all, again, []);
  await bench.sync();
  await make("what providers call new sets, once they are shown", all, again, []);
});

/** Others make sets at the same time. */
export const creationHeld = withTcgdex(async (bench, { asking, both, kept, make, sets, start }, tcgdex) => {
  const { compare, databases } = bench;
  tcgdex.answer((path) => reply({ id: path.slice(path.lastIndexOf("/") + 1), serie: { id: "tcgp" } }));
  const waiting = await propose(bench, "held waiting", { product_domain: "magic" });
  const app = await propose(bench, "held app", unknown("held"));
  const lease = ["catalog-scope-creation"];
  await both(
    "INSERT INTO catalog_sync_fanout_leases VALUES ($1, 'someone else', clock_timestamp() + interval '1 hour')",
    lease,
  );
  await compare.same("a set while someone else makes one", 409, asking([named(waiting)]));
  await compare.same("two sets while someone else makes one", 409, asking([named(app), named(waiting)]));
  // The TypeScript API waits for the others also where nothing is left to be made.
  await compare.alone("only what is refused", "typescript", asking([named(app)]), "front", 409);
  const { text } = await compare.alone("only what is refused", "native", asking([named(app)]), "front", 200);
  compare.note("only what is refused", text.includes("never_printed") ? null : `is ${text}`);
  sets("while someone else makes a set");
  await kept("while someone else makes a set");
  await both("DELETE FROM catalog_sync_fanout_leases WHERE lease_key = $1", lease);
  await make("a set once nobody else makes one", [named(waiting)], ["created"], []);

  const raced = [
    await propose(bench, "raced one", { product_domain: "magic" }),
    await propose(bench, "raced two", { product_domain: "magic" }),
  ];
  const ask = asking(raced.map((one) => named(one)));
  const answers = await atOnce(
    bench,
    "the same sets many times",
    [200, 409],
    Array.from({ length: 6 }, () => ask),
  );
  const made = answers.filter(({ status }) => status === 200).flatMap((one) => one.json<Answered>().items);
  const times = made.filter(({ outcome }) => outcome === "created").length;
  compare.note("sets that were made once", times === 2 ? null : `were made ${times} times`);
  for (const one of raced) {
    const { rows } = await databases.on("native", "catalog").query<{
      n: number;
    }>("SELECT count(*)::int AS n FROM event_store_events WHERE stream_id = $1", [historyOf(recordOf(one))]);
    compare.note(`events of ${one}`, rows[0]!.n === 2 ? null : `are ${rows[0]!.n}`);
  }
  await compare.alone("the same sets on the other side", "typescript", ask, "front", 200);
  await compare.same("the same sets at last", 200, ask);
  // Two requests may have made one set each on the native side, where the TypeScript was asked once.
  await both(
    "UPDATE event_store_events SET trace_id = NULL, span_id = NULL, parent_span_id = NULL WHERE stream_id = ANY($1)",
    [raced.map((one) => historyOf(recordOf(one)))],
  );

  // Without what Scrydex is asked with, the TypeScript API answers it all.
  await start({ SCRYDEX_API_KEY: "" });
  const last = await propose(bench, "relayed", { product_domain: "magic" });
  await compare.same("a set that the TypeScript API makes", 200, asking([named(last)]), { relayed: true });
  await kept("after a set that the TypeScript API made");
});
