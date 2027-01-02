import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { sameKept } from "./agent-call-logs";
import { expected, nobody, same, told, unavailable, wrong } from "./agent-calls";
import {
  changes as changesOf,
  content,
  doors,
  found,
  granted,
  inProgress,
  internal,
  operator,
  unknown,
  type Row,
} from "./agent-changing";
import { forget, sameKeys } from "./agent-kept-keys";
import { minted, throughMemberships } from "./agent-operators";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { historyOf, mappingId, observed, propose, recordOf } from "./catalog-acceptance";
import { heldStream, inTurn, tables, whileHeld, type Lock } from "./catalog-changes";
import { context, told as tell } from "./catalog-decisions";
import type { Answers, Door } from "./compare";
import { sides } from "./databases";
import { align, events } from "./identity-attempts";
import { set, startTcgdex, type Reply, type Tcgdex } from "./tcgdex";

const create = "catalog.create-scopes-from-proposals";
const { asks, alike } = changesOf("catalog", { [create]: "Create Scopes From Proposals." }, told);

const admin = "platform admin";
const path = "/provider-scope-discovery/canonical-scope-record-proposals/create";
const unit = "tcgdex:pokemon:single-card:source-observation-import";
const nothing = { proposals: [{ proposalId: "nobody" }] };
const code = (why: string) => `scope_record_proposal_${why}`;
const failed = code("creation_failed");
const line = id("ref", 1_400);

type One = Readonly<{
  name: string | null;
  outcome: string;
  scopeRecordId?: string;
  error?: Readonly<{ code: string }>;
  mappingsAccepted?: number;
  mappingsNeedingReview?: readonly Readonly<{ reason: string }>[];
  otherNames?: readonly string[];
}>;
type Settings = Readonly<Record<string, string>>;
type Run = (bench: Bench, tcgdex: Tcgdex) => Promise<void>;

/** Runs with a stand-in for TCGdex, which goes when it ends. */
const withTcgdex = (run: Run) => async (bench: Bench) => {
  const tcgdex = await startTcgdex();
  try {
    await bench.restart(standIn(tcgdex));
    await run(bench, tcgdex);
  } finally {
    await bench.restart();
    await tcgdex.close();
  }
};
const standIn = ({ address }: Tcgdex): Settings => ({ NATIVE_TCGDEX_API_BASE_URL: address });

/** A set as TCGdex was seen to list it. */
const seen = (setId: string, more: Row = {}) => ({
  providerKey: "tcgdex",
  unitKey: unit,
  externalId: setId,
  languageCode: "en",
  label: `Set ${setId}`,
  ...more,
});
/** A proposed set of Pokemon that lacks a code and a date, as TCGdex lists one. It has the id of its name there. */
const pokemon = (bench: Bench, name: string, more: Row = {}) =>
  propose(bench, name, {
    product_domain: "pokemon",
    scope_kind: "expansion",
    official_set_code: null,
    release_date: null,
    evidence: { a: seen(name) },
    ...more,
  });

const post = (bench: Bench, body: unknown) => bench.at(path, admin, { method: "POST", body });
const asking = (bench: Bench, ...proposals: readonly unknown[]) => post(bench, { proposals });

/** What the stand-in was asked. Behind the native host it is the TypeScript API that asks. */
function sameAsked({ compare }: Bench, name: string, tcgdex: Tcgdex, door: Door, wanted?: number) {
  const [typescript, native] = [tcgdex.asked("typescript"), tcgdex.asked("native")];
  const [theirs, ours] = [typescript.join(", "), native.join(", ")];
  if (door === "front") compare.note(`${name}: what was asked`, theirs === ours ? null : `is ${ours}, not ${theirs}`);
  else compare.note(`${name}: what was asked`, ours === "" ? null : `is ${ours} behind the host`);
  const count = door === "front" ? typescript.length : typescript.length / 2;
  if (wanted !== undefined)
    compare.note(`${name}: what was asked`, count === wanted ? null : `is ${count} sets, not ${wanted}`);
}

/** What became of each set: the code it is refused with, or else its outcome. */
const outcomes = (items: readonly One[]) => items.map(({ outcome, error }) => error?.code ?? outcome);
const itemsOf = ({ native }: Answers) => {
  const answer = (content(native) ?? native.json<Row>()) as Readonly<{ items?: readonly One[] }>;
  return answer.items ?? [];
};

let making = 0;
/**
 * Creates sets, by turns as the page does and as an agent does. A proposal is its id, or more than that. `wanted` is
 * what becomes of each, in their order, and `asked` how many of them TCGdex is asked about.
 */
async function make(
  bench: Bench,
  tcgdex: Tcgdex,
  name: string,
  proposals: readonly (string | Row)[],
  wanted: readonly string[],
  { asked, door = "front" }: Readonly<{ asked?: number; door?: Door }> = {},
) {
  const given = { proposals: proposals.map((one) => (typeof one === "string" ? { proposalId: one } : one)) };
  const answers =
    (making += 1) % 2 === 0
      ? await alike(bench, name, 200, asks(create, given, operator(bench)), door)
      : await bench.compare.same(name, 200, post(bench, given), { door });
  const items = itemsOf(answers);
  found(bench, name, outcomes(items).join(), wanted.join());
  sameAsked(bench, name, tcgdex, door, asked);
  return items;
}

/** The product line that new sets of Pokemon go under, unless the Catalog has it. */
async function lineOfPokemon(bench: Bench) {
  await bench.sync();
  const { rows } = await bench.databases
    .on("typescript", "catalog")
    .query("SELECT FROM catalog_scope_records WHERE product_domain = 'pokemon' AND scope_kind = 'product-line'");
  if (rows.length > 0) return;
  const key = "pokemon-trading-card-game";
  const name = { defaultLocale: "en", values: { en: "For proposed sets" } };
  await tell(bench, historyOf(line), [
    [
      "catalog.reference-record.created",
      { referenceRecordId: line, typeKey: "product-line", key, name, attributes: {}, relationships: [] },
    ],
    ["catalog.reference-record.published", {}],
  ]);
  await bench.sync();
}

/** Whoever does not operate the platform creates nothing. */
export const everybody = withTcgdex(async (bench, tcgdex) => {
  const before = await events(bench, "native", "catalog");
  await everyCaller(bench, "catalog.manage", [["POST", path, 200, { body: nothing }]]);
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers)) {
    const answers = await alike(bench, name, may === null ? 401 : 200, asks(create, nothing, headers));
    expected(bench, name, answers, may === null ? nobody : unavailable);
  }
  found(bench, "the events of who may not", await events(bench, "native", "catalog"), before);
  sameAsked(bench, "every caller", tcgdex, "front", 0);
  await sameKept(bench, "what was kept of every caller", 10);
  await granted(bench, 1, "platform-admin", accounts.owner);
  await lineOfPokemon(bench);
});

/** What was sent is judged before anything is read. */
export const misfits = withTcgdex(async (bench, tcgdex) => {
  const one = await pokemon(bench, "misfit");
  const before = await events(bench, "native", "catalog");
  const plain = { proposalId: one };
  for (const [name, given] of Object.entries<Row>({
    nothing: {},
    "no list": { proposals: {} },
    null: { proposals: null },
    "an empty list": { proposals: [] },
    "51 of them": { proposals: Array.from({ length: 51 }, (_, n) => ({ proposalId: `nobody ${n}` })) },
    "one twice": { proposals: [plain, plain] },
    "one twice, with blanks": { proposals: [plain, { proposalId: ` ${one}\n` }] },
    "more than it takes": { proposals: [plain], more: 1 },
  })) {
    await bench.compare.same(`${name} at the page`, 400, post(bench, given));
    const answers = await alike(bench, `${name} by an agent`, 200, asks(create, given, operator(bench)));
    bench.compare.note(`${name} by an agent`, wrong(answers) === null ? "is not refused" : null);
  }
  for (const body of ["{", "", "[]", "7", "null"])
    await bench.compare.same(`the body ${JSON.stringify(body)}`, 400, post(bench, body));
  for (const [name, odd] of Object.entries({
    null: null,
    "a text": one,
    "a list": [one],
    nothing: {},
    "no id": { proposalId: null },
    "a blank id": { proposalId: " \u00a0" },
    "a number": { proposalId: 7 },
    "a parent": { ...plain, parentScopeRecordId: null },
    "a name": { ...plain, name: "a" },
    "a day that is none": { ...plain, releaseDate: "2023-02-29" },
    "a short day": { ...plain, releaseDate: "2024-2-9" },
    "a year": { ...plain, releaseDate: 2024 },
    "a blank day": { ...plain, releaseDate: " " },
    "a blank code": { ...plain, officialSetCode: " " },
    "a code that is a number": { ...plain, officialSetCode: 7 },
  })) {
    const given = { proposals: [{ proposalId: "nobody" }, odd] };
    await bench.compare.same(`a proposal that is ${name} at the page`, 400, post(bench, given));
    const its = `a proposal that is ${name} by an agent`;
    const answers = await alike(bench, its, 200, asks(create, given, operator(bench)));
    bench.compare.note(its, wrong(answers) === null ? "is not refused" : null);
  }
  found(bench, "the events of misfits", await events(bench, "native", "catalog"), before);
  sameAsked(bench, "misfits", tcgdex, "front", 0);
  await sameKept(bench, "what was kept of misfits", 15);
});

/** What the caller says counts before what the proposal lacks, and TCGdex fills what is left. */
export const known = withTcgdex(async (bench, tcgdex) => {
  tcgdex.answer({
    "by-tcgdex": set("by-tcgdex"),
    "by-caller": set("by-caller"),
    "by-half": set("by-half"),
    "by-proposal": set("by-proposal"),
    "in-japanese": set("in-japanese"),
    "odd /1%": set("odd /1%", { abbreviation: { official: "ODD1" } }),
    "one-of-two": set("one-of-two"),
    "twice-seen": set("twice-seen"),
    " in-blanks ": set("in-blanks"),
    "in-blanks": set("in-blanks"),
  });
  const own = { releaseDate: " 2024-01-02 ", officialSetCode: " Own 1 " };
  const named = { release_date: "2023-03-31", official_set_code: "PROP 1" };
  const two = (first: string, second: string) => ({
    a: seen("one-of-two", { label: first }),
    b: seen("b2", { label: second }),
  });
  const first: readonly (string | Row)[] = [
    await pokemon(bench, "by-tcgdex"),
    { proposalId: await pokemon(bench, "by-caller"), ...own },
    { proposalId: await pokemon(bench, "by-half", { official_set_code: "HALF 1" }), releaseDate: null },
    await pokemon(bench, "by-proposal", named),
  ];
  await make(bench, tcgdex, "sets that are known", first, Array(4).fill("created"), { asked: 4 });
  const second = [
    await pokemon(bench, "in-japanese", {
      evidence: { a: seen("in-japanese", { languageCode: "JA" }) },
      language_editions: ["ja"],
    }),
    await pokemon(bench, "odd", { evidence: { a: seen("odd /1%", { languageCode: "" }) } }),
    await pokemon(bench, "one of two", { evidence: two("Proposed one of two", "Another") }),
    await pokemon(bench, "twice seen", {
      evidence: { a: seen("twice-seen"), b: seen("twice-seen", { unitKey: "b" }) },
    }),
    await pokemon(bench, "in blanks", { evidence: { a: seen(" in-blanks ") } }),
  ];
  await make(bench, tcgdex, "sets by other names", second, Array(5).fill("created"), { asked: 5 });

  const missing = code("attribute_missing");
  const third = [
    await pokemon(bench, "two unnamed", { evidence: two("One", "Another") }),
    await pokemon(bench, "two alike", { evidence: two("Proposed two alike", "Proposed two alike") }),
    await pokemon(bench, "of another provider", { evidence: { a: seen("a", { providerKey: "scrydex" }) } }),
    await pokemon(bench, "of nobody", {
      evidence: { a: 7, b: ["tcgdex"], c: { providerKey: "tcgdex", externalId: 7 } },
    }),
    await pokemon(bench, "a series", { scope_kind: "series", evidence: { a: seen("a-series") } }),
    {
      proposalId: await pokemon(bench, "filled", { evidence: {} }),
      releaseDate: "2024-01-03",
      officialSetCode: "Own 2",
    },
  ];
  const become = [missing, missing, missing, missing, "created", "created"];
  await make(bench, tcgdex, "sets that nobody is asked about", third, become, { asked: 0 });

  const again = Array(5).fill("already-created");
  await make(bench, tcgdex, "the same again", second, again, { asked: 0 });
  await make(bench, tcgdex, "the same again at the other host", second, again, { asked: 0, door: "back" });
  const once = {
    proposals: [{ proposalId: await pokemon(bench, "by-half-again", { evidence: { a: seen("by-half") } }) }],
  };
  const ask = asks(create, once, operator(bench));
  for (const door of doors) {
    const answers = await alike(bench, `one key at the ${door}`, 200, ask, door);
    found(bench, `one key at the ${door}`, outcomes(itemsOf(answers)).join(), "created");
  }
  sameAsked(bench, "one key twice", tcgdex, "front", 1);
  await bench.sync();
  await make(bench, tcgdex, "the same once it is shown", second, again, { asked: 0 });
});

/** TCGdex may say that a set was never printed, or something that is of no use, and the others are created. */
export const answered = withTcgdex(async (bench, tcgdex) => {
  const unavailable = code("provider_unavailable");
  const missing = code("attribute_missing");
  const cases: Readonly<Record<string, readonly [reply: Reply | undefined, becomes: string]>> = {
    "of-the-app": [set("of-the-app", { serie: { id: "tcgp" } }), code("never_printed")],
    "not-there": [undefined, code("set_not_listed")],
    "is-busy": [{ status: 503 }, unavailable],
    "too-often": [{ status: 429 }, unavailable],
    "no-answer": [{}, unavailable],
    "cut-off": [{ status: 200, text: '{"id":"cut-off"' }, unavailable],
    "is-null": [{ status: 200, text: "null" }, unavailable],
    another: [set("something-else"), unavailable],
    "without-id": [set("without-id", { id: null }), unavailable],
    "day-is-number": [set("day-is-number", { releaseDate: 2024 }), unavailable],
    "code-is-number": [set("code-is-number", { abbreviation: { official: 7 } }), unavailable],
    "without-day": [set("without-day", { releaseDate: null }), missing],
    "with-half-a-day": [set("with-half-a-day", { releaseDate: "2024-03" }), missing],
    "without-code": [set("without-code", { abbreviation: null }), missing],
    "with-blank-code": [set("with-blank-code", { abbreviation: { official: " " } }), missing],
    "without-series": [set("without-series", { serie: null }), "created"],
    "In-Capitals": [set("in-capitals"), "created"],
    "by-old-code": [set("by-old-code", { abbreviation: null, tcgOnline: " OLD 1 " }), "created"],
  };
  const replies = Object.entries(cases).flatMap(([name, [reply]]) => (reply ? [[name, reply] as const] : []));
  tcgdex.answer(Object.fromEntries(replies));
  const ids: string[] = [];
  for (const name of Object.keys(cases)) ids.push(await pokemon(bench, name));
  const become = Object.values(cases).map(([, becomes]) => becomes);
  for (const when of ["what TCGdex answers", "what it answers once more"])
    await make(
      bench,
      tcgdex,
      when,
      ids,
      become.map((one) => (one === "created" && when !== "what TCGdex answers" ? "already-created" : one)),
      {
        asked: when === "what TCGdex answers" ? ids.length : ids.length - 3,
      },
    );

  const manual = { officialSetCode: "STAFF", releaseDate: "2022-02-25" };
  const known = await pokemon(bench, "missing-known", { official_set_code: "KNOWN" });
  const original = "proposed-scope-missing-known";
  const mapping = mappingId(original, "tcgdex", unit);
  await tell(bench, `catalog.provider-scope-mapping-${mapping}`, [
    [
      "catalog.provider-scope-mapping.proposed",
      observed(original, unit, {
        providerKey: "tcgdex",
        mappingId: mapping,
        coordinates: { setId: "missing-known", language: { languageCode: "en" } },
        evidence: { label: "Other name", externalId: "missing-known" },
      }),
    ],
  ]);
  const manualItems = await make(
    bench,
    tcgdex,
    "both fields only replace a missing set",
    [
      { proposalId: await pokemon(bench, "missing-date"), officialSetCode: "M" },
      { proposalId: await pokemon(bench, "missing-both"), ...manual },
      { proposalId: ids[Object.keys(cases).indexOf("of-the-app")], ...manual },
      { proposalId: ids[Object.keys(cases).indexOf("is-busy")], ...manual },
      { proposalId: known, releaseDate: manual.releaseDate },
      await pokemon(bench, "missing-known-both", { official_set_code: "BOTH", release_date: manual.releaseDate }),
    ],
    [code("set_not_listed"), "created", code("never_printed"), unavailable, "created", "created"],
    { asked: 6 },
  );
  found(bench, "the missing set stays for review", manualItems[4]?.mappingsAccepted, 0);
  found(bench, "the missing set's other name", manualItems[4]?.otherNames?.join(), "Other name");

  const previous = "swsh9.5tg";
  const current = "swsh9tg";
  const label = "Brilliant Stars Trainer Gallery";
  const japanese = "拡張パック";
  const adv = await pokemon(bench, "adv", {
    name: japanese,
    language_editions: ["ja"],
    evidence: { a: seen("ADV1", { label: japanese, languageCode: "ja" }) },
  });
  tcgdex.answer({ [current]: set(current, { name: label }), PMCG1: set("PMCG1", { name: japanese }) });
  const gallery = await pokemon(bench, "gallery", { name: label, evidence: { a: seen(previous, { label }) } });
  const from = "proposed-scope-gallery";
  const source = mappingId(from, "tcgdex", unit);
  for (const side of sides) {
    const db = bench.databases.on(side, "catalog");
    for (const [id, language, day, name = label] of [
      [previous, "en", "2026-08-24"],
      [current, "en", "2026-11-14"],
      ["other", "ja", "2026-11-15"],
      ["ambiguous", "en", "2026-11-15"],
      ["ADV1", "ja", "2026-08-24", japanese],
      ["PMCG1", "ja", "2026-11-14", japanese],
    ] as const) {
      await insert(db, "catalog_provider_scope_observations", {
        provider_key: "tcgdex",
        unit_key: unit,
        scope_kind: "expansion",
        source_query_kind: "expansion",
        language_code: language,
        external_id: id,
        label: name,
        observation_hash: id,
        scan_id: id,
        scanned_at: day,
      });
    }
  }
  await make(bench, tcgdex, "two newer ids do not identify a replacement", [gallery], [code("set_not_listed")], {
    asked: 1,
  });
  await make(bench, tcgdex, "distinct Japanese sets share a name", [adv], [code("set_not_listed")], { asked: 1 });
  for (const side of sides)
    await bench.databases
      .on(side, "catalog")
      .query(
        "UPDATE catalog_provider_scope_observations SET scanned_at = '2026-08-24' WHERE provider_key = 'tcgdex' AND unit_key = $1 AND external_id = 'ambiguous'",
        [unit],
      );
  await tell(
    bench,
    `catalog.provider-scope-mapping-${source}`,
    [previous, current].map(
      (setId) =>
        [
          "catalog.provider-scope-mapping.proposed",
          observed(from, unit, {
            providerKey: "tcgdex",
            mappingId: source,
            coordinates: { setId, language: { languageCode: "en" } },
            evidence: { label, externalId: setId },
          }),
        ] as const,
    ),
  );
  // Fail just the first write after acceptance. A retry must use the stored choice, not ask again.
  await onBoth(
    bench,
    "ALTER TABLE event_store_events ADD CONSTRAINT stop_repoint CHECK (event_type <> 'catalog.provider-scope-mapping.proposed') NOT VALID",
  );
  try {
    await make(bench, tcgdex, "the renamed set stops before repointing", [gallery], [failed], { asked: 2 });
  } finally {
    await onBoth(bench, "ALTER TABLE event_store_events DROP CONSTRAINT stop_repoint");
  }
  for (const retry of [false, true]) {
    const [item] = await make(bench, tcgdex, `TCGdex renamed a set, retry=${retry}`, [gallery], ["already-created"], {
      asked: 0,
    });
    found(bench, "only the current mapping is accepted", item?.mappingsAccepted, 1);
  }
  for (const side of sides) {
    const stream = `catalog.provider-scope-mapping-${mappingId(recordOf(gallery), "tcgdex", unit)}`;
    const { rows } = await bench.databases.on(side, "catalog").query<{
      id: string;
    }>("SELECT payload->'coordinates'->>'setId' AS id FROM event_store_events WHERE stream_id = $1 AND event_type = 'catalog.provider-scope-mapping.proposed'", [stream]);
    found(bench, `the set id on ${side}`, rows.map((row) => row.id).join(), current);
  }
});

/** One that cannot be created does not keep the next from being created. */
export const refused = withTcgdex(async (bench, tcgdex) => {
  const whole = { evidence: {}, release_date: "2024-04-05" };
  const of = (name: string, setCode: string, more: Row = {}) =>
    pokemon(bench, name, { ...whole, official_set_code: setCode, ...more });
  const ended = await of("with an old history", "REF 1");
  const name = { defaultLocale: "en", values: { en: "Old" } };
  await tell(bench, historyOf(recordOf(ended)), [
    [
      "catalog.reference-record.created",
      {
        referenceRecordId: recordOf(ended),
        typeKey: "expansion",
        key: "ref-1-en",
        name,
        attributes: {},
        relationships: [],
      },
    ],
    ["catalog.reference-record.published", {}],
    ["catalog.reference-record.deprecated", {}],
  ]);
  const first = await of("taken first", "REF 2");
  const lined = (status: string) =>
    onBoth(
      bench,
      `UPDATE catalog_scope_records SET lifecycle_status = $1
        WHERE product_domain = 'one-piece' AND scope_kind = 'product-line'`,
      [status],
    );
  await lined("archived");
  await make(
    bench,
    tcgdex,
    "sets that are refused",
    [
      "nobody",
      await of("turned down", "REF 3", { review_status: "rejected" }),
      await of("somebody else's", "REF 4", { review_status: "accepted", accepted_scope_record_id: id("ref", 1_499) }),
      await of("a line", "REF 5", { scope_kind: "product-line" }),
      await of("of no line", "REF 6", { product_domain: "one-piece", scope_kind: "set" }),
      ended,
      { proposalId: await of("with a day", "REF 7"), releaseDate: "2024-04-06" },
      { proposalId: await of("with a code", "REF 8"), officialSetCode: "REF 9" },
      first,
      await of("taken again", "ref-2"),
      await of("with its name", "REF 10", { name: "Proposed taken first" }),
      await of("at last", "REF 11"),
    ],
    [
      code("not_found"),
      code("rejected"),
      code("accepted_elsewhere"),
      code("kind_not_creatable"),
      code("product_line_missing"),
      code("reference_history_conflict"),
      code("field_not_fillable"),
      code("field_not_fillable"),
      "created",
      code("candidates_exist"),
      code("candidates_exist"),
      "created",
    ],
    { asked: 0 },
  );
  await lined("active");
});

/** What a provider calls a set, as it was seen before the set was proposed or created. */
const calls = (bench: Bench, scopeRecordId: string, unitKey: string, setId: string, more: JsonObject = {}) =>
  tell(bench, `catalog.provider-scope-mapping-${mappingId(scopeRecordId, "zz", unitKey)}`, [
    [
      "catalog.provider-scope-mapping.proposed",
      observed(scopeRecordId, unitKey, { coordinates: { setId, language: { languageCode: "en" } }, ...more }),
    ],
  ]);

/** What providers call a new set is accepted with it, and what may be another set's waits for somebody. */
export const called = withTcgdex(async (bench, tcgdex) => {
  let count = 0;
  const of = (name: string, more: Row = {}) =>
    pokemon(bench, name, {
      evidence: {},
      release_date: "2024-05-06",
      official_set_code: `CALL ${(count += 1)}`,
      ...more,
    });
  const cases: Readonly<Record<string, readonly [accepted: number, waits: readonly string[], others: number]>> = {
    "called plainly": [1, [], 0],
    "called elsewhere": [0, ["mapped-by-someone-else"], 0],
    "called by its day": [0, ["matched-by-release-date"], 0],
    "called by two": [0, ["provider-names-differ"], 2],
    "called otherwise": [0, ["provider-set-differs"], 0],
    "called like another": [0, ["provider-set-used-elsewhere"], 0],
    "called by its own": [1, [], 1],
    "called already": [1, [], 0],
    "called in vain": [0, [], 0],
    "called in many ways": [2, ["matched-by-release-date"], 0],
  };
  const ids: string[] = [];
  for (const name of Object.keys(cases)) {
    const proposalId = await of(name);
    const from = `proposed-scope-${name}`;
    const onto = recordOf(proposalId);
    const label = `Proposed ${name}`;
    const ours = { canonicalScopeRecordProposalId: proposalId, repointedFromScopeRecordId: from, label };
    const say = (unitKey: string, setId: string, more?: JsonObject) => calls(bench, from, unitKey, setId, more);
    ids.push(proposalId);
    switch (name) {
      case "called by its day":
        await say(name, name, { evidence: { label, matchedBy: "release-date-proximity" } });
        break;
      case "called by two":
        await say(name, "one", { evidence: { label: "One" } });
        await say(name, "two", { evidence: { label: "Two" } });
        break;
      case "called by its own":
        await say(name, "other", { evidence: { label: "Other" } });
        await say(name, name, { evidence: { label } });
        break;
      case "called already":
        await say(name, name, { evidence: { label }, reviewStatus: "auto-accepted" });
        break;
      case "called in vain":
        await say(name, name, { evidence: { label }, reviewStatus: "rejected" });
        break;
      case "called in many ways":
        await say(`${name}, first`, name, { evidence: { label } });
        await say(`${name}, second`, name, { evidence: { label, matchedBy: "release-date-proximity" } });
        await say(`${name}, third`, name, { evidence: { label } });
        break;
      default:
        await say(name, name, { evidence: { label } });
    }
    if (name === "called elsewhere") await calls(bench, onto, name, name);
    if (name === "called otherwise") await calls(bench, onto, name, "a third", { evidence: ours });
    if (name === "called like another")
      await calls(bench, id("ref", 1_498), name, name, { reviewStatus: "auto-accepted" });
  }
  await bench.sync();
  const created = Array(ids.length).fill("created");
  const items = await make(bench, tcgdex, "what providers call them", ids, created, { asked: 0 });
  const became = (items: readonly One[], when: string) => {
    for (const [n, [name, [accepted, waits, others]]] of Object.entries(cases).entries()) {
      const one = items[n];
      const reasons = one?.mappingsNeedingReview?.map(({ reason }) => reason).join();
      found(bench, `${name} ${when}: accepted`, one?.mappingsAccepted, accepted);
      found(bench, `${name} ${when}: why it waits`, reasons, waits.join());
      found(bench, `${name} ${when}: other names`, one?.otherNames?.length, others);
    }
  };
  became(items, "at first");
  await bench.sync();
  const again = Array(ids.length).fill("already-created");
  became(await make(bench, tcgdex, "what providers call them, again", ids, again, { asked: 0 }), "again");

  // A provider without a name cannot be looked for, and it ends what is left.
  const nameless = await of("called by nobody", { evidence: { a: { providerKey: " ", unitKey: "a" } } });
  const become = ["created", failed, "not-started"];
  const left = [await of("before it"), nameless, await of("after it")];
  await make(bench, tcgdex, "a provider without a name", left, become, { asked: 0 });
  await sameKept(bench, "what was kept of what providers call them");
});

/** Nobody waits for TCGdex for long, and what it told in time is created. */
export const late = withTcgdex(async (bench, tcgdex) => {
  const slow = Array.from({ length: 11 }, (_, n) => `slow-${n}`);
  tcgdex.answer({
    ...Object.fromEntries(slow.map((setId) => [setId, { ...set(setId), after: 6_000 }])),
    slowest: { ...set("slowest"), after: 9_000 },
    quick: set("quick"),
  });
  const ids: string[] = [];
  for (const setId of slow) ids.push(await pokemon(bench, setId));
  const become = [...Array(10).fill("created"), "not-started"];
  await make(bench, tcgdex, "sets that it takes long to tell of", ids, become, { asked: 10 });
  const both = [await pokemon(bench, "slowest"), await pokemon(bench, "quick")];
  const given = [code("provider_unavailable"), "created"];
  await make(bench, tcgdex, "a set that it takes too long to tell of", both, given, { asked: 2 });
});

const onBoth = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "catalog").query(sql, [...values]);
};

/** One creates at a time, in either runtime. */
export const busy = withTcgdex(async (bench, tcgdex) => {
  const lease = "catalog-scope-creation";
  tcgdex.answer({ "has-to-wait": set("has-to-wait") });
  const waiting = { proposals: [{ proposalId: await pokemon(bench, "has-to-wait") }] };
  await onBoth(
    bench,
    "INSERT INTO catalog_sync_fanout_leases VALUES ($1, 'someone else', clock_timestamp() + interval '1 hour')",
    [lease],
  );
  await bench.compare.same("while somebody has the lease", 409, post(bench, waiting));
  const ask = asks(create, waiting, operator(bench));
  const words = code("creation_busy");
  expected(bench, "an agent while somebody has it", await alike(bench, "an agent meanwhile", 200, ask), words);
  sameAsked(bench, "while somebody has the lease", tcgdex, "front", 2);
  await onBoth(bench, "DELETE FROM catalog_sync_fanout_leases WHERE lease_key = $1", [lease]);
  for (const door of doors)
    expected(bench, `its key at the ${door}`, await alike(bench, `its key at the ${door}`, 200, ask, door), words);
  await make(bench, tcgdex, "once the lease is free", waiting.proposals, ["created"], { asked: 1 });
  await sameKeys(bench, "the keys of who waited", 1);
});

/** Someone else decides about a proposal, or about a name of it, while it is being created. */
export const overtaken = withTcgdex(async (bench, tcgdex) => {
  const more = { evidence: {}, release_date: "2024-06-07" };
  const held = (proposalId: string): Lock => [
    "SELECT FROM catalog_scope_record_proposals WHERE proposal_id = $1 FOR UPDATE",
    proposalId,
  ];
  // Nothing of a set is stored here before its acceptance is.
  const rejected = await pokemon(bench, "rejected meanwhile", { ...more, official_set_code: "OVER 1" });
  const its = "a set that is turned down meanwhile";
  const reject = "UPDATE catalog_scope_record_proposals SET review_status = 'rejected' WHERE proposal_id = $1";
  const before = await events(bench, "native", "catalog");
  const [native] = await whileHeld(
    bench,
    "native",
    held(rejected),
    [() => bench.compare.alone(its, "native", asking(bench, { proposalId: rejected }), "front", 200)],
    (client) => client.query(reject, [rejected]),
  );
  found(bench, its, outcomes(itemsOf({ native: native!, typescript: native! })).join(), code("rejected"));
  found(bench, `${its}: its events`, await events(bench, "native", "catalog"), before);
  await bench.databases.on("typescript", "catalog").query(reject, [rejected]);
  await align(bench, "catalog");

  const name = "renamed meanwhile";
  const renamed = await pokemon(bench, name, { ...more, official_set_code: "OVER 2" });
  const from = `proposed-scope-${name}`;
  await calls(bench, from, "cards", name, { evidence: { label: `Proposed ${name}` } });
  await bench.sync();
  const streamId = `catalog.provider-scope-mapping-${mappingId(from, "zz", "cards")}`;
  await inTurn(
    bench,
    "a set whose name is accepted meanwhile",
    heldStream(streamId),
    [["front", 200, asking(bench, { proposalId: renamed })]],
    undefined,
    (client, side) =>
      createPostgresEventStore({ pool: bench.databases.on(side, "catalog") }).appendToStreamInTransaction(client, {
        streamId,
        expectedVersion: "any",
        context,
        events: [
          {
            eventType: "catalog.provider-scope-mapping.proposed",
            payload: observed(from, "cards", {
              coordinates: { setId: name, language: { languageCode: "en" } },
              reviewStatus: "auto-accepted",
            }),
          },
        ],
      }),
  );
  sameAsked(bench, "sets decided about meanwhile", tcgdex, "front", 0);
});

/** What cannot be read or stored ends it, and says so. Sending the same again finishes the rest. */
export const failures = withTcgdex(async (bench, tcgdex) => {
  const without = async (table: string, run: () => Promise<unknown>) => {
    await onBoth(bench, `ALTER TABLE ${table} RENAME TO ${table}_away`);
    await run();
    await onBoth(bench, `ALTER TABLE ${table}_away RENAME TO ${table}`);
  };
  const names = ["fails-1", "fails-2"];
  tcgdex.answer(Object.fromEntries(names.map((name) => [name, set(name)])));
  const ids: string[] = [];
  for (const name of names) ids.push(await pokemon(bench, name));
  const given = { proposals: ids.map((proposalId) => ({ proposalId })) };

  for (const by of ["one", "the other"])
    await without("event_store_streams", () =>
      make(bench, tcgdex, `without the streams, by ${by}`, ids, [failed, "not-started"], { asked: 2 }),
    );
  const versions = "catalog_provider_integration_profile_versions";
  const nothing = Array(2).fill(code("provider_unavailable"));
  await without(versions, () => make(bench, tcgdex, "without the profiles", ids, nothing, { asked: 0 }));
  const { rows } = await bench.databases.on("typescript", "catalog").query<{
    key: string;
    version: string;
  }>(`SELECT profile_key AS key, profile_version AS version FROM ${versions} WHERE provider_key = 'tcgdex' AND active`);
  found(bench, "the versions in force", rows.length, 1);
  const force = (active: boolean) =>
    onBoth(
      bench,
      `UPDATE ${versions} SET active = $3 WHERE provider_key = 'tcgdex' AND profile_key = $1 AND profile_version = $2`,
      [rows[0]!.key, rows[0]!.version, active],
    );
  await force(false);
  await make(bench, tcgdex, "without a version in force", ids, nothing, { asked: 0 });
  await force(true);

  const ask = asks(create, given, operator(bench));
  await without("catalog_scope_record_proposals", async () => {
    await bench.compare.same("without the proposals", 500, post(bench, given));
    const answers = await alike(bench, "an agent without the proposals", 200, ask);
    expected(bench, "an agent without the proposals", answers, `${internal} ${unknown}`);
  });
  for (const door of doors) {
    const its = `the key of what failed, ${door}`;
    expected(bench, its, await alike(bench, its, 200, ask, door), inProgress);
  }
  await make(bench, tcgdex, "once all is back", ids, ["created", "created"], { asked: 2 });
  await sameKept(bench, "what was kept of failures", 4);
  await sameKeys(bench, "the keys of failures", 1);
});

/** Both sides anew, as they start with these settings. */
async function started(bench: Bench, tcgdex: Tcgdex, settings: Settings) {
  const before = Object.keys(settings).map((name) => [name, process.env[name]] as const);
  try {
    Object.assign(process.env, settings);
    await bench.admit();
  } finally {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
  await bench.restart({ ...settings, ...standIn(tcgdex) });
}

/** A setting stops what is asked of a provider, and never what needs none. */
export const stopped = withTcgdex(async (bench, tcgdex) => {
  tcgdex.answer({ "is-stopped": set("is-stopped") });
  const proposalId = await pokemon(bench, "is-stopped");
  let count = 0;
  for (const [name, settings] of Object.entries<Settings>({
    "no questions about options": { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "disabled" },
    "only what is kept": { CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "cache-only" },
    "no questions at all": { CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP: "tcgdex" },
    "no TCGdex": { CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "tcgdex" },
  })) {
    await started(bench, tcgdex, settings);
    const whole = { evidence: {}, release_date: "2024-07-08", official_set_code: `STOP ${(count += 1)}` };
    const ids = [proposalId, await pokemon(bench, `whole-${count}`, whole)];
    await make(bench, tcgdex, name, ids, [code("provider_stopped"), "created"], { asked: 0 });
  }
  await started(bench, tcgdex, { CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP: "scrydex" });
  await make(bench, tcgdex, "another provider stopped", [proposalId], ["created"], { asked: 1 });
  await bench.admit();
});

/** Where the host cannot do it by the same rules, the TypeScript API does it. */
export const leftAlone = withTcgdex(async (bench, tcgdex) => {
  const own = standIn(tcgdex);
  let count = 0;
  for (const [name, settings] of Object.entries<Settings>({
    "with a setting that says nothing": { ...own, CATALOG_INTEGRATION_PROVIDER_OPTION_QUERIES: "sometimes" },
    "with an address elsewhere": { NATIVE_TCGDEX_API_BASE_URL: "https://127.0.0.1:1" },
    "with its route left": { ...own, PLATFORM_API_NATIVE_EXCEPT: `POST /api/catalog${path}` },
    "without providers": { ...own, PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" },
  })) {
    await bench.restart(settings);
    const both: string[] = [];
    for (let n = 0; n < 2; n += 1)
      both.push(
        await pokemon(bench, `left-${(count += 1)}`, {
          evidence: {},
          release_date: "2024-08-09",
          official_set_code: `LEFT ${count}`,
        }),
      );
    const [atThePage, byAnAgent] = both;
    const relayed = { relayed: true };
    await bench.compare.same(`the page ${name}`, 200, asking(bench, { proposalId: atThePage }), relayed);
    const ask = asks(create, { proposals: [{ proposalId: byAnAgent }] }, operator(bench));
    const answers = await same(bench.compare, `an agent ${name}`, 200, ask, relayed);
    found(bench, `an agent ${name}`, outcomes(itemsOf(answers)).join(), "created");
  }
  sameAsked(bench, "what is left", tcgdex, "front", 0);
  await sameKept(bench, "what was kept of what is left", 4);
  await sameKeys(bench, "the keys of what is left", 4);
});

/** Both sides have stored the same, in every column. */
export async function stored(bench: Bench) {
  await bench.sync();
  const { compare, databases } = bench;
  for (const [name, sql] of Object.entries(tables))
    await compare.rows(name, (side) => databases.on(side, "catalog"), sql);
  await compare.rows(
    "what nobody gave back",
    (side) => databases.on(side, "catalog"),
    "SELECT to_jsonb(one)::text AS row FROM catalog_sync_fanout_leases one ORDER BY lease_key",
  );
}

/** However many ask at once for the same sets, each is created once. */
export const crowds = withTcgdex(async (bench, tcgdex) => {
  const names = ["crowd-1", "crowd-2", "crowd-3"];
  tcgdex.answer(Object.fromEntries(names.map((name) => [name, set(name)])));
  const ids: string[] = [];
  for (const name of names) ids.push(await pokemon(bench, name));
  const ask = asking(bench, ...ids.map((proposalId) => ({ proposalId })));
  const crowd = Array.from({ length: 8 }, () => ask);
  const answers = await atOnce(bench, "the same sets many times", [200, 409], crowd);
  found(
    bench,
    "whether anybody was answered",
    answers.some(({ status }) => status === 200),
    true,
  );
  for (const proposalId of ids) {
    const { rows } = await bench.databases.on("native", "catalog").query<{
      events: number;
    }>("SELECT count(*)::int AS events FROM event_store_events WHERE stream_id = $1", [historyOf(recordOf(proposalId))]);
    found(bench, `the events of ${proposalId}`, rows[0]!.events, 2);
  }
  await forget(bench);
});

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, isOperator) => {
    for (const [name, headers] of Object.entries(callers)) {
      const its = `the ${name} ${when}`;
      const may = isOperator && name !== "agent without operations" && name !== "agent that reads";
      const answers = await alike(bench, its, 200, asks(create, nothing, headers));
      bench.compare.note(its, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
    }
  });
  await forget(bench);
}

/** No log says what an operator wrote or what proves something. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, said] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted, "Own 1", "changed 1"])
      compare.note(name, said.includes(one) ? "holds what it must not" : null);
}
