import { normalizedObservation } from "../../../../support/test-support/source-observation-fixtures";
import { describe, expect, it } from "vitest";
import type { SourceObservationMagicCardPrintNormalized, SourceObservationNormalized } from "../../domain/domain";
import type { SourceObservationListRow } from "../../read-model/queries";
import type { ProviderScopeMappingRow } from "../../../provider-scope-mapping/read-model/queries";
import {
  buildCatalogMergeCandidatesFromObservations,
  describesDifferentCards,
  providerSetOptionCoordinates,
} from "./catalog-merge-candidate-matcher";
import { TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY } from "../provider-adapters/tcgplayer";
import { catalogProviderIntegrationProfileVersions } from "../provider-integration-profiles";

describe("Catalog Merge Candidate matcher", () => {
  it("merges aligned provider observations into one ready candidate with provenance", () => {
    const candidates = match([
      observationRow("obs_tcgdex_054", "tcgdex", "sv2-054", {
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:100054" }],
      }),
      observationRow("obs_tcgplayer_054", "tcgplayer", "product:100054", {
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:100054" }],
        externalProductReferences: [
          {
            providerKey: "tcgplayer",
            externalKey: "sku:900054",
            selectedOptions: [{ dimensionId: "dim_finish", optionId: "opt_holofoil" }],
            reviewEvidence: { variantName: "Holofoil" },
          },
        ],
      }),
    ]).candidates;

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.snapshot).toMatchObject({
      syncRunIds: ["job_sync_1"],
      membership: [
        { observationId: "obs_tcgdex_054", syncRunId: "job_sync_1" },
        { observationId: "obs_tcgplayer_054", syncRunId: "job_sync_1" },
      ],
      proposedCatalogItemFacts: {
        name: "Charizard ex",
        collectorNumber: "54",
      },
      proposedExternalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:100054" }],
      proposedExternalProductReferences: [{ providerKey: "tcgplayer", externalKey: "sku:900054" }],
      conflicts: [],
    });
    expect(candidates[0]?.snapshot.fieldProvenance).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fieldPath: "catalogItem.name",
          observationId: "obs_tcgdex_054",
        }),
      ]),
    );
  });

  it("projects blocking conflicts when matched observations disagree on proposed facts", () => {
    const candidates = match([
      observationRow("obs_tcgdex_054", "tcgdex", "sv2-054", {
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:100054" }],
        rarity: "Double Rare",
      }),
      observationRow("obs_tcgplayer_054", "tcgplayer", "product:100054", {
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:100054" }],
        rarity: "Ultra Rare",
      }),
    ]).candidates;

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.snapshot.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "rarity-mismatch",
          severity: "blocking",
          fieldPath: "catalogItem.rarity",
          observationIds: ["obs_tcgdex_054", "obs_tcgplayer_054"],
        }),
      ]),
    );
  });

  it("flags repeated marketplace IDs across materially different identities as ambiguous", () => {
    const candidates = match([
      observationRow("obs_left", "tcgdex", "sv2-054", {
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:100054" }],
      }),
      observationRow("obs_right", "tcgplayer", "product:100054", {
        cardNumber: "55",
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:100054" }],
      }),
    ]).candidates;

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.snapshot.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "merge-identity-mismatch" }),
        expect.objectContaining({ code: "repeated-external-catalog-item-reference" }),
      ]),
    );
  });

  it.each([
    ["collector number", { cardNumber: "55" }],
    ["language", { languageCode: "de" }],
    ["variant", { cardVariantKey: "parallel-set-reverse-foil" }],
  ] as const)("keeps two cards apart when one provider gives both the same id and their %s differs", (_fact, other) => {
    const shared = { providerKey: "tcgplayer", externalKey: "product:100054" };
    const own = { providerKey: "cardmarket", externalKey: "700054" };
    const everyLanguage = mappingRow({ provider_key: "tcgdex", set_id: "sv2", language_coordinates: null });
    const observations = [
      observationRow("obs_first", "tcgdex", "sv2-054", { externalCatalogItemReferences: [shared, own] }),
      observationRow("obs_second", "tcgdex", "sv2-other", {
        ...other,
        ...("languageCode" in other ? { mergeIdentity: undefined } : {}),
        externalCatalogItemReferences: [{ ...shared, externalKey: "PRODUCT:100054" }],
      }),
    ];
    const { candidates } = match(observations, [everyLanguage]);

    expect(candidates).toHaveLength(2);
    const byMember = new Map(candidates.map(({ snapshot }) => [snapshot.membership[0]!.observationId, snapshot]));
    expect(byMember.get("obs_first")?.proposedExternalCatalogItemReferences).toEqual([own]);
    expect(byMember.get("obs_second")?.proposedExternalCatalogItemReferences).toEqual([]);
    for (const [observationId, snapshot] of byMember) {
      expect(snapshot.conflicts).toEqual([]);
      expect(snapshot.warnings).toEqual([
        expect.objectContaining({
          code: "shared-external-catalog-item-reference",
          message: expect.stringMatching(/tcgplayer id product:100054/i),
          observationIds: [observationId],
        }),
      ]);
    }
  });

  it("still matches another provider's record to its own card when the id they share is on two cards", () => {
    const externalCatalogItemReferences = [{ providerKey: "tcgplayer", externalKey: "product:100054" }];
    const candidates = match([
      observationRow("obs_054", "tcgdex", "sv2-054", { externalCatalogItemReferences }),
      observationRow("obs_055", "tcgdex", "sv2-055", { cardNumber: "55", externalCatalogItemReferences }),
      observationRow("obs_tcgplayer_054", "tcgplayer", "product:100054", { externalCatalogItemReferences }),
    ]).candidates;

    expect(
      candidates.map(({ snapshot }) => snapshot.membership.map(({ observationId }) => observationId)).sort(),
    ).toEqual([["obs_054", "obs_tcgplayer_054"], ["obs_055"]]);
    expect(candidates.flatMap(({ snapshot }) => snapshot.conflicts)).toEqual([]);
  });

  it("does not take a missing collector number for another card", () => {
    const [stated, unstated] = ["54", null].map((cardNumber) => {
      const { normalized } = observationRow("obs", "tcgdex", "sv2");
      return { ...normalized, cardNumber, mergeIdentity: undefined } as unknown as SourceObservationNormalized;
    });
    expect(describesDifferentCards([stated!, unstated!])).toBe(false);
    expect(describesDifferentCards([stated!, { ...stated!, cardNumber: "55" } as SourceObservationNormalized])).toBe(
      true,
    );
  });

  it("keeps observations split when neither external references nor merge identity align", () => {
    const candidates = match([
      observationRow("obs_054", "tcgdex", "sv2-054"),
      observationRow("obs_055", "tcgdex", "sv2-055", { cardNumber: "55" }),
    ]).candidates;

    expect(candidates).toHaveLength(2);
    expect(candidates.map((candidate) => candidate.snapshot.membership[0]?.observationId).sort()).toEqual([
      "obs_054",
      "obs_055",
    ]);
  });

  it("builds ready candidates from canonical TCGplayer Pokemon provider-product merge identity", () => {
    const candidates = match([
      providerProductObservationRow("tcgplayer_en_product_42346", "42346", {
        name: "Alakazam",
        cardNumber: "1",
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:42346" }],
        externalProductReferences: [
          {
            providerKey: "tcgplayer",
            externalKey: "sku:99942346",
            selectedOptions: [{ dimensionId: "printing", optionId: "normal" }],
          },
        ],
        skuReferences: [
          {
            providerKey: "tcgplayer",
            externalKey: "sku:99942346",
            selectedOptions: [{ dimensionId: "printing", optionId: "normal" }],
          },
        ],
        mergeIdentity: {
          tcg: "pokemon",
          productLineName: "Pokemon",
          setName: "Base Set",
          printedProductName: "Alakazam",
          collectorNumber: "1",
          languageCode: "en",
          productForm: "single",
        },
      }),
    ]).candidates;

    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.snapshot).toMatchObject({
      identity: {
        scopeRecordId: "scope_base_set",
        collectorNumber: "1",
        languageCode: "en",
        productForm: "single",
      },
      proposedCatalogItemFacts: {
        name: "Alakazam",
        setName: "Base Set",
        collectorNumber: "1",
        productLineName: "Pokemon",
        productForm: "single",
      },
      proposedExternalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:42346" }],
      proposedExternalProductReferences: [{ providerKey: "tcgplayer", externalKey: "sku:99942346" }],
      conflicts: [],
      promotionIntent: "create-catalog-item",
    });
  });

  it("groups Pokemon sealed observations by product form and barcode through an accepted scope mapping", () => {
    const observations = [
      pokemonSealedObservationRow("obs_pokemon_sealed_primary", "497105", "0820650851234"),
      pokemonSealedObservationRow("obs_pokemon_sealed_refresh", "497105-refresh", "0820650851234"),
      pokemonSealedObservationRow("obs_pokemon_sealed_alternate", "497105-alt", "0820650859999"),
    ];
    const result = buildCatalogMergeCandidatesFromObservations(observations, {
      addedAt: "2026-07-14T12:00:00.000Z",
      acceptedScopeMappings: [
        mappingRow({
          provider_key: "tcgplayer",
          unit_key: TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
          scope_record_id: "scope_scarlet_violet",
          set_id: "10001",
          set_name: "Scarlet & Violet",
        }),
      ],
      providerUnitKeyByObservationId: Object.fromEntries(
        observations.map((observation) => [
          observation.observation_id,
          TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
        ]),
      ),
    });

    expect(result.exclusions).toEqual([]);
    expect(result.candidates).toHaveLength(2);
    const groupedCandidate = result.candidates.find((candidate) => candidate.snapshot.membership.length === 2);
    expect(groupedCandidate?.snapshot).toMatchObject({
      identity: {
        scopeRecordId: "scope_scarlet_violet",
        collectorNumber: "ETB",
        languageCode: "en",
        productForm: "sealed",
        barcode: "0820650851234",
      },
      membership: [{ observationId: "obs_pokemon_sealed_primary" }, { observationId: "obs_pokemon_sealed_refresh" }],
      proposedCatalogItemFacts: {
        name: "Scarlet & Violet Elite Trainer Box",
        setName: "Scarlet & Violet",
        productForm: "elite-trainer-box",
        barcode: "0820650851234",
      },
      conflicts: [],
      promotionIntent: "create-catalog-item",
    });
    expect(
      result.candidates.find((candidate) =>
        candidate.snapshot.membership.some((member) => member.observationId === "obs_pokemon_sealed_alternate"),
      )?.snapshot.identity.barcode,
    ).toBe("0820650859999");
  });

  it("keeps sealed products without a barcode or number apart by name", () => {
    const unmarked = (observationId: string, externalKey: string, name: string): SourceObservationListRow => {
      const row = pokemonSealedObservationRow(observationId, externalKey, "");
      const normalized = row.normalized as Extract<SourceObservationNormalized, { kind: "pokemon-sealed-product" }>;
      return {
        ...row,
        normalized: {
          ...normalized,
          name,
          barcode: null,
          mergeIdentity: {
            ...normalized.mergeIdentity!,
            printedProductName: name,
            collectorNumber: null,
            barcode: null,
          },
        },
      };
    };
    const observations = [
      unmarked("obs_booster_pack", "1", "Scarlet & Violet Booster Pack"),
      unmarked("obs_booster_pack_again", "2", "scarlet & violet booster pack "),
      unmarked("obs_starter_deck", "3", "Scarlet & Violet Starter Deck"),
    ];
    const { candidates } = buildCatalogMergeCandidatesFromObservations(observations, {
      addedAt: "2026-07-14T12:00:00.000Z",
      acceptedScopeMappings: [
        mappingRow({
          provider_key: "tcgplayer",
          unit_key: TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
          scope_record_id: "scope_scarlet_violet",
          set_id: "10001",
          set_name: "Scarlet & Violet",
        }),
      ],
      providerUnitKeyByObservationId: Object.fromEntries(
        observations.map((observation) => [
          observation.observation_id,
          TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
        ]),
      ),
    });

    expect(
      candidates.map((candidate) => candidate.snapshot.membership.map((member) => member.observationId)).sort(),
    ).toEqual([["obs_booster_pack", "obs_booster_pack_again"], ["obs_starter_deck"]]);
    expect(candidates.flatMap((candidate) => candidate.snapshot.conflicts.map((entry) => entry.code))).not.toContain(
      "merge-identity-mismatch",
    );
  });

  it("joins captured Scryfall and MTGJSON Time Spiral card prints through provider-aware set coordinates", () => {
    const scryfall = magicCardObservationRow("obs_scryfall_tsp_157", "scryfall", "card:uuid-157", {
      setCode: "tsp",
      setId: "c1d109bc-ffd8-428f-8d7d-3f8d7e648046",
    });
    const mtgjson = magicCardObservationRow("obs_mtgjson_tsp_157", "mtgjson", "card:TSP-157", {
      setCode: "TSP",
      setId: null,
    });
    const result = buildCatalogMergeCandidatesFromObservations([scryfall, mtgjson], {
      addedAt: "2026-07-14T12:00:00.000Z",
      acceptedScopeMappings: [
        mappingRow({
          provider_key: "scryfall",
          unit_key: "scryfall:mtg:single-card:reference-data",
          scope_record_id: "ref_seed_set_time_spiral",
          set_id: "tsp",
          set_name: "Time Spiral",
        }),
        mappingRow({
          provider_key: "mtgjson",
          unit_key: "mtgjson:mtg:single-card:reference-data",
          scope_record_id: "ref_seed_set_time_spiral",
          set_id: "TSP",
          set_name: "Time Spiral",
        }),
      ],
      providerUnitKeyByObservationId: {
        [scryfall.observation_id]: "scryfall:mtg:single-card:reference-data",
        [mtgjson.observation_id]: "mtgjson:mtg:single-card:reference-data",
      },
    });

    expect(result.exclusions).toEqual([]);
    expect(result.candidates).toHaveLength(1);
    const member = (row: SourceObservationListRow) => ({
      observationId: row.observation_id,
      syncRunId: row.sync_run_id,
      providerKey: row.provider_key,
      externalKey: row.external_key,
      sourceRecordHash: row.source_record_hash,
      sourceProfileKey: row.source_profile_key,
      sourceProfileVersion: row.source_profile_version,
      sourceMappingFingerprint: row.source_mapping_fingerprint,
      observedAt: row.observed_at,
      addedAt: "2026-07-14T12:00:00.000Z",
    });
    expect(result.candidates[0]?.snapshot.identity.scopeRecordId).toBe("ref_seed_set_time_spiral");
    expect(result.candidates[0]?.snapshot.membership).toEqual([member(mtgjson), member(scryfall)]);
  });

  describe("release dates from the set and from the card", () => {
    const setDate = "2025-06-13";
    const cardDate = "2025-12-05";
    const mtgjson = (releaseDate: string | null, overrides: Partial<SourceObservationMagicCardPrintNormalized> = {}) =>
      magicCardObservationRow("obs_mtgjson", "mtgjson", "card:157", { releaseDate, ...overrides });
    const scryfall = (releaseDate: string | null, observationId = "obs_scryfall") =>
      magicCardObservationRow(observationId, "scryfall", `card:${observationId}`, { releaseDate });
    const magicSnapshot = (rows: readonly SourceObservationListRow[]) => {
      const { candidates } = match(
        rows,
        [...new Set(rows.map((row) => row.provider_key))].map((providerKey) =>
          mappingRow({ provider_key: providerKey, set_id: null, set_name: "Time Spiral" }),
        ),
      );
      expect(candidates).toHaveLength(1);
      return candidates[0]!.snapshot;
    };
    const provenanceOf = (snapshot: ReturnType<typeof magicSnapshot>, fieldPath: string) =>
      snapshot.fieldProvenance
        .filter((entry) => entry.fieldPath === fieldPath)
        .map(({ providerKey, value, confidence }) => ({ providerKey, value, confidence }));

    it("uses the card's own date over the set's without a conflict, and shows both", () => {
      const snapshot = magicSnapshot([mtgjson(setDate), scryfall(cardDate)]);

      expect(snapshot.conflicts).toEqual([]);
      expect(snapshot.proposedCatalogItemFacts.releaseDate).toBe(cardDate);
      expect(provenanceOf(snapshot, "catalogItem.releaseDate")).toEqual([
        { providerKey: "scryfall", value: cardDate, confidence: "high" },
        { providerKey: "mtgjson", value: setDate, confidence: "candidate" },
      ]);
    });

    it("uses the set's date when no provider gives a card date", () => {
      const snapshot = magicSnapshot([mtgjson(setDate), scryfall(null)]);

      expect(snapshot.conflicts).toEqual([]);
      expect(snapshot.proposedCatalogItemFacts.releaseDate).toBe(setDate);
      expect(provenanceOf(snapshot, "catalogItem.releaseDate")).toEqual([
        { providerKey: "mtgjson", value: setDate, confidence: "exact" },
      ]);
    });

    it("blocks two different card dates, and names only the observations that disagree", () => {
      const snapshot = magicSnapshot([
        mtgjson(setDate),
        scryfall(cardDate),
        scryfall("2025-12-06", "obs_scryfall_two"),
      ]);

      expect(snapshot.conflicts).toEqual([
        expect.objectContaining({
          code: "releaseDate-mismatch",
          severity: "blocking",
          observationIds: ["obs_scryfall", "obs_scryfall_two"],
          proposedValue: cardDate,
          existingValue: ["2025-12-06"],
        }),
      ]);
      expect(provenanceOf(snapshot, "catalogItem.releaseDate").map((entry) => entry.value)).toEqual([
        cardDate,
        setDate,
        "2025-12-06",
      ]);
    });

    it("still blocks every other field the two providers disagree on", () => {
      const snapshot = magicSnapshot([mtgjson(setDate, { rarity: "Uncommon" }), scryfall(cardDate)]);

      expect(snapshot.conflicts.map((entry) => entry.code)).toEqual(["rarity-mismatch"]);
    });

    it("still blocks two different set dates, and a date whose meaning is not recorded", () => {
      expect(
        magicSnapshot([mtgjson(setDate), { ...mtgjson("2025-06-14"), observation_id: "obs_mtgjson_two" }]).conflicts,
      ).toEqual([expect.objectContaining({ code: "releaseDate-mismatch" })]);
      expect(
        magicSnapshot([
          scryfall(cardDate),
          magicCardObservationRow("obs_other", "tcgdex", "other", { releaseDate: setDate }),
        ]).conflicts,
      ).toEqual([expect.objectContaining({ code: "releaseDate-mismatch" })]);
    });

    it("takes the year from the same source as the date", () => {
      const lorcana = (observationId: string, providerKey: string, releaseDate: string, releaseYear: number) => {
        const row = magicCardObservationRow(observationId, providerKey, observationId);
        return {
          ...row,
          normalized: { ...row.normalized, kind: "lorcana-card-print", releaseDate, releaseYear },
        } as unknown as SourceObservationListRow;
      };
      const snapshot = magicSnapshot([
        lorcana("obs_lorcanajson", "lorcanajson", "2023-08-18", 2023),
        lorcana("obs_lorcast", "lorcast", "2024-02-23", 2024),
      ]);

      expect(snapshot.conflicts).toEqual([]);
      expect(snapshot.proposedCatalogItemFacts).toMatchObject({ releaseDate: "2024-02-23", releaseYear: 2024 });
    });
  });
  it("keeps provider scope matching fail-closed and does not widen setCode to other providers", () => {
    const scryfall = magicCardObservationRow("obs_scryfall_tsp_157", "scryfall", "card:uuid-157");
    const baseMapping = mappingRow({
      provider_key: "scryfall",
      unit_key: "scryfall:mtg:single-card:reference-data",
      scope_record_id: "ref_seed_set_time_spiral",
      set_id: "tsp",
      set_name: "Time Spiral",
    });
    const run = (acceptedScopeMappings: readonly ProviderScopeMappingRow[]) =>
      buildCatalogMergeCandidatesFromObservations([scryfall], {
        addedAt: "2026-07-14T12:00:00.000Z",
        acceptedScopeMappings,
        providerUnitKeyByObservationId: {
          [scryfall.observation_id]: "scryfall:mtg:single-card:reference-data",
        },
      });

    for (const [label, overrides] of [
      ["set code", { set_id: "other" }],
      ["set name", { set_name: "Planar Chaos" }],
      ["language", { language_coordinates: { languageCode: "ja" } }],
    ] as const) {
      const result = run([{ ...baseMapping, ...overrides }]);
      expect(result.candidates, label).toEqual([]);
      expect(result.exclusions, label).toEqual([expect.objectContaining({ code: "unmapped-provider-scope" })]);
    }

    for (const review_status of ["proposed", "rejected", "revoked"] as const) {
      const result = run([{ ...baseMapping, review_status }]);
      expect(result.candidates).toEqual([]);
      expect(result.exclusions).toEqual([expect.objectContaining({ code: "unmapped-provider-scope" })]);
    }

    const ambiguous = run([
      baseMapping,
      { ...baseMapping, mapping_id: "map_scryfall_time_spiral_2", scope_record_id: "scope_other" },
    ]);
    expect(ambiguous.candidates).toEqual([]);
    expect(ambiguous.exclusions).toEqual([expect.objectContaining({ code: "ambiguous-provider-scope" })]);

    const tcgplayer = pokemonSealedObservationRow("obs_tcgplayer_svi", "10001", "0820650851234");
    const tcgplayerResult = buildCatalogMergeCandidatesFromObservations([tcgplayer], {
      addedAt: "2026-07-14T12:00:00.000Z",
      acceptedScopeMappings: [
        mappingRow({
          provider_key: "tcgplayer",
          unit_key: TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
          set_id: "svi",
          set_name: "Scarlet & Violet",
        }),
      ],
      providerUnitKeyByObservationId: {
        [tcgplayer.observation_id]: TCGPLAYER_POKEMON_SEALED_PRODUCT_SOURCE_OBSERVATION_IMPORT_UNIT_KEY,
      },
    });
    expect(tcgplayerResult.candidates).toEqual([]);
    expect(tcgplayerResult.exclusions).toEqual([expect.objectContaining({ code: "unmapped-provider-scope" })]);

    const mtgjson = magicCardObservationRow("obs_mtgjson_tsp_157", "mtgjson", "card:TSP-157", {
      setCode: "TSP",
      setId: null,
    });
    const mtgjsonResult = buildCatalogMergeCandidatesFromObservations([mtgjson], {
      addedAt: "2026-07-14T12:00:00.000Z",
      acceptedScopeMappings: [
        mappingRow({
          provider_key: "mtgjson",
          unit_key: "mtgjson:mtg:single-card:reference-data",
          scope_record_id: "ref_seed_set_time_spiral",
          set_id: "TSP",
          set_name: "Time Spiral",
        }),
      ],
      providerUnitKeyByObservationId: {
        [mtgjson.observation_id]: "mtgjson:mtg:single-card:reference-data",
      },
    });
    expect(mtgjsonResult.exclusions).toEqual([]);
    expect(mtgjsonResult.candidates).toHaveLength(1);
  });

  describe("mappings set discovery accepted", () => {
    const discoveredSets = [
      ["scrydex", "OP01", { setId: "OP01", setCode: null }],
      ["ygojson", "0f2c1d6e-set", { setId: "0f2c1d6e-set", setCode: "LOB" }],
      ["mtgjson", "TSP", { setId: null, setCode: "TSP" }],
      ["scryfall", "tsp", { setId: "c1d109bc-ffd8-428f-8d7d-3f8d7e648046", setCode: "tsp" }],
      ["lorcanajson", "1", { setId: "1", setCode: "1" }],
      ["lorcast", "1", { setId: "set_7ecb0e0c71af496a9e0110e23824e0a5", setCode: "1" }],
    ] as const;
    const matchDiscovered = (
      providerKey: string,
      setName: string | null,
      coordinates: Readonly<{ setId: string | null; setCode: string | null; boxOfSetEvidence?: readonly string[] }>,
      mapping: Partial<ProviderScopeMappingRow> = {},
    ) => {
      const observation = magicCardObservationRow(`obs_${providerKey}`, providerKey, "card:1", {
        setName: "Printed Set Name",
        expansionName: "Printed Set Name",
        ...(coordinates as Partial<SourceObservationMagicCardPrintNormalized>),
      });
      return buildCatalogMergeCandidatesFromObservations([observation], {
        addedAt: "2026-07-14T12:00:00.000Z",
        acceptedScopeMappings: [
          mappingRow({
            provider_key: providerKey,
            unit_key: "unit",
            scope_record_id: "scope_set",
            set_id: null,
            set_name: setName,
            ...mapping,
          }),
        ],
        providerUnitKeyByObservationId: { [observation.observation_id]: "unit" },
      });
    };

    it.each(discoveredSets)("matches %s cards to the set option %s", (providerKey, optionValue, coordinates) => {
      const result = matchDiscovered(providerKey, optionValue, coordinates);

      expect(result.exclusions).toEqual([]);
      expect(result.candidates.map((candidate) => candidate.snapshot.identity.scopeRecordId)).toEqual(["scope_set"]);
    });

    it.each(discoveredSets)("leaves %s cards from another set out", (providerKey, _optionValue, coordinates) => {
      const result = matchDiscovered(providerKey, "other", coordinates);

      expect(result.candidates).toEqual([]);
      expect(result.exclusions).toEqual([expect.objectContaining({ code: "unmapped-provider-scope" })]);
    });

    it("does not match an option to a set identifier the provider does not list sets by", () => {
      const cases = [
        ["scrydex", "OP-01", { setId: "OP01", setCode: "OP-01" }],
        ["scryfall", "c1d109bc", { setId: "c1d109bc", setCode: "tsp" }],
        ["tcgplayer", "TSP", { setId: "TSP", setCode: "TSP" }],
        ["ygoprodeck", "LOB-001", { setId: null, setCode: "LOB-001" }],
      ] as const;
      for (const [providerKey, optionValue, coordinates] of cases) {
        expect(matchDiscovered(providerKey, optionValue, coordinates).candidates, providerKey).toEqual([]);
      }
    });

    it("places a boxed Yu-Gi-Oh! product by the one set it boxes, and refuses several", () => {
      const boxed = (boxOfSetEvidence: readonly string[], mapping?: Partial<ProviderScopeMappingRow>) =>
        matchDiscovered("ygojson", mapping ? null : "set-a", { setId: null, setCode: null, boxOfSetEvidence }, mapping)
          .candidates;

      expect(boxed(["set-a"])).toHaveLength(1);
      expect(boxed(["set-a"], { set_id: "set-a" })).toHaveLength(1);
      expect(boxed(["set-b"])).toEqual([]);
      expect(boxed(["set-a", "set-b"])).toEqual([]);
      expect(boxed([])).toEqual([]);
    });

    it("still requires the set name to agree when the mapping also names a set id", () => {
      const result = matchDiscovered("scrydex", "OP01", { setId: "OP01", setCode: null }, { set_id: "OP01" });

      expect(result.candidates).toEqual([]);
    });

    it("refuses a card two sets claim, one by option and one by name", () => {
      const observation = magicCardObservationRow("obs_scrydex", "scrydex", "card:1", { setId: "OP01" });
      const mapping = mappingRow({ provider_key: "scrydex", unit_key: "unit", set_id: null, set_name: "OP01" });
      const result = buildCatalogMergeCandidatesFromObservations([observation], {
        addedAt: "2026-07-14T12:00:00.000Z",
        acceptedScopeMappings: [
          { ...mapping, mapping_id: "map_option", scope_record_id: "scope_option" },
          { ...mapping, mapping_id: "map_name", scope_record_id: "scope_name", set_name: "Time Spiral" },
        ],
        providerUnitKeyByObservationId: { [observation.observation_id]: "unit" },
      });

      expect(result.candidates).toEqual([]);
      expect(result.exclusions).toEqual([expect.objectContaining({ code: "ambiguous-provider-scope" })]);
    });

    it("knows every provider whose set options are ids or codes instead of names", () => {
      const listedBy = new Map(
        catalogProviderIntegrationProfileVersions.flatMap((version) =>
          version.profile.optionQueries
            .filter((query) => query.scope === "set-name")
            .map((query) => [version.providerKey, query.output.valuePath] as const),
        ),
      );

      expect(Object.fromEntries(listedBy)).toEqual({
        ...providerSetOptionCoordinates,
        scrydex: "expansionId",
        tcgplayer: "cleanSetName",
        ygoprodeck: "setName",
      });
    });
  });

  it("merges different provider set names through accepted mappings to one canonical scope record", () => {
    const result = match(
      [
        observationRow("obs_tcgdex_paf", "tcgdex", "sv4pt5-001", {
          setId: "sv4pt5",
          setName: "Paldean Fates",
          expansionId: "sv4pt5",
          expansionName: "Paldean Fates",
          cardNumber: "1",
        }),
        observationRow("obs_tcgplayer_paf", "tcgplayer", "product:555001", {
          setId: "paf-marketplace",
          setName: "SV: Paldean Fates",
          expansionId: "paf-marketplace",
          expansionName: "SV: Paldean Fates",
          cardNumber: "1",
        }),
      ],
      [
        mappingRow({
          provider_key: "tcgdex",
          scope_record_id: "scope_paldean_fates",
          set_id: "sv4pt5",
          set_name: "Paldean Fates",
        }),
        mappingRow({
          provider_key: "tcgplayer",
          scope_record_id: "scope_paldean_fates",
          set_id: "paf-marketplace",
          set_name: "SV: Paldean Fates",
        }),
      ],
    );

    expect(result.exclusions).toEqual([]);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.snapshot.identity).toMatchObject({
      scopeRecordId: "scope_paldean_fates",
      collectorNumber: "1",
    });
    expect(result.candidates[0]?.snapshot.membership.map((member) => member.observationId)).toEqual([
      "obs_tcgdex_paf",
      "obs_tcgplayer_paf",
    ]);
  });

  it("excludes unmapped observations with a visible reason", () => {
    const result = match([observationRow("obs_unmapped", "tcgplayer", "product:unmapped")], []);

    expect(result.candidates).toEqual([]);
    expect(result.exclusions).toEqual([
      {
        observationId: "obs_unmapped",
        providerKey: "tcgplayer",
        unitKey: "cards:pokemon:single",
        code: "unmapped-provider-scope",
        reason: "No accepted Provider Scope Mapping matches this Source Observation's provider scope coordinates.",
        matchingScopeRecordIds: [],
      },
    ]);
  });

  it("does not borrow an accepted scope mapping from another ingestion unit", () => {
    const result = match(
      [observationRow("obs_wrong_unit", "tcgdex", "sv2-054")],
      [mappingRow({ provider_key: "tcgdex", unit_key: "cards:pokemon:sealed" })],
    );

    expect(result.candidates).toEqual([]);
    expect(result.exclusions).toEqual([
      expect.objectContaining({
        observationId: "obs_wrong_unit",
        unitKey: "cards:pokemon:single",
        code: "unmapped-provider-scope",
      }),
    ]);
  });

  it("joins TCGdex languages through a language-neutral expansion mapping while preserving merge identity", () => {
    const english = observationRow("obs_tcgdex_en", "tcgdex", "sv2-en-054");
    const traditionalChinese = observationRow("obs_tcgdex_zh_tw", "tcgdex", "sv2-zh-tw-054", {
      languageCode: "zh-tw",
      setName: "帕底亞進化",
      expansionName: "帕底亞進化",
      mergeIdentity: {
        tcg: "pokemon",
        productLineName: "寶可夢集換式卡牌遊戲",
        setName: "帕底亞進化",
        printedProductName: "噴火龍ex",
        collectorNumber: "54",
        languageCode: "zh-tw",
        productForm: "pokemon-card",
      },
    });
    const languageNeutralMapping = mappingRow({
      provider_key: "tcgdex",
      set_id: "sv2",
      set_name: null,
      language_coordinates: {
        languageCode: null,
        providerLanguageCode: null,
        providerLanguageId: null,
        providerLocale: null,
        providerLanguageName: null,
      },
    });

    const candidate = match([english, traditionalChinese], [languageNeutralMapping]);
    const languageStampedMutant = match(
      [traditionalChinese],
      [mappingRow({ ...languageNeutralMapping, language_coordinates: { languageCode: "en" } })],
    );
    const combinedExpansionMutant = match(
      [traditionalChinese],
      [mappingRow({ ...languageNeutralMapping, set_name: "Paldea Evolved" })],
    );

    expect(candidate.exclusions).toEqual([]);
    expect(candidate.candidates).toHaveLength(2);
    expect(candidate.candidates.map((entry) => entry.snapshot.identity.languageCode).sort()).toEqual(["en", "zh-tw"]);
    expect(languageStampedMutant.candidates).toEqual([]);
    expect(languageStampedMutant.exclusions).toEqual([
      expect.objectContaining({ observationId: "obs_tcgdex_zh_tw", code: "unmapped-provider-scope" }),
    ]);
    expect(combinedExpansionMutant.candidates).toEqual([]);
    expect(combinedExpansionMutant.exclusions).toEqual([
      expect.objectContaining({ observationId: "obs_tcgdex_zh_tw", code: "unmapped-provider-scope" }),
    ]);
  });

  describe("a card whose set and series are both mapped", () => {
    const card = observationRow("obs_tcgdex_054", "tcgdex", "sv2-054");
    const set = mappingRow({ scope_record_id: "scope_set" });
    const broader = { set_id: null, set_name: null };
    const series = mappingRow({ ...broader, scope_record_id: "scope_series", series_id: "sv" });
    const placed = (row: SourceObservationListRow, mappings: readonly ProviderScopeMappingRow[]) => {
      const result = match([row], mappings);
      return {
        scopes: result.candidates.map((candidate) => candidate.snapshot.identity.scopeRecordId),
        exclusions: result.exclusions.map(({ code, matchingScopeRecordIds }) => ({ code, matchingScopeRecordIds })),
      };
    };
    const ambiguous = (...matchingScopeRecordIds: string[]) => ({
      scopes: [],
      exclusions: [{ code: "ambiguous-provider-scope", matchingScopeRecordIds }],
    });

    const unplaced = { scopes: [], exclusions: [{ code: "unmapped-provider-scope", matchingScopeRecordIds: [] }] };

    it("belongs to the set, whichever way the mapping names it", () => {
      for (const named of [set, { ...set, set_name: null }, { ...set, set_id: null }, { ...set, series_id: "sv" }]) {
        expect(placed(card, [series, named])).toEqual({ scopes: ["scope_set"], exclusions: [] });
        expect(placed(card, [named, series])).toEqual({ scopes: ["scope_set"], exclusions: [] });
      }
    });

    it("belongs to the set over a product line too", () => {
      const row = { ...card, normalized: { ...card.normalized, productLineId: "3" } } as SourceObservationListRow;
      const line = mappingRow({ ...broader, scope_record_id: "scope_line", product_line_id: "3" });

      expect(placed(row, [line, series, set])).toEqual({ scopes: ["scope_set"], exclusions: [] });
      expect(placed(row, [line, series])).toEqual(unplaced);
    });

    it("stays out when two sets match", () => {
      const other = mappingRow({ scope_record_id: "scope_other", set_id: null });

      expect(placed(card, [series, set, other])).toEqual(ambiguous("scope_other", "scope_set"));
    });

    it("is not placed in the series when no mapping of its set matches", () => {
      const other = mappingRow({ scope_record_id: "scope_other", set_id: "sv3", set_name: "Obsidian Flames" });

      expect(placed(card, [series])).toEqual(unplaced);
      expect(placed(card, [series, other])).toEqual(unplaced);
    });

    it("is not placed by a series or product line when it names no set, also where the mapping names one", () => {
      const row = {
        ...card,
        normalized: {
          ...card.normalized,
          ...{ setId: null, setName: null, expansionId: null, expansionName: null, mergeIdentity: null },
        },
      } as unknown as SourceObservationListRow;

      expect(placed(row, [series])).toEqual(unplaced);
      expect(placed(row, [{ ...set, series_id: "sv" }])).toEqual(unplaced);
    });

    it("still places no sealed product that boxes several sets, also when its product line is mapped", () => {
      const boxed = (...boxOfSetEvidence: string[]) =>
        ({
          ...card,
          normalized: {
            ...card.normalized,
            ...{ kind: "yugioh-sealed-product", setId: null, setName: null, expansionId: null, expansionName: null },
            ...{ mergeIdentity: null, productLineId: "2", boxOfSetEvidence },
          },
        }) as unknown as SourceObservationListRow;
      const line = mappingRow({ ...broader, scope_record_id: "scope_line", product_line_id: "2" });
      const mapped = mappingRow({ scope_record_id: "scope_set", set_id: "set-a", set_name: null });

      expect(placed(boxed("set-a", "set-b"), [line, mapped])).toEqual(unplaced);
      expect(placed(boxed("set-a"), [line, mapped])).toEqual({ scopes: ["scope_set"], exclusions: [] });
    });
  });

  it("is deterministic and idempotent across observation and mapping order", () => {
    const observations = [
      observationRow("obs_tcgdex_054", "tcgdex", "sv2-054"),
      observationRow("obs_tcgplayer_054", "tcgplayer", "product:100054"),
    ];
    const mappings = defaultMappings();

    const first = match(observations, mappings);
    const second = match([...observations].reverse(), [...mappings].reverse());

    expect(second).toEqual(first);
  });
});

function match(
  observations: readonly SourceObservationListRow[],
  acceptedScopeMappings: readonly ProviderScopeMappingRow[] = defaultMappings(),
) {
  return buildCatalogMergeCandidatesFromObservations(observations, {
    addedAt: "2026-06-24T12:00:00.000Z",
    acceptedScopeMappings,
    providerUnitKeyByObservationId: Object.fromEntries(
      observations.map((observation) => [observation.observation_id, "cards:pokemon:single"]),
    ),
  });
}

function defaultMappings(): readonly ProviderScopeMappingRow[] {
  return [
    mappingRow({ provider_key: "tcgdex", set_id: "sv2", set_name: "Paldea Evolved" }),
    mappingRow({ provider_key: "tcgplayer", set_id: "sv2", set_name: "Paldea Evolved" }),
    mappingRow({
      provider_key: "tcgplayer",
      scope_record_id: "scope_base_set",
      set_id: null,
      set_name: "Base Set",
    }),
  ];
}

function mappingRow(overrides: Partial<ProviderScopeMappingRow>): ProviderScopeMappingRow {
  return {
    mapping_id: `map_${overrides.provider_key ?? "tcgdex"}_${overrides.scope_record_id ?? "scope_paldea_evolved"}`,
    scope_record_id: "scope_paldea_evolved",
    provider_key: "tcgdex",
    unit_key: "cards:pokemon:single",
    product_line_id: null,
    series_id: null,
    set_id: "sv2",
    set_name: "Paldea Evolved",
    language_coordinates: { languageCode: "en" },
    confidence: "exact",
    review_status: "accepted",
    provenance: {},
    evidence: {},
    last_actor: "usr_reviewer",
    last_reason: "verified",
    policy_version: "scope-mapping-v1",
    proposed_at: "2026-06-24T10:00:00.000Z",
    reviewed_at: "2026-06-24T10:05:00.000Z",
    updated_at: "2026-06-24T10:05:00.000Z",
    ...overrides,
  };
}

function observationRow(
  observationId: string,
  providerKey: string,
  externalKey: string,
  overrides: Partial<PokemonObservation> = {},
): SourceObservationListRow {
  const normalized = normalizedObservation({
    name: "Charizard ex",
    cardNumber: overrides.cardNumber ?? "54",
    setId: "sv2",
    setName: "Paldea Evolved",
    expansionId: "sv2",
    expansionName: "Paldea Evolved",
    expansionAbbreviation: "PAL",
    expansionCardCount: 193,
    expansionParallelSetCardCount: null,
    seriesId: "sv",
    seriesName: "Scarlet & Violet",
    rarity: "Double Rare",
    illustrator: null,
    releaseDate: "2023-06-09",
    releaseYear: 2023,
    imageBaseUrl: null,
    imageUrls: ["https://images.example/cards/sv2-054.png"],
    cardVariantKey: "standard",
    cardVariantLabel: "Standard",
    cardVariantSourceKey: "normal",
    cardVariantIsPrimaryImage: true,
    imageDisclaimer: null,
    variants: {},
    mergeIdentity: {
      tcg: "pokemon",
      productLineName: "Pokemon TCG",
      setName: "Paldea Evolved",
      printedProductName: "Charizard ex",
      collectorNumber: overrides.cardNumber ?? "54",
      languageCode: "en",
      productForm: "pokemon-card",
    },
    ...overrides,
  });

  return {
    observation_id: observationId,
    sync_run_id: "job_sync_1",
    provider_key: providerKey,
    external_key: externalKey,
    source_url: `https://provider.example/${externalKey}`,
    language_code: normalized.languageCode,
    source_record_hash: `${observationId}-hash`,
    source_updated_at: null,
    observed_at: "2026-06-24T11:59:00.000Z",
    source_profile_key: `${providerKey}-profile`,
    source_profile_version: "2026.06.24",
    source_mapping_fingerprint: `${providerKey}-mapping`,
    normalized,
    status: "observed",
    status_reason: null,
    promoted_catalog_item_id: null,
    promoted_reference_record_id: null,
    promoted_at: null,
    promotion_profile_key: null,
    promotion_profile_version: null,
    promotion_plan_fingerprint: null,
    updated_at: "2026-06-24T11:59:00.000Z",
  };
}

type PokemonObservation = Extract<SourceObservationNormalized, { kind: "pokemon-card" }>;

function magicCardObservationRow(
  observationId: string,
  providerKey: string,
  externalKey: string,
  overrides: Partial<SourceObservationMagicCardPrintNormalized> = {},
): SourceObservationListRow {
  const normalized: SourceObservationMagicCardPrintNormalized = {
    kind: "magic-card-print",
    tcg: "magic",
    languageCode: "en",
    name: "Fury Sliver",
    cardNumber: "157",
    setCode: "tsp",
    setName: "Time Spiral",
    expansionName: "Time Spiral",
    setId: "c1d109bc-ffd8-428f-8d7d-3f8d7e648046",
    oracleId: "44623693-51d6-49ad-8cd7-140505caf02f",
    rarity: "Rare",
    illustrator: "Paolo Parente",
    releaseDate: "2006-10-06",
    releaseYear: 2006,
    cardVariantKey: "standard",
    cardVariantLabel: "Standard",
    imageUrls: ["https://cards.scryfall.io/normal/front/fury-sliver.jpg"],
    mergeIdentity: {
      tcg: "magic",
      productLineName: "Magic: The Gathering",
      setName: "Time Spiral",
      printedProductName: "Fury Sliver",
      collectorNumber: "157",
      languageCode: "en",
      productForm: "magic-card-print",
    },
    ...overrides,
  };

  return {
    observation_id: observationId,
    sync_run_id: "job_time_spiral_sync",
    provider_key: providerKey,
    external_key: externalKey,
    source_url: `https://provider.example/${externalKey}`,
    language_code: normalized.languageCode,
    source_record_hash: `${observationId}-hash`,
    source_updated_at: null,
    observed_at: "2026-07-14T11:59:00.000Z",
    source_profile_key: `${providerKey}-magic-card-print`,
    source_profile_version: "2026.07.14",
    source_mapping_fingerprint: `${providerKey}-magic-mapping`,
    normalized,
    status: "observed",
    status_reason: null,
    promoted_catalog_item_id: null,
    promoted_reference_record_id: null,
    promoted_at: null,
    promotion_profile_key: null,
    promotion_profile_version: null,
    promotion_plan_fingerprint: null,
    updated_at: "2026-07-14T11:59:00.000Z",
  };
}

function providerProductObservationRow(
  observationId: string,
  externalKey: string,
  overrides: Partial<ProviderProductObservation> = {},
): SourceObservationListRow {
  const normalized: ProviderProductObservation = {
    kind: "provider-product",
    languageCode: "en",
    name: "Alakazam",
    setName: "Base Set",
    expansionName: "Base Set",
    cardNumber: "1",
    imageUrls: [],
    providerProductId: externalKey,
    providerProductName: "Alakazam",
    productLineName: "Pokemon",
    productCategoryName: "Cards",
    productForm: "single",
    skuReferences: [],
    externalCatalogItemReferences: [],
    externalProductReferences: [],
    ...overrides,
  };

  return {
    observation_id: observationId,
    sync_run_id: "job_sync_1",
    provider_key: "tcgplayer",
    external_key: externalKey,
    source_url: `https://provider.example/product/${externalKey}`,
    language_code: "en",
    source_record_hash: `${observationId}-hash`,
    source_updated_at: null,
    observed_at: "2026-06-27T11:59:00.000Z",
    source_profile_key: "pokemon-single-card-product-sku",
    source_profile_version: "2026.06.03",
    source_mapping_fingerprint: "tcgplayer-pokemon-mapping",
    normalized,
    status: "observed",
    status_reason: null,
    promoted_catalog_item_id: null,
    promoted_reference_record_id: null,
    promoted_at: null,
    promotion_profile_key: null,
    promotion_profile_version: null,
    promotion_plan_fingerprint: null,
    updated_at: "2026-06-27T11:59:00.000Z",
  };
}

type ProviderProductObservation = Extract<SourceObservationNormalized, { kind: "provider-product" }>;

function pokemonSealedObservationRow(
  observationId: string,
  externalKey: string,
  barcode: string,
): SourceObservationListRow {
  const normalized: Extract<SourceObservationNormalized, { kind: "pokemon-sealed-product" }> = {
    kind: "pokemon-sealed-product",
    tcg: "pokemon",
    languageCode: "en",
    name: "Scarlet & Violet Elite Trainer Box",
    setId: "10001",
    setCode: "svi",
    setName: "Scarlet & Violet",
    expansionName: "Scarlet & Violet",
    cardNumber: null,
    sealedProductForm: "elite-trainer-box",
    packCount: 9,
    releaseDate: "2023-03-31",
    releaseYear: 2023,
    productLineName: "Pokemon",
    barcode,
    imageUrls: ["https://images.example/pokemon/scarlet-violet-etb.jpg"],
    mergeIdentity: {
      tcg: "pokemon",
      productLineName: "Pokemon",
      setName: "Scarlet & Violet",
      printedProductName: "Scarlet & Violet Elite Trainer Box",
      collectorNumber: "ETB",
      languageCode: "en",
      productForm: "sealed",
      barcode,
    },
    externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: `product:${externalKey}` }],
    externalProductReferences: [
      {
        providerKey: "tcgplayer",
        externalKey: `sku:${externalKey}`,
        selectedOptions: [{ dimensionId: "dim_product_form", optionId: "opt_unopened" }],
      },
    ],
  };

  return {
    observation_id: observationId,
    sync_run_id: "job_pokemon_sealed_sync",
    provider_key: "tcgplayer",
    external_key: externalKey,
    source_url: `https://www.tcgplayer.com/product/${externalKey}`,
    language_code: "en",
    source_record_hash: `${observationId}-hash`,
    source_updated_at: null,
    observed_at: "2026-07-14T11:59:00.000Z",
    source_profile_key: "pokemon-sealed-product-sku",
    source_profile_version: "2026.07.13",
    source_mapping_fingerprint: "tcgplayer-pokemon-sealed-mapping",
    normalized,
    status: "observed",
    status_reason: null,
    promoted_catalog_item_id: null,
    promoted_reference_record_id: null,
    promoted_at: null,
    promotion_profile_key: null,
    promotion_profile_version: null,
    promotion_plan_fingerprint: null,
    updated_at: "2026-07-14T11:59:00.000Z",
  };
}
