import { describe, expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { EVENT_STORE_MAX_PAYLOAD_BYTES } from "@chase-sets/event-core-postgres";
import type { JsonValue } from "@chase-sets/primitives/json";

import type { ProviderScopeMappingRow } from "../../../../provider-scope-mapping/read-model/queries";
import { decideSourceObservation, initialSourceObservationState } from "../../../domain/domain";
import { SOURCE_OBSERVATION_INLINE_EVENT_TARGET_BYTES } from "../../../domain/source-observation-payload-chunks";
import type { SourceObservationListRow } from "../../../read-model/queries";
import { buildCatalogMergeCandidatesFromObservations } from "../../promotion/catalog-merge-candidate-matcher";
import {
  CatalogProviderSourceObservationNormalizationError,
  normalizeCatalogProviderSourceObservation,
  requireCatalogProviderSourceObservation,
  type CatalogProviderSourceObservationInput,
} from "../../promotion/provider-source-observation-normalizer";
import { approvedPromotionImageUrls } from "../../seeding/product-asset-normalization";
import { YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY } from "./adapter";
import {
  ygoprodeckCentralTypeAdditions,
  ygoprodeckYugiohCardReferenceProviderProfile,
  ygoprodeckYugiohCardReferenceSourceObservationMappingContract,
  ygoprodeckYugiohSetReferenceProviderProfile,
  ygoprodeckYugiohSetReferenceSourceObservationMappingContract,
} from "../../ygoprodeck-executable-mapping-contract";

describe("YGOPRODeck executable mapping contract", () => {
  it("exports Yu-Gi-Oh card and set contract identities for the generic importer surface", () => {
    expect(ygoprodeckYugiohCardReferenceSourceObservationMappingContract).toMatchObject({
      providerKey: "ygoprodeck",
      profileKey: "yugioh-card-print-reference-data",
      profileVersion: "2026.12.23",
      ingestionUnitIdentity: {
        unitKey: "ygoprodeck:yugioh:single-card:reference-data",
        productDomain: "yugioh",
        productForm: "single-card",
        ingestionPurpose: "reference-data",
      },
      normalizedObservation: {
        outputKind: "yugioh-card-print",
      },
      fixtures: {
        fixtureRoot:
          "bounded-contexts/catalog/features/source-observations/api/__fixtures__/ygoprodeck-yugioh-card-print",
        liveProviderCallsAllowed: false,
      },
    });
    expect(ygoprodeckYugiohSetReferenceSourceObservationMappingContract).toMatchObject({
      providerKey: "ygoprodeck",
      profileKey: "yugioh-set-reference-data",
      ingestionUnitIdentity: {
        unitKey: "ygoprodeck:yugioh:set:reference-data",
        productDomain: "yugioh",
        productForm: "set",
        ingestionPurpose: "reference-data",
      },
      normalizedObservation: {
        outputKind: "yugioh-set-reference",
      },
    });
  });

  it("declares profile-driven set and card option queries without image hotlink outputs", () => {
    expect(ygoprodeckYugiohCardReferenceProviderProfile).toMatchObject({
      providerKey: "ygoprodeck",
      capabilities: [
        "provider-option-query",
        "source-observation-import",
        "catalog-item-promotion",
        "external-reference-extraction",
      ],
      supportedScopes: ["set-name", "product/card"],
      optionQueries: [
        expect.objectContaining({ queryKind: "sets", operation: "ygoprodeck-list-sets" }),
        expect.objectContaining({ queryKind: "cards", operation: "ygoprodeck-list-cards" }),
      ],
      connector: {
        kind: "ygoprodeck-json",
        throttling: {
          providerLimit: "20-requests-per-second",
          cacheProviderDataLocally: true,
          cacheImagesLocally: true,
        },
        excludedEvidence: ["price", "seller", "inventory", "image-hotlink"],
      },
    });
    expect(ygoprodeckYugiohCardReferenceProviderProfile.optionQueries[1]?.output).not.toHaveProperty("imageUrlPath");
    expect(ygoprodeckYugiohSetReferenceProviderProfile).toMatchObject({
      providerKey: "ygoprodeck",
      displayName: "YGOPRODeck Set Reference",
      capabilities: ["source-observation-import", "reference-data-promotion"],
      normalizedObservationMapping: { kind: "yugioh-set-reference" },
      optionQueries: [],
    });
  });

  it("keeps price fields and the provider's unmatched pictures out of normalized facts and hash material", () => {
    const mappedCatalogMaterial = JSON.stringify([
      ygoprodeckYugiohCardReferenceSourceObservationMappingContract.normalizedObservation,
      ygoprodeckYugiohSetReferenceSourceObservationMappingContract.normalizedObservation,
    ]);

    expect(mappedCatalogMaterial).not.toMatch(/card_prices|set_price|tcgplayer_price|cardmarket_price/i);
    expect(mappedCatalogMaterial).not.toMatch(/image_url|image_url_small|image_url_cropped/i);
  });

  it("records the print's picture, and counts a new picture as a change", () => {
    const card = {
      id: 46986414,
      name: "Dark Magician",
      prints: [{ set_name: "Starter Deck: Yugi", set_code: "SDY-006", set_rarity: "Ultra Rare" }],
    };
    const imageUrls = ["https://images.ygoprodeck.com/images/cards/46986414.jpg"];
    const pictured = normalizeCard({ ...card, imageUrls });
    const plain = normalizeCard(card);

    expect(pictured.normalized).toMatchObject({ imageUrls });
    expect(plain.normalized).toMatchObject({ imageUrls: [] });
    expect(pictured.observationId).toBe(plain.observationId);
    expect(pictured.sourceRecordHash).not.toBe(plain.sourceRecordHash);
    expect(approvedPromotionImageUrls({ normalized: pictured.normalized, providerKey: "ygoprodeck" })).toEqual(
      imageUrls,
    );
  });

  it("resolves every Yu-Gi-Oh product-line rule to the seeded canonical record", () => {
    for (const profile of [ygoprodeckYugiohCardReferenceProviderProfile, ygoprodeckYugiohSetReferenceProviderProfile]) {
      const productLineRule = profile.referenceHierarchyMapping.referenceRecords.find(
        (rule) => rule.ruleKey === "yugioh-product-line",
      );
      expect(productLineRule).toMatchObject({
        typeKey: "product-line",
        recordId: {
          kind: "static",
          referenceRecordId: catalogSeedIds.referenceRecords.productLines.yuGiOhOfficialCardGame,
        },
        key: { kind: "static", value: "yu-gi-oh-official-card-game" },
      });
      expect(productLineRule?.recordId.kind).not.toBe("provider");
      expect(productLineRule?.key).not.toMatchObject({ value: "yu-gi-oh" });
    }
  });

  it("documents the exact central type additions needed before active registry/profile wiring", () => {
    expect(ygoprodeckCentralTypeAdditions).toEqual({
      productDomain: "Add 'yugioh' to CatalogProviderIngestionUnitProductDomain.",
      normalizedObservation:
        "Add 'yugioh-card-print' and 'yugioh-set-reference' to CatalogProviderNormalizedObservationContract.outputKind and CatalogProviderIntegrationProfile.normalizedObservationMapping.kind.",
      optionQueryOperation:
        "Add 'ygoprodeck-list-sets' and 'ygoprodeck-list-cards' to CatalogProviderOptionQueryOperation and route them through ProviderAdapter.listOptions transports.",
      duplicatePrevention:
        "Add a Yu-Gi-Oh deterministic duplicate-prevention rule or reuse a generic collectible-card field-match rule before promotion activation.",
    });
  });

  it("keeps each card print in its own merge candidate so a large set stays under the event cap", () => {
    const setName = "Glorious Victors";
    const rows = Array.from({ length: 120 }, (_, index) => {
      const printCode = `GLAS-EN${String(index + 1).padStart(3, "0")}`;
      return candidateRow(
        normalizeCard({
          id: 10_000_000 + index,
          name: `Glorious Card ${index + 1}`,
          prints: [{ set_name: setName, set_code: printCode, set_rarity: "Common", set_rarity_code: "(C)" }],
        }),
      );
    });

    const batch = buildCatalogMergeCandidatesFromObservations(rows, {
      addedAt: "2026-12-16T00:00:00.000Z",
      acceptedScopeMappings: [scopeMapping(setName)],
      providerUnitKeyByObservationId: Object.fromEntries(
        rows.map((row) => [row.observation_id, YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY]),
      ),
    });

    expect(batch.exclusions).toEqual([]);
    expect(batch.candidates).toHaveLength(rows.length);
    for (const candidate of batch.candidates) {
      expect(candidate.snapshot.membership).toHaveLength(1);
      expect(candidate.snapshot.conflicts).toEqual([]);
      expect(Buffer.byteLength(JSON.stringify(candidate.snapshot), "utf8")).toBeLessThan(
        SOURCE_OBSERVATION_INLINE_EVENT_TARGET_BYTES,
      );
    }
    const first = batch.candidates.find((candidate) => candidate.snapshot.identity.collectorNumber === "GLAS-EN001");
    expect(first?.snapshot.proposedCatalogItemFacts).toMatchObject({
      name: "Glorious Card 1",
      collectorNumber: "GLAS-EN001",
    });
  });

  it("makes each rarity of a card number its own merge candidate", () => {
    const setName = "Justice Hunters";
    const rows = ["Starlight Rare", "Super Rare"].map((set_rarity) =>
      candidateRow(
        normalizeCard({
          id: 46986414,
          name: "Dark Magician",
          prints: [{ set_name: setName, set_code: "JUSH-EN040", set_rarity, set_rarity_code: "" }],
        }),
      ),
    );

    const batch = buildCatalogMergeCandidatesFromObservations(rows, {
      addedAt: "2026-12-23T00:00:00.000Z",
      acceptedScopeMappings: [scopeMapping(setName)],
      providerUnitKeyByObservationId: Object.fromEntries(
        rows.map((row) => [row.observation_id, YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY]),
      ),
    });

    expect(new Set(rows.map((row) => row.observation_id)).size).toBe(2);
    expect(batch.exclusions).toEqual([]);
    expect(
      batch.candidates.map(({ snapshot }) => [
        snapshot.identity.collectorNumber,
        snapshot.identity.variantKey,
        snapshot.membership.length,
        snapshot.conflicts.length,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["JUSH-EN040", "starlight-rare", 1, 0],
        ["JUSH-EN040", "super-rare", 1, 0],
      ]),
    );
    expect(batch.candidates).toHaveLength(2);
  });

  it("records a print the provider lists without a rarity", () => {
    const observation = normalizeCard({
      id: 26585784,
      name: "K9-EW Special Release Experiment",
      prints: [{ set_name: "Justice Hunters", set_code: "JUSH-EN041" }],
    });

    expect(observation.externalKey).toBe("card:26585784:JUSH-EN041:justice-hunters:unlisted");
    expect(observation.normalized).not.toHaveProperty("rarity");
    expect(observation.normalized).not.toHaveProperty("cardVariantKey");
  });

  it("identifies a print by its number, set and rarity without changing its source hash", () => {
    const observation = normalizeCard({
      id: 46986414,
      name: "Dark Magician",
      prints: [
        { set_name: "Starter Deck: Yugi", set_code: "SDY-006", set_rarity: "Ultra Rare", set_rarity_code: "(UR)" },
      ],
    });

    expect(observation.observationId).toBe("ygoprodeck_yugioh_card_46986414_SDY-006_starter-deck-yugi_ultra-rare");
    expect(observation.externalKey).toBe("card:46986414:SDY-006:starter-deck-yugi:ultra-rare");
    // Pinned before the print code joined the normalized facts; hash material is unchanged.
    expect(observation.sourceRecordHash).toBe(DARK_MAGICIAN_SDY_006_SOURCE_RECORD_HASH);
    expect(observation.normalized).toMatchObject({
      cardNumber: "SDY-006",
      setCode: "sdy-006",
      mergeIdentity: { collectorNumber: "SDY-006", setCode: "sdy-006" },
    });
  });

  it.each(["", "   "])(
    "refuses a print with a blank print code (%j) before it can join any merge candidate",
    (setCode) => {
      const cards = Array.from({ length: 120 }, (_, index) =>
        cardPayload({
          id: 30_000_000 + index,
          name: `Blank Code Card ${index + 1}`,
          prints: [{ set_name: "Blank Code Set", set_code: setCode, set_rarity: "Common", set_rarity_code: "(C)" }],
        }),
      );

      for (const payload of cards) {
        const result = normalizeCatalogProviderSourceObservation({
          contract: ygoprodeckYugiohCardReferenceSourceObservationMappingContract,
          payload,
          observedAt: "2026-12-16T00:00:00.000Z",
        });
        expect(result.observation).toBeNull();
        expect(result.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "transform-type-mismatch",
            path: "normalizedObservation.fields.cardNumber",
          }),
        );
      }
      const refusal = (() => {
        try {
          requireCatalogProviderSourceObservation({
            contract: ygoprodeckYugiohCardReferenceSourceObservationMappingContract,
            payload: cards[0]!,
            observedAt: "2026-12-16T00:00:00.000Z",
          });
        } catch (error) {
          return error;
        }
        return null;
      })();
      expect(refusal).toBeInstanceOf(CatalogProviderSourceObservationNormalizationError);
      expect(refusal).toMatchObject({
        providerKey: "ygoprodeck",
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ path: "normalizedObservation.fields.cardNumber" }),
        ]),
      });
    },
  );

  it("records a heavily reprinted card whose payload exceeds the event cap as bounded events", () => {
    const prints = Array.from({ length: 600 }, (_, index) => ({
      set_name: `Reprint Collection ${index + 1}`,
      set_code: `RPC${index + 1}-EN001`,
      set_rarity: "Secret Rare",
      set_rarity_code: "(ScR)",
    }));
    const observation = normalizeCard({
      id: 55144522,
      name: "Pot of Greed",
      prints,
      desc: "Draw 2 cards. ".repeat(200),
    });
    expect(Buffer.byteLength(JSON.stringify(observation.sourcePayload), "utf8")).toBeGreaterThan(
      EVENT_STORE_MAX_PAYLOAD_BYTES,
    );

    const events = decideSourceObservation(initialSourceObservationState, {
      type: "RecordSourceObservation",
      ...observation,
    });

    expect(events.length).toBeGreaterThan(1);
    for (const event of events) {
      expect(Buffer.byteLength(JSON.stringify(event.data), "utf8")).toBeLessThanOrEqual(EVENT_STORE_MAX_PAYLOAD_BYTES);
    }
  });
});

const DARK_MAGICIAN_SDY_006_SOURCE_RECORD_HASH = "c79d1e759b151440c7cb1184c75df55a1a62acf9fe66ed369f76bfdc71d329b3";

type CardPrint = Readonly<{ set_name: string; set_code: string; set_rarity?: string; set_rarity_code?: string }>;

function normalizeCard(input: {
  id: number;
  name: string;
  prints: readonly CardPrint[];
  desc?: string;
  imageUrls?: readonly string[];
}): CatalogProviderSourceObservationInput {
  return requireCatalogProviderSourceObservation({
    contract: ygoprodeckYugiohCardReferenceSourceObservationMappingContract,
    payload: cardPayload(input),
    observedAt: "2026-12-16T00:00:00.000Z",
  });
}

function cardPayload(input: {
  id: number;
  name: string;
  prints: readonly CardPrint[];
  desc?: string;
  imageUrls?: readonly string[];
}): JsonValue {
  const selectedPrint = input.prints[0]!;
  return {
    kind: "single-card",
    card: {
      id: input.id,
      name: input.name,
      type: "Normal Monster",
      frameType: "normal",
      desc: input.desc ?? "Card text.",
      race: "Spellcaster",
      attribute: "DARK",
      card_sets: input.prints,
      card_images: [{ id: input.id, image_url: `https://images.ygoprodeck.com/images/cards/${input.id}.jpg` }],
    },
    selectedPrint,
    ...(input.imageUrls ? { imageUrls: input.imageUrls } : {}),
    sourceUrl: `https://db.ygoprodeck.com/api/v7/cardinfo.php?cardset=${encodeURIComponent(selectedPrint.set_name)}`,
  } satisfies JsonValue;
}

function candidateRow(observation: CatalogProviderSourceObservationInput): SourceObservationListRow {
  return {
    observation_id: observation.observationId,
    sync_run_id: "job_ygoprodeck_sync",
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

function scopeMapping(setName: string): ProviderScopeMappingRow {
  return {
    mapping_id: "map_ygoprodeck_glorious_victors",
    scope_record_id: "ref_glorious_victors",
    provider_key: "ygoprodeck",
    unit_key: YGOPRODECK_YUGIOH_SINGLE_CARD_REFERENCE_DATA_UNIT_KEY,
    product_line_id: null,
    series_id: null,
    set_id: null,
    set_name: setName,
    language_coordinates: { languageCode: "en" },
    confidence: "exact",
    review_status: "accepted",
    provenance: {},
    evidence: {},
    last_actor: "usr_reviewer",
    last_reason: "verified",
    policy_version: "scope-mapping-v1",
    proposed_at: "2026-12-16T00:00:00.000Z",
    reviewed_at: "2026-12-16T00:00:00.000Z",
    updated_at: "2026-12-16T00:00:00.000Z",
  };
}
