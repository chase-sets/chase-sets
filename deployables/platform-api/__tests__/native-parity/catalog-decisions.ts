import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { bothAtOnce, changing } from "./catalog-changes";
import { item, referenceRecord, words } from "./catalog-fixtures";
import { scope } from "./catalog-queues";
import { sides } from "./databases";

export const context = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;

/** Histories that the TypeScript wrote, on both sides alike. */
export async function told(
  { databases }: Bench,
  streamId: string,
  events: readonly (readonly [eventType: string, payload: JsonObject])[],
) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "catalog") }).appendToStream({
      streamId,
      expectedVersion: "any",
      context,
      events: events.map(([eventType, payload]) => ({ eventType, payload })),
    });
}

/** What native refuses with 400, and TypeScript fails over with 500. */
export async function unreadable({ compare, at }: Bench, name: string, path: string, body: unknown) {
  const ask = at(path, "platform admin", { method: "POST", body });
  await compare.alone(name, "typescript", ask, "front", 500);
  await compare.alone(name, "native", ask, "front", 400);
}

const alias = (n: number | string) => `decide-${n}`;
const policyVersion = "alias-source-governance-v1";

/** A name of an item, or of a reference record, and the review status it was proposed with. */
async function named(bench: Bench, n: number | string, status: string | null, more: Record<string, unknown> = {}) {
  const row = {
    alias_hash: alias(n),
    target_kind: "catalog-item",
    target_id: item.kept,
    target_key: "title",
    alias_text: `Told ${n}`,
    normalized_alias_text: `told ${n}`,
    alias_language_code: "en",
    source_language_code: "ja",
    alias_type: "official-equivalent",
    confidence: "exact",
    provider_key: "tcgdex",
    observation_id: `obs_decide_${n}`,
    source_category: "curated-operator-mapping",
    source_profile_key: "cards",
    source_profile_version: "v1",
    mapping_fingerprint: "f",
    evidence: {},
    first_observed_at: "2026-01-02T03:04:05.678Z",
    updated_at: "2026-01-02T03:04:05.678Z",
    ...more,
  };
  for (const side of sides)
    await insert(bench.databases.on(side, "catalog"), "catalog_source_observation_alias_candidates", row);
  if (status === null) return;
  await told(bench, `catalog.alias-${alias(n)}`, [
    [
      "catalog.alias.proposed",
      {
        aliasHash: row.alias_hash,
        target: { kind: row.target_kind, targetId: row.target_id, targetKey: row.target_key },
        aliasText: row.alias_text,
        normalizedAliasText: row.normalized_alias_text,
        aliasLanguageCode: row.alias_language_code,
        sourceLanguageCode: row.source_language_code,
        aliasType: row.alias_type,
        confidence: row.confidence,
        reviewStatus: status,
        provenance: {
          providerKey: row.provider_key,
          observationId: row.observation_id,
          sourceCategory: row.source_category,
          sourceProfileKey: row.source_profile_key,
          sourceProfileVersion: row.source_profile_version,
          mappingFingerprint: row.mapping_fingerprint,
        },
        evidence: {},
        actor: "system",
        policyVersion,
      } as JsonObject,
    ],
  ]);
}

/** What an operator decides about other names. */
export async function names(bench: Bench) {
  const { compare, at } = bench;
  const change = changing(bench);
  const path = "/alias-review/commands";
  const decide = (name: string, status: number, body: unknown, more = {}) =>
    change(`names: ${name}`, status, ["POST", path], body, more);
  const of = (...ns: readonly (number | string)[]) => ns.map(alias).join(",");
  for (const n of [1, 2, 3, 4]) await named(bench, n, "pending");
  await named(bench, 5, "auto-accepted");
  await named(bench, 6, "pending", { source_category: "machine-translation" });
  await named(bench, 7, "pending", {
    target_kind: "reference-record",
    target_id: referenceRecord.active,
    target_key: "set",
    alias_type: "set-equivalent",
  });
  await named(bench, "of nothing", null, { target_id: null });
  await named(bench, "of an empty one", null, { target_id: "" });
  await named(bench, "untold", null);
  await named(bench, "unknown", "pending", { source_category: "a-guess" });
  await bench.sync();

  for (const body of ["{", "", "[]", "7", '"a"']) await decide(`the body ${JSON.stringify(body)}`, 400, body);
  for (const intent of [undefined, null, "", "Accept", "defer", 1, {}, ["accept", "accept"]])
    await decide(`to ${JSON.stringify(intent)}`, 400, { intent, aliasHashes: of(1), reason: "a" });
  for (const aliasHashes of [undefined, null, "", " , ", 1, [alias(1)], {}])
    await decide(`of ${JSON.stringify(aliasHashes)}`, 400, { intent: "accept", aliasHashes });
  for (const reason of [undefined, null, "", " \n\ufeff", []])
    for (const intent of ["reject", "revoke"])
      await decide(`to ${intent} for ${JSON.stringify(reason)}`, 400, { intent, aliasHashes: of(1), reason });
  await decide("to reject only eligible ones", 400, { intent: "reject", aliasHashes: of(1), eligibleOnly: true });
  await decide("one that is not there", 400, { intent: "accept", aliasHashes: of(1, "missing") });
  await decide("one of nothing", 400, { intent: "accept", aliasHashes: of(1, "of nothing") });
  await decide("one of an empty id", 400, { intent: "accept", aliasHashes: of("of an empty one", 1) });
  await decide("one that nobody proposed", 400, { intent: "accept", aliasHashes: of("untold", 1) });
  await decide("one that waits, revoked", 400, { intent: "revoke", aliasHashes: of(1), reason: "a" });
  await unreadable(bench, "names: a body that is null", path, "null");
  await unreadable(bench, "names: an intent that is no text", path, { intent: { toString: 1 }, aliasHashes: of(1) });
  await unreadable(bench, "names: a reason that is no text", path, {
    intent: "accept",
    aliasHashes: of(1),
    reason: [{ toString: 1 }],
  });

  await decide("two accepted, one named twice", 200, {
    intent: " accept ",
    aliasHashes: ` ${of(1, 7)},,${of(1)}`,
    reason: ` ${words} `,
  });
  await decide("accepted again", 200, { intent: "accept", aliasHashes: of(1), reason: "other" });
  await decide("accepted again at the other host", 200, { intent: "accept", aliasHashes: of(1) }, { door: "back" });
  await decide("accepted without a reason", 200, { intent: "accept", aliasHashes: of(2), eligibleOnly: "true" });
  await decide("one that was taken at once", 200, { intent: "accept", aliasHashes: of(5) });
  await decide("rejected for a number", 200, { intent: "reject", aliasHashes: of(3), reason: 7 });
  await decide("rejected again", 200, { intent: "reject", aliasHashes: of(3), reason: "again" });
  await decide("rejected, revoked", 400, { intent: "revoke", aliasHashes: of(3), reason: "a" });
  await decide("rejected, accepted after all", 200, { intent: "accept", aliasHashes: of(3) });
  await decide("accepted, rejected after all", 200, { intent: ["reject"], aliasHashes: of(3), reason: ["a", "b"] });
  await decide("revoked", 200, { intent: "revoke", aliasHashes: of(1, 5), reason: "a" });
  await decide("revoked again", 200, { intent: "revoke", aliasHashes: of(1), reason: "b" });
  await decide("revoked, accepted after all", 200, { intent: "accept", aliasHashes: of(5) }, { door: "back" });
  await decide("revoked at the native host", 200, { intent: "revoke", aliasHashes: of(5), reason: "c" });
  // Those before the one that is refused stay decided about.
  await decide("one of two that can be revoked", 400, { intent: "revoke", aliasHashes: of(2, 4), reason: "a" });
  await decide("of a source nobody knows", 200, { intent: "accept", aliasHashes: of("unknown") });
  await decide("that source, only if eligible", 500, {
    intent: "accept",
    aliasHashes: of("unknown"),
    eligibleOnly: true,
  });
  await bench.sync();
  await decide("only what is eligible", 200, {
    intent: "accept",
    aliasHashes: of(4, 6, 1, 2),
    eligibleOnly: true,
    reason: "",
  });
  await decide("only what is eligible, which nothing is", 200, {
    intent: "accept",
    aliasHashes: of(6),
    eligibleOnly: true,
  });
  await bench.sync();
  for (const side of sides)
    await bench.databases
      .on(side, "catalog")
      .query("DELETE FROM catalog_source_observation_alias_candidates WHERE source_category = 'a-guess'");
  await compare.same("names: after it all", 200, at("/alias-review?limit=1000", "platform admin"));
}

/** A provider's own mapping of a set, which needed nobody's yes. */
const acceptedAtOnce = (bench: Bench, mappingId: string, providerKey: string, unitKey: string, more: JsonObject = {}) =>
  told(bench, `catalog.provider-scope-mapping-${mappingId}`, [
    [
      "catalog.provider-scope-mapping.proposed",
      {
        mappingId,
        scopeRecordId: scope.set,
        providerKey,
        unitKey,
        coordinates: {
          productLineId: null,
          seriesId: null,
          setId: "base1",
          setName: "Base",
          language: {
            languageCode: null,
            providerLanguageCode: null,
            providerLanguageId: null,
            providerLocale: null,
            providerLanguageName: null,
          },
          ...more,
        },
        confidence: "manual",
        reviewStatus: "auto-accepted",
        provenance: {
          source: "operator-manual-mapping",
          sourceId: null,
          sourceProfileKey: null,
          sourceProfileVersion: null,
          mappingFingerprint: null,
        },
        evidence: { score: 1 },
        actor: "system",
        policyVersion: "provider-scope-mapping-v1",
      },
    ],
  ]);

/** What an operator decides about what a provider calls a set, and what they propose themselves. */
export async function mappings(bench: Bench) {
  const { compare, at } = bench;
  const change = changing(bench);
  const [commands, proposals] = ["/provider-scope-mappings/commands", "/provider-scope-mappings/propose"];
  const decide = (name: string, status: number, body: unknown, more = {}) =>
    change(`mappings: ${name}`, status, ["POST", commands], body, more);
  const about = {
    scopeRecordId: scope.set,
    providerKey: "tcgdex",
    unitKey: "decided",
    coordinates: { setId: "base1", setName: "Base" },
  };
  const propose = async (name: string, status: number, body: unknown, more = {}) => {
    const answers = await change(`mappings: ${name}`, status, ["POST", proposals], body, more);
    return status === 201 ? answers.typescript.json<{ mappingId: string }>().mappingId : "";
  };

  for (const body of ["{", "", "[]", "7", "{}"]) await propose(`the body ${JSON.stringify(body)}`, 400, body);
  for (const name of ["scopeRecordId", "providerKey", "unitKey"])
    for (const value of [undefined, null, "", " \t", []])
      await propose(`${name} is ${JSON.stringify(value)}`, 400, { ...about, [name]: value });
  for (const coordinates of [
    undefined,
    null,
    [],
    "setId",
    {},
    { setId: " ", setName: 7, seriesId: null },
    { other: "a" },
  ])
    await propose(`coordinates are ${JSON.stringify(coordinates)}`, 400, { ...about, coordinates });
  const none = { ...about, coordinates: {}, disposition: "no-equivalent" };
  for (const dispositionReason of [undefined, null, " ", 7])
    await propose(`none, for ${JSON.stringify(dispositionReason)}`, 400, { ...none, dispositionReason });
  await propose("none, and yet one", 400, { ...none, coordinates: about.coordinates, dispositionReason: "a" });
  await propose("a reason without a disposition", 400, { ...about, disposition: "none", dispositionReason: "a" });
  for (const autoAccept of [0, 1, "", "false", "true", {}, []])
    await propose(`accepted where it says ${JSON.stringify(autoAccept)}`, 400, { ...about, autoAccept });
  for (const scopeRecordId of ["proposed-scope-any", " proposed-scope-any "])
    for (const autoAccept of [false, true])
      await propose("of a set that is only proposed", 400, { ...about, scopeRecordId, autoAccept });
  await unreadable(bench, "mappings: a proposal that is null", proposals, "null");
  await unreadable(bench, "mappings: a unit that is no text", proposals, { ...about, unitKey: { toString: 1 } });

  const one = await propose("one proposed", 201, about);
  await propose("proposed again", 201, about);
  await propose("proposed again, written otherwise", 201, {
    ...about,
    scopeRecordId: [`${scope.set}\n`],
    providerKey: " TCGdex ",
    unitKey: "DECIDED",
    coordinates: { setName: " Base ", setId: "base1 ", seriesId: "" },
    confidence: "sure",
    autoAccept: null,
  });
  await propose("proposed again at the other host", 201, about, { door: "back" });
  await propose("proposed with more", 201, {
    ...about,
    coordinates: { ...about.coordinates, productLineId: "3", seriesId: " base ", language: { languageCode: "ja" } },
    confidence: "exact",
  });
  const surely = await propose("one proposed and accepted", 201, {
    ...about,
    unitKey: "accepted",
    confidence: "high",
    autoAccept: true,
    reason: ` ${words} `,
  });
  await propose("proposed and accepted again", 201, { ...about, unitKey: "accepted", autoAccept: true });
  await propose("accepted, proposed with less", 201, { ...about, unitKey: "accepted", confidence: "candidate" });
  await propose("accepted for no text", 201, { ...about, unitKey: "for a number", autoAccept: true, reason: 7 });
  const nothing = await propose("none, for a reason", 201, { ...none, unitKey: "none", dispositionReason: " None \n" });
  await propose("none, for the same reason", 201, { ...none, unitKey: "none", dispositionReason: "None" });
  await propose("none, for another reason", 201, { ...none, unitKey: "none", dispositionReason: "Never" });
  await propose("of a card game provider", 201, {
    ...about,
    providerKey: "TCGplayer",
    unitKey: "\u0130 \u03a3\u03a3",
    coordinates: { setName: " Base Set " },
  });
  // Another kind of event than a proposal, from a provider that was read.
  const read = await propose("one more", 201, { ...about, unitKey: "read" });
  await acceptedAtOnce(bench, read, "tcgdex", "read");
  await propose("one that was accepted at once", 201, { ...about, unitKey: "read" });

  for (const body of ["{", "", "[]", "7"]) await decide(`the body ${JSON.stringify(body)}`, 400, body);
  for (const intent of [undefined, null, "", "ACCEPT", 1])
    await decide(`to ${JSON.stringify(intent)}`, 400, { intent, mappingIds: [one], reason: "a" });
  for (const mappingIds of [undefined, null, [], one, { 0: one }, [" ", 7, null, [one]]])
    await decide(`of ${JSON.stringify(mappingIds)}`, 400, { intent: "accept", mappingIds });
  for (const intent of ["reject", "revoke"])
    await decide(`to ${intent} for nothing`, 400, { intent, mappingIds: [one], reason: " " });
  await decide("one that nobody proposed", 400, { intent: "accept", mappingIds: ["missing"] });
  await decide("one with a blank before it", 400, { intent: "accept", mappingIds: [` ${one}`] });
  await decide("one that waits, revoked", 400, { intent: "revoke", mappingIds: [one], reason: "a" });
  await decide("a body that is null", 400, "null");
  for (const intent of ["accept", "reject", { toString: 1 }])
    await decide(`to ${JSON.stringify(intent)} for no text`, 400, {
      intent,
      mappingIds: [one],
      reason: { toString: 1 },
    });
  await decide("none, for no text", 400, { intent: "accept", mappingIds: [], reason: { toString: 1 } });
  const isWaiting = (waitingOnly: unknown, intent = "accept") => ({ intent, mappingIds: [one], waitingOnly });
  for (const waitingOnly of [null, 0, "", "true", {}, []])
    await decide(`those that wait, ${JSON.stringify(waitingOnly)}`, 400, isWaiting(waitingOnly));
  await decide("those that wait, for nothing", 400, isWaiting(7, "reject"));
  await decide("those that wait, of none", 400, { ...isWaiting(7), mappingIds: [] });

  await decide("rejected", 200, { intent: "reject", mappingIds: [one, 7, one, nothing], reason: ` ${words}` });
  await decide("rejected again", 200, { intent: "reject", mappingIds: [one], reason: "again" });
  const left = async (name: string, mappingIds: readonly string[], expected: readonly string[], door = {}) => {
    const body = { intent: "accept", mappingIds, waitingOnly: true, reason: "a" };
    const { native } = await decide(name, 200, body, door);
    const told = native.json<{ applied: readonly { reviewStatus: string }[] }>().applied;
    const got = told.map((each) => each.reviewStatus).join(" ");
    compare.note(`mappings: ${name}`, got === expected.join(" ") ? null : `are ${got}`);
  };
  await left("rejected, not waiting", [one, nothing], ["rejected", "rejected"]);
  await left("rejected, not waiting, at the other host", [one], ["rejected"], { door: "back" });
  await decide("rejected, revoked", 400, { intent: "revoke", mappingIds: [one], reason: "a" });
  await propose("rejected, proposed again", 201, { ...about, confidence: "high" });
  await decide("rejected, accepted after all", 200, { intent: "accept", mappingIds: [one] });
  await decide("accepted again", 200, { intent: "accept", mappingIds: [one, surely, read], reason: "again" });
  await decide("accepted, rejected", 400, { intent: "reject", mappingIds: [one], reason: "a" });
  // The one before the one that is refused stays revoked.
  await decide("one of two that can be revoked", 400, { intent: "revoke", mappingIds: [one, nothing], reason: "a" });
  await decide("revoked again", 200, { intent: "revoke", mappingIds: [one, read], reason: "b" });
  await decide("revoked, rejected", 400, { intent: "reject", mappingIds: [one], reason: "a" });
  const waits = await propose("one that waits", 201, { ...about, unitKey: "waits" });
  await left(
    "those that wait, of four",
    [one, waits, surely, nothing],
    ["revoked", "accepted", "accepted", "rejected"],
  );
  await left("one that nobody rejected", [waits], ["accepted"]);
  await decide("revoked where it waits", 200, { ...isWaiting(true, "revoke"), mappingIds: [waits], reason: "a" });
  await decide("revoked, accepted where it need not wait", 200, { ...isWaiting(false), mappingIds: [waits] });
  await propose("revoked, proposed and accepted", 201, { ...about, autoAccept: true, reason: "\n" }, { door: "back" });
  await decide("revoked at the native host", 200, { intent: "revoke", mappingIds: [one], reason: "c" });
  await propose("revoked, proposed and accepted at the native host", 201, { ...about, autoAccept: true });
  await bench.sync();
  await compare.same("mappings: after it all", 200, at("/provider-scope-mappings/inbox", "platform admin"));
}

/** An operator corrects a mapping that was decided about, and is told of the items it was used for. */
export async function corrections(bench: Bench) {
  const change = changing(bench);
  const databases = sides.map((side) => bench.databases.on(side, "catalog"));
  const providerKey = "counted";
  const card = (n: number, applied_catalog_item_id: string, status = "promoted") => ({
    candidate_id: `mcd_counted_${n}`,
    scope_record_id: n === 5 ? scope.odd : scope.set,
    identity_fingerprint: `counted ${n}`,
    status,
    identity_json: {},
    promotion_intent: "create-catalog-item",
    applied_catalog_item_id,
  });
  const cards = [
    card(1, item.kept),
    card(2, item.kept),
    card(3, item.plain),
    card(4, item.held, "ready"),
    card(5, item.held),
  ];
  // Of the set, two items have an id of the provider. One of them has two.
  const ids = [
    [providerKey, "1", item.kept],
    [providerKey, "2", item.kept],
    [providerKey, "3", item.plain],
    [providerKey, "4", item.held],
    ["counted too", "5", item.held],
  ] as const;
  for (const db of databases) {
    for (const row of cards) await insert(db, "catalog_merge_candidates", row);
    for (const [provider_key, external_key, catalog_item_id] of ids)
      await insert(db, "catalog_external_catalog_item_references", { provider_key, external_key, catalog_item_id });
  }

  type Told = Readonly<{ mappingId: string; changed: boolean; replaced: boolean; itemsWithProductId: number }>;
  const about = { scopeRecordId: scope.set, providerKey, unitKey: "corrected" };
  /** What is sent, and the events it adds: none where nothing changes, null where it is refused. */
  const says = async (name: string, added: number | null, sent: Record<string, unknown>, isNew = false) => {
    const path = ["POST", "/provider-scope-mappings/propose"] as const;
    const its = `a correction: ${name}`;
    const answers = await change(its, added === null ? 400 : 201, path, { ...about, ...sent });
    if (added === null) return "";
    const told = answers.native.json<Told>();
    // To accept the one that is there adds one event and replaces nothing.
    const isReplaced = !isNew && (added === 2 || (added === 1 && !sent.autoAccept));
    const expected = [added > 0, isReplaced, isReplaced ? 2 : 0];
    const got = [told.changed, told.replaced, told.itemsWithProductId];
    bench.compare.note(its, JSON.stringify(got) === JSON.stringify(expected) ? null : `tells ${JSON.stringify(got)}`);
    return told.mappingId;
  };
  const decide = (intent: string, mappingIds: readonly string[]) =>
    change(`a correction: ${intent}`, 200, ["POST", "/provider-scope-mappings/commands"], {
      intent,
      mappingIds,
      reason: "a",
    });
  const now = { autoAccept: true };
  const first = { setId: "base1", setName: "Base" };
  const second = { setId: "base2", setName: "Base 2" };

  const one = await says("a first one", 1, { coordinates: first }, true);
  await acceptedAtOnce(bench, one, providerKey, about.unitKey, {
    productLineId: "3",
    seriesId: "base",
    language: {
      languageCode: "ja",
      providerLanguageCode: "JP",
      providerLanguageId: "7",
      providerLocale: null,
      providerLanguageName: "Japanese",
    },
  });
  await says("the same", 0, { coordinates: first });
  await says("the same, accepted", 0, { coordinates: first, ...now });
  await says("another, which nobody accepts", null, { coordinates: second });
  for (const coordinates of [{ setName: "Base" }, { setId: "base1" }, { setId: "base1", seriesId: "other" }])
    await says(`half of it, ${JSON.stringify(coordinates)}`, null, { coordinates, ...now });
  await says("another", 2, { coordinates: second, ...now, reason: ` ${words} ` });
  await says("another, again", 0, { coordinates: second, ...now });
  await says("only another id", 2, { coordinates: { setId: "base3" }, ...now });
  await says("only its id", 0, { coordinates: { setId: "base3" }, ...now });
  await says("only another name", 2, { coordinates: { setName: "Base 4" }, ...now });
  await says("another series", 2, { coordinates: { setName: "Base 4", seriesId: "other" }, ...now });
  await says("the name of that series", 0, { coordinates: { setName: "Base 4" }, ...now });
  await says("another product line", 2, { coordinates: { setName: "Base 4", productLineId: "4" }, ...now });
  const none = { coordinates: {}, disposition: "no-equivalent", dispositionReason: "None" };
  await says("none, which nobody accepts", null, none);
  await says("none", 2, { ...none, ...now });
  await says("none, again", 0, none);
  await says("none, for another reason", 2, { ...none, dispositionReason: "Never", ...now });
  await says("one after all", 2, { coordinates: first, ...now });

  await decide("revoke", [one]);
  await says("revoked, the same", 1, { coordinates: first });
  await says("revoked, the same, again", 0, { coordinates: first });
  await decide("reject", [one]);
  await says("rejected, half of it", null, { coordinates: { setId: "base1" } });
  await says("rejected, another", 1, { coordinates: second });
  await says("one that waits, accepted", 1, { coordinates: second, ...now });
  await decide("revoke", [one]);
  await says("revoked, the same, accepted", 1, { coordinates: second, ...now });
  await decide("revoke", [one]);
  await says("revoked, another, accepted", 2, { coordinates: first, ...now });
  await says("one that waits", 1, { unitKey: "waits", coordinates: first }, true);
  await says("one that waits, another", 1, { unitKey: "waits", coordinates: { setId: "base2" } });
  await says("one that waits, another, accepted", 2, { unitKey: "waits", coordinates: { setId: "base3" }, ...now });
  await says("accepted at once", 2, { unitKey: "at once", coordinates: first, ...now }, true);

  await bench.sync();
  const inbox = bench.at("/provider-scope-mappings/inbox?limit=1000", "platform admin");
  await bench.compare.same("corrections: after it all", 200, inbox);
  for (const db of databases) {
    await db.query("DELETE FROM catalog_merge_candidates WHERE candidate_id LIKE 'mcd\\_counted\\_%'");
    await db.query("DELETE FROM catalog_external_catalog_item_references WHERE provider_key LIKE 'counted%'");
  }
}

/** Two callers decide about one thing at once. */
export async function overtaken(bench: Bench) {
  await named(bench, 20, "pending");
  const body = { intent: "reject", aliasHashes: alias(20), reason: "a" };
  await bothAtOnce(
    bench,
    `catalog.alias-${alias(20)}`,
    bench.at("/alias-review/commands", "platform admin", { method: "POST", body }),
  );
}
