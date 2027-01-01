import { createHash } from "node:crypto";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, type Bench } from "./bench";
import { id, insert } from "./callers";
import { changing, heldStream, inTurn, type Lock } from "./catalog-changes";
import { context, told } from "./catalog-decisions";
import { words } from "./catalog-fixtures";
import { scope } from "./catalog-queues";
import { sides } from "./databases";

type Row = Readonly<Record<string, unknown>>;
/** Whoever holds a lock. */
type Client = Parameters<NonNullable<Parameters<typeof inTurn>[5]>>[0];

const admin = "platform admin";
const proposals = "/provider-scope-discovery/canonical-scope-record-proposals";
const accepting = (proposalId: string) => `${proposals}/${encodeURIComponent(proposalId)}/accept`;
const record = (n: number) => id("ref", 1_200 + n);
const isPartOf = (referenceId: string) => ({ relationshipType: "part-of", referenceId });
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** The record a proposal becomes. */
export const recordOf = (proposalId: string) => `ref_${sha256(proposalId).slice(0, 26)}`;
export const historyOf = (recordId: string) => `catalog.reference-record-${recordId}`;
const line = { lorcana: record(1), magic: record(2) } as const;

/** The product line of Magic: a game has one, and another part of the spec may have made it. */
async function lineOfMagic({ databases }: Bench) {
  const { rows } = await databases.on("typescript", "catalog").query<{ id: string }>(
    `SELECT reference_record_id AS id FROM catalog_scope_records
      WHERE product_domain = 'magic' AND scope_kind = 'product-line'`,
  );
  return rows[0]?.id ?? null;
}

/** Sets that were proposed, on both sides alike. Each has a name and a code that no other has. */
let count = 0;
export async function propose({ databases }: Bench, name: string, more: Row = {}) {
  const n = (count += 1);
  const proposalId = `accept-${name}`;
  const row = {
    proposal_id: proposalId,
    scope_record_id: `proposed-scope-${name}`,
    product_domain: "lorcana",
    scope_kind: "set",
    name: `Proposed ${name}`,
    normalized_name: `proposed ${name}`,
    official_set_code: `AC${n}`,
    release_date: "2024-03-09",
    language_editions: ["en"],
    evidence: {},
    first_proposed_at: "2026-01-02T03:04:05.678Z",
    updated_at: "2026-01-02T03:04:05.678Z",
    ...more,
  };
  for (const side of sides) await insert(databases.on(side, "catalog"), "catalog_scope_record_proposals", row);
  return proposalId;
}

const acceptance = (bench: Bench) => {
  const change = changing(bench);
  return (name: string, status: number, proposalId: string, body: unknown, more: Parameters<typeof change>[4] = {}) =>
    change(`acceptance: ${name}`, status, ["POST", accepting(proposalId)], body, more);
};
const onto = (scopeRecordId: unknown) => ({ bind: { scopeRecordId } });

/** A proposed set turns out to be one that the Catalog has. */
export async function bound(bench: Bench) {
  const accept = acceptance(bench);
  const plain = await propose(bench, "plain");
  for (const body of [
    "{",
    "",
    "[]",
    "7",
    "null",
    {},
    { scopeRecordId: scope.odd },
    { bind: {} },
    { bind: null },
    { bind: [scope.odd] },
    { bind: scope.odd },
    onto(null),
    onto(" \n"),
    onto(7),
    { bind: { scopeRecordId: scope.odd, name: "a" } },
    { bind: { scopeRecordId: scope.odd }, create: {} },
    { create: null },
    { create: [] },
    { create: { releaseDate: "2023-02-29" } },
    { create: { releaseDate: "2024-2-9" } },
    { create: { releaseDate: 2024 } },
    { create: { officialSetCode: " " } },
    { create: { parentScopeRecordId: ["a"] } },
    { create: { name: "a" } },
    { create: {}, more: 1 },
  ])
    await accept(`the body ${JSON.stringify(body)}`, 400, plain, body);
  for (const body of [onto(scope.odd), { create: {} }])
    for (const proposalId of ["accept-missing", ` ${plain}`, plain.toUpperCase(), "%"])
      await accept(`of ${JSON.stringify(proposalId)}`, 404, proposalId, body);

  const rejected = await propose(bench, "rejected", { review_status: "rejected" });
  await accept("rejected, onto a set", 409, rejected, onto(scope.odd));
  await accept("rejected, onto a new one", 409, rejected, { create: {} });

  const japanese = await propose(bench, "japanese", {
    product_domain: "pokemon",
    scope_kind: "expansion",
    language_editions: ["ja"],
  });
  const english = await propose(bench, "english", {
    product_domain: "pokemon",
    scope_kind: "expansion",
    language_editions: [],
  });
  const of = async (domain: string, kind: string, more: Row = {}) =>
    propose(bench, `${domain} ${kind}`, { product_domain: domain, scope_kind: kind, ...more });
  const romance = await of("one-piece", "set");
  const legend = await of("yugioh", "series");
  for (const [name, proposalId, scopeRecordId] of [
    ["a set that is not there", plain, scope.missing],
    ["one that is archived", romance, scope.archived],
    ["one that is deprecated", legend, scope.deprecated],
    ["one that is paused", await of("magic", "set"), scope.settled],
    ["one of another game", plain, scope.set],
    ["one of another kind", japanese, scope.set],
    ["one of other languages", english, scope.linked],
  ] as const)
    await accept(`onto ${name}`, 422, proposalId, onto(scopeRecordId));

  await accept("onto a set", 200, plain, onto(` ${scope.odd}\n`));
  await accept("onto the same set again", 200, plain, onto(scope.odd));
  await accept("onto the same set at the other host", 200, plain, onto(scope.odd), { door: "back" });
  await accept("onto another set by now", 409, plain, onto(scope.set));
  await accept("onto a new one by now", 409, plain, { create: {} });
  await accept("onto one of its languages", 200, japanese, onto(scope.linked), { door: "back" });
  await accept("the same at the native host", 200, japanese, onto(scope.linked));
  await accept("without a language, onto an English one", 200, english, onto(scope.many));
  await accept("onto a draft", 200, await of("magic", "expansion"), onto(scope.bare));
  await bench.sync();
  await bench.compare.same("proposals after some were accepted", 200, bench.at(`${proposals}?limit=2000`, admin));
}

/** A proposed set that the Catalog does not have becomes a new one. */
export async function created(bench: Bench) {
  const { databases } = bench;
  const accept = acceptance(bench);
  const change = changing(bench);
  const author = (name: string, referenceRecordId: string, typeKey: string, key: string, more: Row = {}) =>
    change(`a record for acceptances: ${name}`, 201, ["POST", "/reference-records"], {
      referenceRecordId,
      typeKey,
      key,
      name: `For acceptances ${referenceRecordId.slice(-4)}`,
      ...more,
    });
  const publish = (referenceRecordId: string) =>
    change(`${referenceRecordId} published`, 200, ["POST", `/reference-records/${referenceRecordId}/publish`]);

  const first = await propose(bench, "first", { official_set_code: "First-1", name: "The First Chapter" });
  await accept("a game without a line", 409, first, { create: {} });
  await author("a line", line.lorcana, "product-line", "disney-lorcana");
  await accept("a line that is not shown yet", 409, first, { create: {} });
  await bench.sync();
  await accept("a line that is a draft", 409, first, { create: {} });
  await publish(line.lorcana);
  const found = await lineOfMagic(bench);
  const magicLine = found ?? line.magic;
  if (!found) await author("another line", magicLine, "product-line", "magic-the-gathering");
  await publish(magicLine);
  await bench.sync();
  const [series, foreign, draft] = [record(3), record(4), record(5)];
  await author("a series", series, "series", "chapters", { relationships: [isPartOf(line.lorcana)] });
  await author("a series of another game", foreign, "series", "blocks two", { relationships: [isPartOf(magicLine)] });
  await author("a series that is a draft", draft, "series", "later", { relationships: [isPartOf(line.lorcana)] });
  for (const one of [series, foreign]) await publish(one);
  await bench.sync();

  for (const kind of ["product-line", "expansion"])
    await accept(`one of the kind ${kind}`, 422, await propose(bench, `kind ${kind}`, { scope_kind: kind }), {
      create: {},
    });
  for (const [name, create] of [
    ["another date", { releaseDate: "2024-03-10" }],
    ["another code", { officialSetCode: "first-1" }],
    ["another date and another code", { releaseDate: "2024-03-10", officialSetCode: "a" }],
  ] as const)
    await accept(name, 422, first, { create });
  for (const [name, parentScopeRecordId] of [
    ["is not there", record(999)],
    ["is of another game", foreign],
    ["is a draft", draft],
    ["is a set", scope.odd],
  ] as const)
    await accept(`a parent that ${name}`, 422, first, { create: { parentScopeRecordId } });
  const bare = { release_date: null, official_set_code: null, language_editions: [] };
  for (const [missing, more] of [
    ["everything", bare],
    ["a code", { official_set_code: null }],
    ["a language", { language_editions: [] }],
  ] as const)
    await accept(`one without ${missing}`, 422, await propose(bench, `without ${missing}`, more), { create: {} });

  await accept("a new set", 200, first, {
    create: { parentScopeRecordId: ` ${series} `, releaseDate: "2024-03-09", officialSetCode: null },
  });
  await accept("the same new set again", 200, first, { create: { parentScopeRecordId: "nothing" } });
  await accept("the same at the other host", 200, first, { create: {} }, { door: "back" });
  await accept("the same as one the Catalog has", 200, first, onto(recordOf(first)));
  const third = await propose(bench, "third", { release_date: null, official_set_code: null });
  const filled = { create: { releaseDate: " 2024-05-01 ", officialSetCode: "Third 3" } };
  await accept("a new set with what was missing", 200, third, filled, { door: "back" });
  await accept("the same at the native host", 200, third, filled);

  // They are candidates before the read models show them, and once these do.
  for (const when of ["before it is shown", "when it is shown"]) {
    for (const [name, more] of [
      ["its code", { official_set_code: "FIRST 1" }],
      ["its name", { name: "the first: chapter!" }],
      [
        "its code from a provider",
        { evidence: { a: { externalId: "first-1" }, b: { externalId: 1 }, c: ["first-1"] } },
      ],
      ["its id", { evidence: { a: { externalId: recordOf(first) } } }],
      ["its name and another's code", { name: "The First Chapter", official_set_code: "third3" }],
    ] as const)
      await accept(`one with ${name}, ${when}`, 409, await propose(bench, `${name} ${when}`, more), { create: {} });
    if (when === "before it is shown") await bench.sync();
  }
  await accept(
    "one with its code in another language",
    200,
    await propose(bench, "in French", { official_set_code: "First-1", language_editions: ["fr", "de"] }),
    { create: {} },
  );
  await accept(
    "one with its name in another language",
    200,
    await propose(bench, "in German", { name: "The First Chapter", language_editions: ["de"] }),
    { create: {} },
  );

  const unnamed = "\u30ab\u30fc\u30c9";
  const aSeries = { scope_kind: "series", official_set_code: null, release_date: null };
  await accept("a series", 200, await propose(bench, "a series", { ...aSeries, name: "The  Illumineer's Quest" }), {
    create: {},
  });
  await accept("a series without a letter", 409, await propose(bench, "unnamed", { ...aSeries, name: unnamed }), {
    create: {},
  });
  await accept(
    "a set whose code has no letter",
    200,
    await propose(bench, "by its name", { official_set_code: unnamed, name: `${words} \u00c9toile` }),
    { create: {} },
  );

  // Who has the key the new one would get.
  const at = (parent: string) => ({ relationships: [isPartOf(parent)] });
  await author("a key of the same game", record(10), "set", "same-en", at(line.lorcana));
  await author("a key of another game", record(11), "set", "other-en", at(magicLine));
  await author("a key of no game", record(12), "expansion", "nobody-en");
  await author("one key of two", record(13), "set", "both-en", at(magicLine));
  await author("the other key of two", record(14), "set", "lorcana-both-en", at(line.lorcana));
  await author("a key of a series", record(15), "series", "apart-en", at(line.lorcana));
  await bench.sync();
  for (const [name, status, code] of [
    ["that a set of its game has", 409, "Same"],
    ["that a set of another game has", 200, "Other"],
    ["that a set of no game has", 409, "Nobody"],
    ["that is taken with its game too", 409, "Both"],
    ["that a series has", 200, "Apart"],
  ] as const) {
    const more = { official_set_code: code };
    await accept(`a key ${name}`, status, await propose(bench, `key ${code}`, more), { create: {} });
  }
  // A new set of another game has a key at once.
  const magic = { product_domain: "magic", official_set_code: "Shared New" };
  await accept("a new set of another game", 200, await propose(bench, "shared", magic), { create: {} });
  await accept(
    "the key of a new set of another game",
    200,
    await propose(bench, "shared too", { official_set_code: "shared-new" }),
    { create: {} },
  );

  // What an earlier try left.
  const left = async (name: string, own: JsonObject, after: readonly string[] = []) => {
    const proposalId = await propose(bench, name, { official_set_code: `Left ${name}` });
    const recordId = recordOf(proposalId);
    await told(bench, historyOf(recordId), [
      [
        "catalog.reference-record.created",
        {
          referenceRecordId: recordId,
          typeKey: "set",
          key: `left-${name}-en`,
          name: { defaultLocale: "en", values: { en: `Proposed ${name}` } },
          attributes: {},
          relationships: [isPartOf(line.lorcana)],
          ...own,
        },
      ],
      ...after.map((step) => [`catalog.reference-record.${step}`, {}] as const),
    ]);
    return proposalId;
  };
  for (const [name, status, own, after] of [
    ["draft", 200, {}, []],
    ["active", 200, {}, ["published"]],
    ["named", 200, { key: "lorcana-left-named-en" }, []],
    ["over", 409, {}, ["published", "deprecated"]],
    ["keyed", 409, { key: "other" }, []],
    ["typed", 409, { typeKey: "series" }, []],
    ["orphan", 409, { relationships: [] }, []],
    ["moved", 409, { relationships: [isPartOf(series)] }, []],
    ["strange", 409, { referenceRecordId: record(998) }, []],
    ["early", 409, {}, ["archived"]],
    ["twice", 409, {}, ["published", "published"]],
  ] as const)
    await accept(`one that an earlier try left ${name}`, status, await left(name, own, after), { create: {} });

  // The two hosts give out keys under one lease.
  const lease = "catalog-scope-creation";
  const onBoth = async (sql: string) => {
    for (const side of sides) await databases.on(side, "catalog").query(sql, [lease]);
  };
  const waiting = await propose(bench, "waiting");
  await onBoth(
    "INSERT INTO catalog_sync_fanout_leases VALUES ($1, 'someone else', clock_timestamp() + interval '1 hour')",
  );
  await accept("a new set while someone else has the lease", 409, waiting, { create: {} });
  await accept("one that is accepted while someone else has the lease", 409, first, { create: {} });
  await accept("onto a set while someone else has the lease", 200, first, onto(recordOf(first)));
  await onBoth("DELETE FROM catalog_sync_fanout_leases WHERE lease_key = $1");
  await accept("a new set once the lease is free", 200, waiting, { create: {} });
  await bench.sync();
  await bench.compare.same("proposals after some were created", 200, bench.at(`${proposals}?limit=2000`, admin));
  await bench.compare.same("sets after some were created", 200, bench.at("/scope-records?limit=100", admin));
}

/** A mapping that names none is not shown. */
const language = { languageCode: "en" };

export const mappingId = (scopeRecordId: string, providerKey: string, unitKey: string) =>
  sha256(JSON.stringify({ scopeRecordId, providerKey, unitKey }));

/** What providers call a proposed set goes to the one it was accepted onto. */
export async function repointed(bench: Bench) {
  const { compare, at } = bench;
  const accept = acceptance(bench);
  const change = changing(bench);
  const call = (name: string, body: Row) =>
    change(`a provider's name: ${name}`, 201, ["POST", "/provider-scope-mappings/propose"], body);
  const decide = (intent: string, mapping: string) =>
    change(`a provider's name: ${intent}`, 200, ["POST", "/provider-scope-mappings/commands"], {
      intent,
      mappingIds: [mapping],
      reason: "a",
    });
  const target = record(20);
  await change("a set to accept onto", 201, ["POST", "/reference-records"], {
    referenceRecordId: target,
    typeKey: "set",
    key: "onto",
    name: "Onto",
    relationships: [isPartOf((await lineOfMagic(bench)) ?? line.magic)],
  });
  // Units of providers that have a profile, which nothing else tells of.
  const [cards, prices] = ["scryfall:mtg:single-card:reference-data", "mtgjson:mtg:single-card:reference-data"];
  const proposalId = await propose(bench, "called", {
    product_domain: "magic",
    name: "Called",
    evidence: {
      a: { providerKey: "told", unitKey: "Evidence", externalId: "called" },
      b: { providerKey: "told", unitKey: "evidence" },
      c: { providerKey: "told", unitKey: 7 },
      d: ["told"],
      e: { providerKey: "\u00c5", unitKey: "no name" },
    },
  });
  const from = "proposed-scope-called";
  const coordinates = { setId: "called", setName: "Called", language };
  // An operator can't name one that is only proposed, so these are a provider's.
  const calls = async (providerKey: string, unitKey: string, more: JsonObject = {}, isAccepted = false) => {
    const its = mappingId(from, providerKey, unitKey);
    await told(bench, `catalog.provider-scope-mapping-${its}`, [
      [
        "catalog.provider-scope-mapping.proposed",
        observed(from, unitKey, { mappingId: its, providerKey, coordinates, ...more }),
      ],
      ...(isAccepted ? [accepted] : []),
    ]);
  };
  await change("a provider's name: one that is only proposed", 400, ["POST", "/provider-scope-mappings/propose"], {
    scopeRecordId: from,
    providerKey: "scryfall",
    unitKey: cards,
    coordinates,
    autoAccept: true,
  });
  await calls("scryfall", cards, { confidence: "exact" });
  await calls("mtgjson", prices, {}, true);
  await calls("told", "evidence");
  for (const unitKey of ["rejected", "revoked", "kept", "kept and decided", "ours", "ours, but over", "several"])
    await calls("zz", unitKey, {}, unitKey === "revoked");
  await decide("reject", mappingId(from, "zz", "rejected"));
  await decide("revoke", mappingId(from, "zz", "revoked"));
  await call("one the set has", { coordinates, scopeRecordId: target, providerKey: "zz", unitKey: "kept" });
  await call("one the set has and that is accepted", {
    coordinates,
    scopeRecordId: target,
    providerKey: "zz",
    unitKey: "kept and decided",
    autoAccept: true,
  });
  await calls("tcgplayer", "names", { coordinates: { setName: "Called", language } });

  const proposed = (scopeRecordId: string, unitKey: string, more: JsonObject) =>
    told(bench, `catalog.provider-scope-mapping-${mappingId(scopeRecordId, "zz", unitKey)}`, [
      ["catalog.provider-scope-mapping.proposed", observed(scopeRecordId, unitKey, more)],
    ]);
  const ours = { canonicalScopeRecordProposalId: proposalId, repointedFromScopeRecordId: from };
  await proposed(target, "ours", { evidence: ours });
  await proposed(target, "ours, but over", { evidence: ours, reviewStatus: "rejected" });
  // Two sets of a provider that share a proposal. The one with its name counts.
  for (const [setId, label] of [
    ["one", "Called"],
    ["two", "Called Otherwise"],
  ] as const)
    await proposed(from, "several", { coordinates: { setId }, evidence: { label, of: setId } });
  await bench.sync();
  // Not shown when it is accepted.
  await calls("\u00e5", "no name");

  await accept("what providers call it", 200, proposalId, onto(target));
  await compare.same("what providers call sets", 200, at("/provider-scope-mappings/inbox?limit=1000", admin));
  await accept("what providers call it, again", 200, proposalId, onto(target), { door: "back" });
  await calls("late", "late");
  await accept("what providers call it since", 200, proposalId, onto(target), { door: "back" });
  await bench.sync();
  await accept("what providers call it since, once it is shown", 200, proposalId, onto(target));

  const nameless = await propose(bench, "nameless", { evidence: { a: { providerKey: " ", unitKey: "a" } } });
  await accept("a provider without a name", 400, nameless, onto(scope.odd));
  await bench.sync();
  await compare.same("what providers call sets, after it all", 200, at("/provider-scope-mappings/inbox", admin));
}

const accepted: readonly [string, JsonObject] = [
  "catalog.provider-scope-mapping.accepted",
  { reviewStatus: "accepted", actor: "system", reason: null, policyVersion: "provider-scope-mapping-v1" },
];

export const observed = (scopeRecordId: string, unitKey: string, more: JsonObject): JsonObject => ({
  mappingId: mappingId(scopeRecordId, "zz", unitKey),
  scopeRecordId,
  providerKey: "zz",
  unitKey,
  coordinates: { setId: "called" },
  confidence: "high",
  reviewStatus: "proposed",
  provenance: { source: "parity", sourceId: " 1 ", sourceProfileKey: " Main ", sourceProfileVersion: "v1" },
  evidence: {},
  actor: "system",
  policyVersion: "provider-scope-mapping-v1",
  ...more,
});

/** Someone else decides about a proposal, or about a mapping of it, while it is being accepted. */
export async function overtaken(bench: Bench) {
  const { at, compare, databases } = bench;
  const ask = (proposalId: string, body: unknown = onto(scope.odd)) =>
    at(accepting(proposalId), admin, { method: "POST", body });
  const held = (proposalId: string): Lock => [
    "SELECT FROM catalog_scope_record_proposals WHERE proposal_id = $1 FOR UPDATE",
    proposalId,
  ];
  const review = (proposalId: string, status: string, scopeRecordId: string | null) => (client: Client) =>
    client.query(
      `UPDATE catalog_scope_record_proposals SET review_status = $2, accepted_scope_record_id = $3
        WHERE proposal_id = $1`,
      [proposalId, status, scopeRecordId],
    );
  for (const [name, status, reviewed, scopeRecordId] of [
    ["rejected meanwhile", 409, "rejected", null],
    ["accepted elsewhere meanwhile", 409, "accepted", scope.set],
    ["accepted alike meanwhile", 200, "accepted", scope.odd],
  ] as const) {
    const proposalId = await propose(bench, name);
    const asks = [["front", status, ask(proposalId)]] as const;
    await inTurn(bench, name, held(proposalId), asks, undefined, review(proposalId, reviewed, scopeRecordId));
  }
  const both = await propose(bench, "by two");
  await inTurn(bench, "accepted by two", held(both), [
    ["back", 200, ask(both)],
    ["front", 200, ask(both)],
  ]);

  const called = await propose(bench, "overtaken");
  const from = "proposed-scope-overtaken";
  const streamId = `catalog.provider-scope-mapping-${mappingId(from, "zz", "cards")}`;
  const coordinates = { setId: "called", language };
  await told(bench, streamId, [["catalog.provider-scope-mapping.proposed", observed(from, "cards", { coordinates })]]);
  await bench.sync();
  // The first look at it is too old by the time it is retired. The second finds what the first did.
  await inTurn(
    bench,
    "a name that is accepted meanwhile",
    heldStream(streamId),
    [["front", 200, ask(called)]],
    undefined,
    (client, side) =>
      createPostgresEventStore({ pool: databases.on(side, "catalog") }).appendToStreamInTransaction(client, {
        streamId,
        expectedVersion: "any",
        context,
        events: [
          {
            eventType: "catalog.provider-scope-mapping.proposed",
            payload: observed(from, "cards", { coordinates, reviewStatus: "auto-accepted" }),
          },
        ],
      }),
  );

  // Many create one set at once, half at either host.
  const raced = await propose(bench, "raced");
  const asks = Array.from({ length: 8 }, () => ask(raced, { create: {} }));
  await atOnce(bench, "one new set many times", [200], asks);
  const { rows } = await databases.on("native", "catalog").query<{
    events: number;
  }>("SELECT count(*)::int AS events FROM event_store_events WHERE stream_id = $1", [historyOf(recordOf(raced))]);
  compare.note("events of one new set", rows[0]!.events === 2 ? null : `are ${rows[0]!.events}`);
  await compare.alone("the new set on the other side", "typescript", asks[0]!, "front", 200);
  await compare.same("the new set at last", 200, asks[0]!);
}
