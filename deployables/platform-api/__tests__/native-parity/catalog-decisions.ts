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
    autoAccept: 0,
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
    autoAccept: "false",
    reason: ` ${words} `,
  });
  await propose("proposed and accepted again", 201, { ...about, unitKey: "accepted", autoAccept: true });
  await propose("accepted, proposed with less", 201, { ...about, unitKey: "accepted", confidence: "candidate" });
  await propose("accepted for no text", 201, { ...about, unitKey: "for a number", autoAccept: {}, reason: 7 });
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
  await told(bench, `catalog.provider-scope-mapping-${read}`, [
    [
      "catalog.provider-scope-mapping.proposed",
      {
        mappingId: read,
        scopeRecordId: scope.set,
        providerKey: "tcgdex",
        unitKey: "read",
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

  await decide("rejected", 200, { intent: "reject", mappingIds: [one, 7, one, nothing], reason: ` ${words}` });
  await decide("rejected again", 200, { intent: "reject", mappingIds: [one], reason: "again" });
  await decide("rejected, revoked", 400, { intent: "revoke", mappingIds: [one], reason: "a" });
  await propose("rejected, proposed again", 201, { ...about, confidence: "high" });
  await decide("rejected, accepted after all", 200, { intent: "accept", mappingIds: [one] });
  await decide("accepted again", 200, { intent: "accept", mappingIds: [one, surely, read], reason: "again" });
  await decide("accepted, rejected", 400, { intent: "reject", mappingIds: [one], reason: "a" });
  // The one before the one that is refused stays revoked.
  await decide("one of two that can be revoked", 400, { intent: "revoke", mappingIds: [one, nothing], reason: "a" });
  await decide("revoked again", 200, { intent: "revoke", mappingIds: [one, read], reason: "b" });
  await decide("revoked, rejected", 400, { intent: "reject", mappingIds: [one], reason: "a" });
  await propose("revoked, proposed and accepted", 201, { ...about, autoAccept: 1, reason: "\n" }, { door: "back" });
  await decide("revoked at the native host", 200, { intent: "revoke", mappingIds: [one], reason: "c" });
  await propose("revoked, proposed and accepted at the native host", 201, { ...about, autoAccept: 1 });
  await bench.sync();
  await compare.same("mappings: after it all", 200, at("/provider-scope-mappings/inbox", "platform admin"));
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
