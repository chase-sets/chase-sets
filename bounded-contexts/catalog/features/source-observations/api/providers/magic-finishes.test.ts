import { describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { ProviderScopeMappingRow } from "../../../provider-scope-mapping/read-model/queries";
import type { SourceObservationListRow } from "../../read-model/queries";
import { buildCatalogMergeCandidatesFromObservations } from "../promotion/catalog-merge-candidate-matcher";
import {
  requireCatalogProviderSourceObservation,
  type CatalogProviderSourceObservationInput,
} from "../promotion/provider-source-observation-normalizer";
import type { ProviderAdapter } from "../provider-adapters/provider-adapter";
import { magicCardFinishes } from "./magic-finishes";
import { createMtgjsonProviderAdapter, MTGJSON_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY } from "./mtgjson/adapter";
import { mtgjsonMtgCardReferenceSourceObservationMappingContract } from "./mtgjson/executable-mapping-contract";
import {
  createScryfallProviderAdapter,
  SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY,
  SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
} from "./scryfall/adapter";
import {
  scryfallMtgCardPrintSourceObservationMappingContract,
  scryfallMtgImageEvidenceSourceObservationMappingContract,
} from "./scryfall/executable-mapping-contract";

const scryfallId = "0000579f-7b35-4ed3-b44c-db2a538066fe";
const mtgjsonId = "13fd9d47-9aa7-5f7c-8f47-000000000157";

const scryfallCard = {
  object: "card",
  id: scryfallId,
  oracle_id: "44623693-51d6-49ad-8cd7-140505caf02f",
  name: "Fury Sliver",
  lang: "en",
  released_at: "2006-10-06",
  uri: `https://api.scryfall.com/cards/${scryfallId}`,
  layout: "normal",
  image_status: "highres_scan",
  image_uris: { normal: `https://cards.scryfall.io/normal/front/0/0/${scryfallId}.jpg` },
  set: "tsp",
  set_name: "Time Spiral",
  collector_number: "157",
  rarity: "uncommon",
  finishes: ["nonfoil", "foil"],
  tcgplayer_id: 14240,
};
const face = (side: string) => ({
  image_uris: { normal: `https://cards.scryfall.io/normal/${side}/0/0/${scryfallId}.jpg` },
});
const mtgjsonCard = {
  uuid: mtgjsonId,
  name: "Fury Sliver",
  number: "157",
  rarity: "uncommon",
  layout: "normal",
  type: "Creature - Sliver",
  identifiers: { scryfallId },
  finishes: ["foil", "nonfoil"],
};

const contracts = {
  [SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY]: scryfallMtgCardPrintSourceObservationMappingContract,
  [SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY]: scryfallMtgImageEvidenceSourceObservationMappingContract,
  [MTGJSON_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY]: mtgjsonMtgCardReferenceSourceObservationMappingContract,
};

/** Imports the set through the provider's adapter and mapping, checking that both name each record alike. */
async function observe(
  unitKey: string,
  card: Readonly<Record<string, unknown>>,
): Promise<readonly CatalogProviderSourceObservationInput[]> {
  const response = unitKey.startsWith("mtgjson")
    ? {
        meta: { date: "2026-06-05", version: "5.3.0+20260605" },
        data: { code: "TSP", name: "Time Spiral", releaseDate: "2006-10-06", cards: [{ ...mtgjsonCard, ...card }] },
      }
    : { object: "list", has_more: false, data: [{ ...scryfallCard, ...card }] };
  const fetch = vi.fn(async () => Response.json(response)) as typeof globalThis.fetch;
  const adapter: ProviderAdapter<unknown> = unitKey.startsWith("mtgjson")
    ? createMtgjsonProviderAdapter({ fetch })
    : createScryfallProviderAdapter({ fetch });
  const plan = await adapter.planImport({ unitKey, scopeKey: "set", values: { setCode: "TSP" } });
  const observations: CatalogProviderSourceObservationInput[] = [];
  for await (const envelope of adapter.fetchPayloads(plan)) {
    const observation = requireCatalogProviderSourceObservation({
      contract: contracts[unitKey]!,
      payload: envelope.payload as JsonValue,
      observedAt: "2026-12-23T00:00:00.000Z",
    });
    expect(observation.externalKey).toBe(envelope.externalKey);
    observations.push(observation);
  }
  return observations;
}

const summary = ({ observationId, externalKey, normalized }: CatalogProviderSourceObservationInput) => {
  const facts = normalized as {
    cardVariantKey: string;
    cardVariantLabel: string;
    externalCatalogItemReferences: readonly { providerKey: string; externalKey: string }[];
  };
  return {
    observationId,
    externalKey,
    variant: [facts.cardVariantKey, facts.cardVariantLabel],
    references: facts.externalCatalogItemReferences.map(
      (reference) => `${reference.providerKey}:${reference.externalKey}`,
    ),
  };
};

describe("Magic card finishes", () => {
  it("lists nonfoil first and records a card with no known finish once", () => {
    const keys = (listed: readonly string[] | undefined) =>
      magicCardFinishes(listed).map((finish) => finish?.key ?? "nonfoil");
    expect(keys(["foil", "etched", "nonfoil"])).toEqual(["nonfoil", "foil", "etched"]);
    expect(keys(["etched", "foil"])).toEqual(["foil", "etched"]);
    expect(keys(["foil"])).toEqual(["foil"]);
    for (const listed of [undefined, [], ["nonfoil"], ["glossy"]]) expect(keys(listed)).toEqual(["nonfoil"]);
  });

  it.each([
    ["ph", "|DEACc.", "Fury Sliver"],
    ["qya", " ", "Fury Sliver"],
    ["grc", "Σωκράτης", "Fury Sliver"],
    ["ja", "憤怒スリヴァー", "憤怒スリヴァー"],
    ["en", "Fury Sliver, the Reprint", "Fury Sliver, the Reprint"],
  ])("names a %s card printed as %s so that a collector can read it", async (lang, printedName, name) => {
    const observations = await observe(SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY, {
      lang,
      printed_name: printedName,
    });
    expect(observations.map(({ normalized }) => (normalized as { name: string }).name)).toEqual([name, name]);
  });
  it.each([
    ["its own", { card_faces: [{ name: "Fury" }, { name: "Sliver" }] }, scryfallCard.image_uris.normal],
    [
      "its front's",
      { image_uris: undefined, card_faces: [face("front"), face("back")] },
      face("front").image_uris.normal,
    ],
    ["no", { image_uris: undefined, card_faces: [{ name: "Fury" }, face("back")] }, undefined],
  ])("shows a two-sided card by %s picture", async (_, card, url) => {
    for (const unitKey of [SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY, SCRYFALL_MTG_IMAGE_EVIDENCE_UNIT_KEY]) {
      const observations = await observe(unitKey, card);
      const pictures = observations.map(({ normalized }) => (normalized as { imageUrls: readonly string[] }).imageUrls);
      expect(pictures).toEqual(observations.map(() => (url ? [url] : [])));
    }
  });
  it("records a card again when its printed name is set aside, and no other card", async () => {
    const hash = async (lang: string, printedName?: string) =>
      (await observe(SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY, { lang, printed_name: printedName }))[0]!
        .sourceRecordHash;
    expect(await hash("ph", "|DEACc.")).not.toBe(await hash("ph"));
    expect(await hash("ja", "憤怒スリヴァー")).toBe(await hash("ja"));
  });

  it("records a Scryfall card once per finish, telling a foil that shares the nonfoil's product apart", async () => {
    const observations = await observe(SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY, {
      finishes: ["nonfoil", "foil", "etched"],
      tcgplayer_etched_id: 250001,
    });
    expect(observations.map(summary)).toEqual([
      {
        observationId: `scryfall_card_en_${scryfallId}`,
        externalKey: `card:${scryfallId}`,
        variant: ["standard", "Nonfoil"],
        references: ["tcgplayer:product:14240"],
      },
      {
        observationId: `scryfall_card_en_${scryfallId}_foil`,
        externalKey: `card:${scryfallId}:foil`,
        variant: ["foil", "Foil"],
        references: ["tcgplayer:product:14240:foil"],
      },
      {
        observationId: `scryfall_card_en_${scryfallId}_etched`,
        externalKey: `card:${scryfallId}:etched`,
        variant: ["etched", "Etched Foil"],
        references: ["tcgplayer:product:250001"],
      },
    ]);
    expect(new Set(observations.map((observation) => observation.sourceRecordHash)).size).toBe(3);
  });

  it("keeps a nonfoil's source hash, so a card imported before finishes were split is not a new record", async () => {
    // Pinned from the mappings before finishes were split.
    const [scryfall] = await observe(SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY, {});
    expect(scryfall!.sourceRecordHash).toBe("bffe3e82b3b11f10968c5bb0cc757003fb8e7b289e7d7e7938cad9c4eca3e5de");
    const [mtgjson] = await observe(MTGJSON_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY, {});
    expect(mtgjson!.sourceRecordHash).toBe("94b2ca4a53433c34b1513bc0add310154fffa605ce2176ea8f807ca1ba3e0874");
  });

  it.each([
    ["a foil-only card", { finishes: ["foil"] }, [["foil", ["tcgplayer:product:14240"]]]],
    ["an etched-only card", { finishes: ["etched"] }, [["etched", ["tcgplayer:product:14240"]]]],
    [
      "an etched card TCGplayer lists separately",
      { finishes: ["etched"], tcgplayer_etched_id: 250001 },
      [["etched", ["tcgplayer:product:250001"]]],
    ],
    [
      "an etched print whose product is not known",
      { finishes: ["nonfoil", "etched"] },
      [
        ["standard", ["tcgplayer:product:14240"]],
        ["etched", []],
      ],
    ],
    ["a card TCGplayer does not list", { finishes: ["nonfoil"], tcgplayer_id: undefined }, [["standard", []]]],
  ])("references the right TCGplayer product for %s", async (_case, card, expected) => {
    const observations = await observe(SCRYFALL_MTG_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY, card);
    expect(observations.map(summary).map(({ variant, references }) => [variant[0], references])).toEqual(expected);
  });

  it("joins each finish's records from both providers into its own merge candidate", async () => {
    const byUnit = await Promise.all(
      Object.keys(contracts).map(async (unitKey) =>
        (await observe(unitKey, {})).map((observation) => ({ unitKey, observation })),
      ),
    );
    const members = byUnit.flat();
    expect(members).toHaveLength(6);
    const batch = buildCatalogMergeCandidatesFromObservations(
      members.map(({ observation }) => candidateRow(observation)),
      {
        addedAt: "2026-12-23T00:00:00.000Z",
        acceptedScopeMappings: Object.keys(contracts).map(scopeMapping),
        providerUnitKeyByObservationId: Object.fromEntries(
          members.map(({ unitKey, observation }) => [observation.observationId, unitKey]),
        ),
      },
    );
    expect(batch.exclusions).toEqual([]);
    expect(
      batch.candidates
        .map(({ snapshot }) => [
          snapshot.identity.variantKey,
          snapshot.membership.map((member) => member.externalKey).sort(),
          snapshot.conflicts,
        ])
        .sort(),
    ).toEqual([
      ["foil", [`card:${scryfallId}:foil`, `card:${mtgjsonId}:foil`, `image:${scryfallId}:foil`], []],
      ["standard", [`card:${scryfallId}`, `card:${mtgjsonId}`, `image:${scryfallId}`], []],
    ]);
  });
});

function candidateRow(observation: CatalogProviderSourceObservationInput): SourceObservationListRow {
  return {
    observation_id: observation.observationId,
    sync_run_id: "job_magic_sync",
    provider_key: observation.providerKey,
    external_key: observation.externalKey,
    source_url: observation.sourceUrl,
    language_code: observation.languageCode,
    source_record_hash: observation.sourceRecordHash,
    source_updated_at: observation.sourceUpdatedAt,
    observed_at: observation.observedAt,
    source_profile_key: observation.sourceProfileKey,
    source_profile_version: observation.sourceProfileVersion,
    source_mapping_fingerprint: observation.sourceMappingFingerprint,
    normalized: observation.normalized,
    status: "observed",
    status_reason: null,
    promoted_catalog_item_id: null,
    promoted_reference_record_id: null,
    promoted_at: null,
    promotion_profile_key: null,
    promotion_profile_version: null,
    promotion_plan_fingerprint: null,
    updated_at: observation.observedAt,
  };
}

function scopeMapping(unitKey: string): ProviderScopeMappingRow {
  return {
    mapping_id: `map_${unitKey}`,
    scope_record_id: "ref_time_spiral",
    provider_key: unitKey.split(":")[0]!,
    unit_key: unitKey,
    product_line_id: null,
    series_id: null,
    set_id: "tsp",
    set_name: "Time Spiral",
    language_coordinates: { languageCode: "en" },
    confidence: "exact",
    review_status: "accepted",
    provenance: {},
    evidence: {},
    last_actor: "usr_reviewer",
    last_reason: "verified",
    policy_version: "scope-mapping-v1",
    proposed_at: "2026-12-23T00:00:00.000Z",
    reviewed_at: "2026-12-23T00:00:00.000Z",
    updated_at: "2026-12-23T00:00:00.000Z",
  };
}
