import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createProductContentRuntime } from "../../product-contents/api/runtime";
import type { ReferenceRecordId } from "../../../ids";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { SourceObservationYugiohSealedProductNormalized } from "../domain/domain";
import { decideSourceObservation, evolveSourceObservation, initialSourceObservationState } from "../domain/domain";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  createSourceObservationRuntime,
  ensurePokemonReferenceHierarchy,
  resolveYugiohSealedProductSetReference,
} from "./runtime";
import { tcgdexPokemonTcgProviderProfile } from "./provider-integration-profiles";
import tcgdexNormalFixture from "./__fixtures__/tcgdex/normal.json";
import { catalogProviderIntegrationProfileVersions } from "./providers/registry";
import {
  context,
  createChangedObservationRefreshHarness,
  createReferencePreloadHarness,
  lorcanaCardPrintObservation,
  lorcanaSetReferenceObservation,
  magicCardPrintObservation,
  magicSetReferenceObservation,
  magicSealedProductObservation,
  onePieceCardPrintObservation,
  onePieceSealedProductObservation,
  onePieceSetReferenceObservation,
  pokemonObservation,
} from "./seeding/runtime-test-harness";
import { requireCatalogProviderSourceObservation } from "./promotion/provider-source-observation-normalizer";
import { ygojsonYugiohSetReferenceSourceObservationMappingContract } from "./providers/ygojson/executable-mapping-contract";
import { syntheticCurrentCatalogItem } from "./seeding/synthetic-display-identity-queryable";
import { buildCatalogScopeRegistryProjectionHandlers } from "../../scope-registry/read-model/projection";

describe("source observation runtime: promotion and reapply", () => {
  it("product contents promotion forwards its captured version and propagates conflict", async () => {
    const store = createInMemoryEventStore();
    const query = async <T>(sql: string, params?: readonly unknown[]) => {
      if (sql.includes("FROM catalog_items"))
        return {
          rows: [
            {
              catalog_item_id: params?.[0],
              status: "active",
              blueprint_id: "bp_plain",
              dimension_rules: [],
              canonical_dimension_order: [],
            },
          ] as T[],
        };
      if (sql.includes("FROM catalog_product_content_types"))
        return {
          rows: [
            {
              content_type_id: "pct_card",
              key: "card",
              display_name: { defaultLocale: "en", values: { en: "Card" } },
              status: "active",
              sort_order: 10,
              discovery_search_weight: null,
            },
          ] as T[],
        };
      return { rows: [] as T[] };
    };
    const productContents = createProductContentRuntime({
      db: { query },
      eventStore: store.eventStore,
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
    });
    const input = {
      containerCatalogItemId: "cat_existing" as never,
      expectedVersion: 0,
      lines: [{ containedCatalogItemId: "cat_card" as never, contentTypeId: "pct_card", quantity: 1 }],
    };
    await productContents.replaceProductContents(input, context);
    const originalRead = productContents.readProductContentsAuthoringState;
    const originalReplace = productContents.replaceProductContents;
    const read = vi.spyOn(productContents, "readProductContentsAuthoringState");
    const replace = vi.spyOn(productContents, "replaceProductContents");
    const normalized = {
      ...pokemonObservation({ expansionName: "Ascended Heroes Updated", seriesName: "Mega Evolution" }),
      productContentsPromotion: {
        lines: [{ containedCatalogItemId: "cat_card", contentTypeId: "pct_card", quantity: 3 }],
      },
    };
    const harness = createChangedObservationRefreshHarness({ normalized });
    const services = createSourceObservationRuntime(
      harness.deps,
      harness.items,
      harness.referenceData,
      undefined,
      undefined,
      undefined,
      null,
      productContents,
    );
    await expect(services.promoteObservation({ observationId: "obs_changed", context })).resolves.toMatchObject({
      catalogItemId: "cat_existing",
    });
    expect(read).toHaveBeenCalledExactlyOnceWith("cat_existing", undefined);
    expect(replace).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        containerCatalogItemId: "cat_existing",
        expectedVersion: 2,
        lines: [expect.objectContaining({ quantity: 3, containedCatalogItemId: "cat_card" })],
      }),
      context,
    );
    expect(store.readAllEvents()).toHaveLength(4);

    read.mockClear();
    replace.mockClear();
    read.mockImplementationOnce(async (...args) => {
      const captured = await originalRead(...args);
      await originalReplace(
        { ...input, expectedVersion: captured.version, lines: [{ ...input.lines[0]!, quantity: 7 }] },
        context,
      );
      return captured;
    });
    const conflictingHarness = createChangedObservationRefreshHarness({ normalized });
    const conflictingServices = createSourceObservationRuntime(
      conflictingHarness.deps,
      conflictingHarness.items,
      conflictingHarness.referenceData,
      undefined,
      undefined,
      undefined,
      null,
      productContents,
    );
    await expect(
      conflictingServices.promoteObservation({ observationId: "obs_changed", context }),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });
    expect(read).toHaveBeenCalledExactlyOnceWith("cat_existing", undefined);
    expect(replace).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedVersion: 4 }), context);
    expect(store.readAllEvents()).toHaveLength(6);
    await expect(originalRead("cat_existing")).resolves.toMatchObject({ version: 6, lines: [{ quantity: 7 }] });
    expect(
      conflictingHarness.appendedSourceEvents.some(
        (event) => event.eventType === "catalog.source-observation.promoted",
      ),
    ).toBe(false);
  });

  it("resolves exactly one YGOJSON boxed Set Reference Record and blocks missing or ambiguous evidence", async () => {
    const normalized = yugiohSealedProductObservation();
    const resolved = await resolveYugiohSealedProductSetReference({
      deps: yugiohReferenceResolutionDeps(["ref_yugioh_set_lob"]),
      normalized,
    });

    expect(resolved).toEqual({
      targetReferenceRecordId: "ref_yugioh_set_lob",
      referenceRecordIdsByTypeKey: { set: "ref_yugioh_set_lob" },
    });
    await expect(
      resolveYugiohSealedProductSetReference({
        deps: yugiohReferenceResolutionDeps([]),
        normalized: yugiohSealedProductObservation({ boxOfSetEvidence: [] }),
      }),
    ).rejects.toThrow("no Yu-Gi-Oh! Set Reference Record id was observed");
    await expect(
      resolveYugiohSealedProductSetReference({
        deps: yugiohReferenceResolutionDeps([]),
        normalized,
      }),
    ).rejects.toThrow("Set Reference Record '11111111-1111-4111-8111-111111111111' is missing");
    await expect(
      resolveYugiohSealedProductSetReference({
        deps: yugiohReferenceResolutionDeps([]),
        normalized: yugiohSealedProductObservation({ boxOfSetEvidence: ["set-a", "set-b"] }),
      }),
    ).rejects.toThrow("resolves ambiguously to 2 Yu-Gi-Oh! sets");
    await expect(
      resolveYugiohSealedProductSetReference({
        deps: yugiohReferenceResolutionDeps(["ref_yugioh_set_lob_a", "ref_yugioh_set_lob_b"]),
        normalized,
      }),
    ).rejects.toThrow("is ambiguous (2 matches)");
  });

  it("gives a YGOJSON sealed product without boxed Set evidence its accepted scope's Set", async () => {
    const referenceRecordId = "ref_scope_set" as ReferenceRecordId;
    const resolve = (typeKey: string) =>
      resolveYugiohSealedProductSetReference({
        deps: yugiohReferenceResolutionDeps([]),
        normalized: yugiohSealedProductObservation({ boxOfSetEvidence: [] }),
        scopeRecord: { referenceRecordId, typeKey, attributes: {} },
      });

    await expect(resolve("set")).resolves.toEqual({
      targetReferenceRecordId: referenceRecordId,
      referenceRecordIdsByTypeKey: { set: referenceRecordId },
    });
    await expect(resolve("product-line")).rejects.toThrow("no Yu-Gi-Oh! Set Reference Record id was observed");
  });

  it("preloads and reuses TCGdex reference records by provider attributes", async () => {
    const harness = createReferencePreloadHarness();

    const firstExpansionReferenceId = await ensurePokemonReferenceHierarchy({
      deps: harness.deps,
      referenceData: harness.referenceData,
      profile: tcgdexPokemonTcgProviderProfile,
      normalized: pokemonObservation({
        expansionName: "Ascended Heroes",
        seriesName: "Mega Evolution",
      }),
      context,
    });
    const translatedExpansionReferenceId = await ensurePokemonReferenceHierarchy({
      deps: harness.deps,
      referenceData: harness.referenceData,
      profile: tcgdexPokemonTcgProviderProfile,
      normalized: pokemonObservation({
        expansionName: "Heros Ascendidos",
        seriesName: "Mega Evolucion",
      }),
      context,
    });

    expect(translatedExpansionReferenceId).toBe(firstExpansionReferenceId);
    expect(harness.referenceRecordsByProviderAttribute("series", "tcgdex-series-id", "me")).toHaveLength(1);
    expect(harness.referenceRecordsByProviderAttribute("expansion", "tcgdex-set-id", "me02.5")).toHaveLength(1);
    expect(
      harness.referenceRecordCreateCommands.filter(
        (command) => command.typeKey === "series" && command.attributes?.["tcgdex-series-id"] === "me",
      ),
    ).toHaveLength(1);
    expect(
      harness.referenceRecordCreateCommands.filter(
        (command) => command.typeKey === "expansion" && command.attributes?.["tcgdex-set-id"] === "me02.5",
      ),
    ).toHaveLength(1);
    expect(harness.projectorRuns()).toBe(0);
  });

  it("provisions TCGdex references for localized expansion names", async () => {
    const harness = createReferencePreloadHarness();

    const expansionReferenceId = await ensurePokemonReferenceHierarchy({
      deps: harness.deps,
      referenceData: harness.referenceData,
      profile: tcgdexPokemonTcgProviderProfile,
      normalized: {
        ...pokemonObservation({
          expansionName: "超電ブレイカー",
          seriesName: "Scarlet & Violet",
        }),
        languageCode: "ja",
        setId: "SV8",
        expansionId: "SV8",
        seriesId: "SV",
      },
      context,
    });

    expect(expansionReferenceId).toBe("ref_tcgdex_expansion_ja_sv8");
    expect(harness.referenceRecordCreateCommands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          typeKey: "expansion",
          key: "ja-sv8",
          name: expect.objectContaining({ values: { en: "超電ブレイカー" } }),
          attributes: expect.objectContaining({ "tcgdex-set-id": "SV8", "language-editions": ["ja"] }),
        }),
      ]),
    );
  });

  describe("display identity validation before any Catalog write", () => {
    const degradedIdentity = { templates: [] };

    it("fails a degraded promotion with a bounded reason and writes nothing, then promotes normally after repair", async () => {
      const degraded = createChangedObservationRefreshHarness({ displayIdentity: degradedIdentity });
      const degradedServices = createSourceObservationRuntime(degraded.deps, degraded.items, degraded.referenceData);

      const blocked = await degradedServices.promoteObservations({ observationIds: ["obs_changed"], context });

      expect(blocked.outcomes).toEqual([
        {
          observationId: "obs_changed",
          status: "failed",
          catalogItemId: null,
          reason: "No display template targets this item.",
        },
      ]);
      // No partial writes: neither the Catalog Item stream nor the observation stream moved.
      expect(degraded.itemCommands).toEqual([]);
      expect(degraded.appendedSourceEvents).toEqual([]);

      // Repaired data: a fresh re-plan against the repaired read model resolves
      // and takes the normal path with the resolver outcome bound in.
      const repaired = createChangedObservationRefreshHarness();
      const repairedServices = createSourceObservationRuntime(repaired.deps, repaired.items, repaired.referenceData);
      const promoted = await repairedServices.promoteObservations({ observationIds: ["obs_changed"], context });

      expect(promoted.outcomes).toEqual([
        { observationId: "obs_changed", status: "promoted", catalogItemId: "cat_existing", reason: null },
      ]);
      expect(repaired.itemCommands[0]?.command.type).toBe("ReviseCatalogItemMetadata");
      expect(repaired.appendedSourceEvents).toContainEqual(
        expect.objectContaining({
          eventType: "catalog.source-observation.promoted",
          payload: expect.objectContaining({ promotionPlanFingerprint: expect.any(String) }),
        }),
      );
    });

    it("promotes a degraded identity as draft only by explicit choice and never onto a published item", async () => {
      const draft = createChangedObservationRefreshHarness({ displayIdentity: degradedIdentity });
      const draftServices = createSourceObservationRuntime(draft.deps, draft.items, draft.referenceData);
      const explicitFalse = await draftServices.promoteObservations({
        observationIds: ["obs_changed"],
        context,
        promoteAsDraft: false,
      });
      expect(explicitFalse.outcomes[0]).toMatchObject({ status: "failed" });
      expect(draft.itemCommands).toEqual([]);

      const promoted = await draftServices.promoteObservations({
        observationIds: ["obs_changed"],
        context,
        promoteAsDraft: true,
      });
      expect(promoted.outcomes).toEqual([
        { observationId: "obs_changed", status: "promoted", catalogItemId: "cat_existing", reason: null },
      ]);
      expect(draft.itemCommands.map((entry) => entry.command.type)).toContain("ReviseCatalogItemMetadata");
      expect(draft.itemCommands.map((entry) => entry.command.type)).not.toContain("PublishCatalogItem");

      const published = createChangedObservationRefreshHarness({
        displayIdentity: {
          ...degradedIdentity,
          currentItems: [syntheticCurrentCatalogItem({ catalog_item_id: "cat_existing", status: "active" })],
        },
      });
      const publishedServices = createSourceObservationRuntime(
        published.deps,
        published.items,
        published.referenceData,
      );
      const refused = await publishedServices.promoteObservations({
        observationIds: ["obs_changed"],
        context,
        promoteAsDraft: true,
      });
      expect(refused.outcomes[0]).toMatchObject({
        status: "failed",
        reason: "No display template targets this item.",
      });
      expect(published.itemCommands).toEqual([]);
    });

    it("previews per-observation identity diagnostics read-only, with no reference creation or command execution", async () => {
      const harness = createChangedObservationRefreshHarness({ displayIdentity: degradedIdentity });
      const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

      const preview = await services.previewPromoteObservations({ observationIds: ["obs_changed"] });
      const draftPreview = await services.previewPromoteObservations({
        observationIds: ["obs_changed"],
        promoteAsDraft: true,
      });

      expect(preview.validation).toEqual({
        promoteAsDraft: false,
        pageLimit: 100,
        coveredObservationIds: ["obs_changed"],
        coverage: "complete",
        continuation: null,
        diagnostics: [
          {
            observationId: "obs_changed",
            code: "display-identity-unresolvable",
            path: "displayIdentity",
            diagnosticText: "No display template targets this item.",
            blocking: true,
            displayIdentity: {
              missingTokens: ["template"],
              templateKey: null,
              templateTargetKind: null,
              templateTargetId: null,
              templateReason: "no-targeted-template",
            },
          },
        ],
      });
      expect(draftPreview.validation.diagnostics[0]).toMatchObject({
        code: "display-identity-unresolvable",
        blocking: false,
      });
      expect(harness.itemCommands).toEqual([]);
      expect(harness.appendedSourceEvents).toEqual([]);
      expect(harness.referenceRecordCreateCommands).toEqual([]);
    });

    it("reports a preview preflight failure as a bounded class without copying the exception text", async () => {
      // A provider without Catalog Item promotion support throws inside the
      // preview; the preview must surface only the bounded diagnostic class.
      const harness = createChangedObservationRefreshHarness({
        providerKey: "scryfall",
        status: "observed",
        promotedCatalogItemId: null,
        normalized: {
          ...pokemonObservation({ expansionName: "Prismatic Evolutions", seriesName: "Scarlet & Violet" }),
          externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:610001" }],
        },
      });
      const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

      const preview = await services.previewPromoteObservations({ observationIds: ["obs_changed"] });

      expect(preview.validation.diagnostics).toEqual([
        {
          observationId: "obs_changed",
          code: "runtime-preflight-failed",
          path: "observation",
          diagnosticText: "Promotion preflight could not validate this observation.",
          blocking: true,
        },
      ]);
      expect(JSON.stringify(preview)).not.toContain("does not support");
      expect(harness.itemCommands).toEqual([]);
    });
  });

  it("promotes changed observations by refreshing the linked Catalog Item", async () => {
    const harness = createChangedObservationRefreshHarness();
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: "cat_existing",
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "ReviseCatalogItemMetadata",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.itemCommands).not.toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({ type: "CreateCatalogItem" }),
      }),
    );
    expect(harness.itemCommands[0]?.command).toMatchObject({
      type: "ReviseCatalogItemMetadata",
      title: {
        values: {
          en: "Furret",
        },
      },
      subtitle: {
        values: {
          en: "",
        },
      },
    });
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "LinkExternalProductReference",
          providerKey: "tcgdex",
          externalKey: "en:me02.5-136:reverse-holo",
        }),
      }),
    );
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.promoted",
        payload: expect.objectContaining({
          catalogItemId: "cat_existing",
        }),
      }),
    );
    expect(harness.projectorRuns()).toBe(0);
  });

  it("promotes observed observations by refreshing an existing Catalog Item linked to the same source", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "observed",
      promotedCatalogItemId: null,
      reusableCatalogItemId: "cat_existing_source",
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: "cat_existing_source",
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "ReviseCatalogItemMetadata",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.itemCommands).not.toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({ type: "CreateCatalogItem" }),
      }),
    );
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.promoted",
        payload: expect.objectContaining({
          catalogItemId: "cat_existing_source",
        }),
      }),
    );
  });

  it("promotes observed observations by refreshing an existing Catalog Item linked to the same TCGplayer Product ID", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "observed",
      promotedCatalogItemId: null,
      reusableExternalCatalogItemIds: ["cat_existing_tcgplayer_product"],
      normalized: {
        ...pokemonObservation({
          expansionName: "Prismatic Evolutions",
          seriesName: "Scarlet & Violet",
        }),
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:610001" }],
      },
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: "cat_existing_tcgplayer_product",
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "ReviseCatalogItemMetadata",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "LinkExternalCatalogItemReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.itemCommands).not.toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({ type: "CreateCatalogItem" }),
      }),
    );
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        streamId: "catalog.item-cat_existing_tcgplayer_product",
        command: expect.objectContaining({
          type: "LinkExternalCatalogItemReference",
          providerKey: "tcgplayer",
          externalKey: "product:610001",
        }),
      }),
    );
  });

  it("blocks future provider observations through the same TCGplayer Product ID reference instead of using another provider's compatible profile", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "scryfall",
      status: "observed",
      promotedCatalogItemId: null,
      reusableExternalCatalogItemIds: ["cat_existing_scryfall_tcgplayer"],
      normalized: {
        ...pokemonObservation({
          expansionName: "Prismatic Evolutions",
          seriesName: "Scarlet & Violet",
        }),
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:610001" }],
      },
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await expect(
      services.promoteObservation({
        observationId: "obs_changed",
        context,
      }),
    ).rejects.toThrow("Provider 'scryfall' does not support Catalog Item promotion.");
    expect(harness.itemCommands).toEqual([]);
  });

  it("blocks a Japanese card whose expansion name has no reference key when two active items already share its print", async () => {
    // TCGdex keys expansion records by provider id and language; トリプレットビート normalizes to an empty name key.
    const normalized = {
      ...pokemonObservation({
        expansionName: "トリプレットビート",
        seriesName: "スカーレット&バイオレット",
        name: "ニャオハ",
      }),
      languageCode: "ja",
      cardNumber: "001",
      setId: "sv1a",
      expansionId: "sv1a",
      seriesId: "sv",
    };
    const harness = createChangedObservationRefreshHarness({
      status: "observed",
      promotedCatalogItemId: null,
      externalKey: "ja:sv1a-001:reverse-holo",
      // No expansion record is projected yet; read-only resolution still names the one promotion provisions.
      referenceRecordRows: [],
      normalized,
    });
    const duplicateOperands: unknown[][] = [];
    const db = harness.deps.db;
    const deps = {
      ...harness.deps,
      db: {
        query: async <T>(sql: string, values: readonly unknown[] = []) => {
          if (sql.includes("FROM catalog_items AS item") && sql.includes("item.status NOT IN")) {
            duplicateOperands.push([...values]);
            // Only items in the promotion's own expansion record are duplicates.
            const sameExpansion = JSON.stringify(values).includes("ref_tcgdex_expansion_ja_sv1a");
            const ids = sameExpansion ? ["cat_ja_a", "cat_ja_b"] : [];
            return { rowCount: ids.length, rows: ids.map((catalog_item_id) => ({ catalog_item_id })) as T[] };
          }
          return db.query<T>(sql, values);
        },
      },
    } as typeof harness.deps;
    const services = createSourceObservationRuntime(deps, harness.items, harness.referenceData);

    const refusal = await services
      .promoteObservation({ observationId: "obs_changed", context })
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe(
      "Multiple Catalog Items match this Source Observation's deterministic card evidence.",
    );
    // The lookup used the expansion record the promotion resolves, by provider id and language.
    expect(duplicateOperands).toHaveLength(1);
    expect(duplicateOperands[0]).toContain(
      JSON.stringify([{ fieldId: "fld_expansion", value: { referenceId: "ref_tcgdex_expansion_ja_sv1a" } }]),
    );
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("previews the same Japanese duplicate block the promotion applies", async () => {
    const { harness, deps, duplicateOperands } = japaneseDuplicateHarness();
    const services = createSourceObservationRuntime(deps, harness.items, harness.referenceData);

    const preview = await services.previewPromoteObservations({ observationIds: ["obs_changed"] });

    expect(preview.validation.diagnostics).toContainEqual(
      expect.objectContaining({
        observationId: "obs_changed",
        code: "ambiguous-duplicate-candidates",
        path: "duplicatePrevention",
        blocking: true,
      }),
    );
    expect(duplicateOperands).toHaveLength(1);
    expect(duplicateOperands[0]).toContain(
      JSON.stringify([{ fieldId: "fld_expansion", value: { referenceId: "ref_tcgdex_expansion_ja_sv1a" } }]),
    );
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("previews duplicate-prevention candidates for a Japanese card payload in its resolved expansion record", async () => {
    const { harness, deps, duplicateOperands } = japaneseDuplicateHarness();
    const services = createSourceObservationRuntime(deps, harness.items, harness.referenceData);
    const tcgdexCardProfileVersion = catalogProviderIntegrationProfileVersions.find(
      (version) => version.providerKey === "tcgdex" && version.profileKey === "pokemon-tcg" && version.active,
    )!;
    expect(tcgdexCardProfileVersion).toBeDefined();

    const preview = await services.previewDuplicatePreventionCandidates({
      providerKey: "tcgdex",
      profileKey: tcgdexCardProfileVersion.profileKey,
      profileVersion: tcgdexCardProfileVersion.profileVersion,
      payload: {
        ...tcgdexNormalFixture,
        observationId: "tcgdex_ja_sv1a_001_standard",
        externalKey: "ja:sv1a-001",
        sourceUrl: "https://api.tcgdex.net/v2/ja/cards/sv1a-001",
        languageCode: "ja",
        card: { ...tcgdexNormalFixture.card, name: "ニャオハ" },
        set: { id: "sv1a", name: "トリプレットビート" },
        seriesName: "スカーレット&バイオレット",
        sourceImageUrls: [],
        mergeIdentity: { ...tcgdexNormalFixture.mergeIdentity, setId: "sv1a" },
        externalCatalogItemReferences: [],
        catalogHashMaterial: { ...tcgdexNormalFixture.catalogHashMaterial, id: "sv1a-001", setId: "sv1a" },
      },
    });

    expect(preview).toMatchObject({
      status: "blocked",
      candidateCount: 2,
      candidateCatalogItemIds: ["cat_ja_a", "cat_ja_b"],
    });
    expect(duplicateOperands).toHaveLength(1);
    expect(duplicateOperands[0]).toContain(
      JSON.stringify([{ fieldId: "fld_expansion", value: { referenceId: "ref_tcgdex_expansion_ja_sv1a" } }]),
    );
    expect(harness.itemCommands).toEqual([]);
  });

  it("blocks promotion when external Catalog Item references match multiple Catalog Items", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "observed",
      promotedCatalogItemId: null,
      reusableExternalCatalogItemIds: ["cat_existing_a", "cat_existing_b"],
      normalized: {
        ...pokemonObservation({
          expansionName: "Prismatic Evolutions",
          seriesName: "Scarlet & Violet",
        }),
        externalCatalogItemReferences: [
          { providerKey: "tcgplayer", externalKey: "product:610001" },
          { providerKey: "cardmarket", externalKey: "product:700001" },
        ],
      },
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await expect(
      services.promoteObservation({
        observationId: "obs_changed",
        context,
      }),
    ).rejects.toThrow("Multiple Catalog Items match this Source Observation's external catalog item references.");
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("promotes observed observations by refreshing one deterministic Catalog Item match", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "observed",
      promotedCatalogItemId: null,
      deterministicCatalogItemIds: ["cat_existing_deterministic"],
      normalized: pokemonObservation({
        expansionName: "Prismatic Evolutions",
        seriesName: "Scarlet & Violet",
        cardNumber: "131",
        name: "Eevee ex",
        cardVariantLabel: "Standard Set Foil",
        cardVariantKey: "holofoil",
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: "cat_existing_deterministic",
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "ReviseCatalogItemMetadata",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.itemCommands).not.toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({ type: "CreateCatalogItem" }),
      }),
    );
  });

  it("blocks promotion when deterministic card evidence matches multiple Catalog Items", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "observed",
      promotedCatalogItemId: null,
      deterministicCatalogItemIds: ["cat_existing_a", "cat_existing_b"],
      normalized: pokemonObservation({
        expansionName: "Prismatic Evolutions",
        seriesName: "Scarlet & Violet",
        cardNumber: "131",
        name: "Eevee ex",
        cardVariantLabel: "Standard Set Foil",
        cardVariantKey: "holofoil",
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await expect(
      services.promoteObservation({
        observationId: "obs_changed",
        context,
      }),
    ).rejects.toThrow("Multiple Catalog Items match this Source Observation's deterministic card evidence.");
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("promotes Magic card-print observations by refreshing one deterministic Catalog Item match", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "scryfall",
      externalKey: "card:0000579f-7b35-4ed3-b44c-db2a538066fe",
      sourceUrl: "https://api.scryfall.com/cards/0000579f-7b35-4ed3-b44c-db2a538066fe",
      sourceProfileKey: "mtg-card-print-reference-data",
      sourceProfileVersion: "2026.06.19",
      sourceMappingFingerprint: "fingerprint:scryfall:2026.06.19",
      status: "observed",
      promotedCatalogItemId: null,
      deterministicCatalogItemIds: ["cat_existing_magic_print"],
      normalized: magicCardPrintObservation({ externalCatalogItemReferences: [] }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: "cat_existing_magic_print",
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "ReviseCatalogItemMetadata",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        streamId: "catalog.item-cat_existing_magic_print",
        command: expect.objectContaining({
          type: "LinkExternalProductReference",
          providerKey: "scryfall",
          externalKey: "en:card:0000579f-7b35-4ed3-b44c-db2a538066fe",
        }),
      }),
    );
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.promoted",
        payload: expect.objectContaining({
          catalogItemId: "cat_existing_magic_print",
          promotionProfileKey: "mtg-card-print-reference-data",
          promotionProfileVersion: "2026.06.19",
        }),
      }),
    );
  });

  it("blocks Magic promotion when deterministic identity evidence matches multiple Catalog Items", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "scryfall",
      externalKey: "card:0000579f-7b35-4ed3-b44c-db2a538066fe",
      sourceProfileKey: "mtg-card-print-reference-data",
      sourceProfileVersion: "2026.06.19",
      sourceMappingFingerprint: "fingerprint:scryfall:2026.06.19",
      status: "observed",
      promotedCatalogItemId: null,
      deterministicCatalogItemIds: ["cat_existing_magic_a", "cat_existing_magic_b"],
      normalized: magicCardPrintObservation({ externalCatalogItemReferences: [] }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await expect(
      services.promoteObservation({
        observationId: "obs_changed",
        context,
      }),
    ).rejects.toThrow("Multiple Catalog Items match this Source Observation's deterministic Magic identity evidence.");
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("promotes MTGJSON Magic set-reference observations into Reference Records", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "mtgjson",
      externalKey: "set:TSP",
      sourceUrl: "https://mtgjson.com/api/v5/TSP.json",
      sourceProfileKey: "mtg-set-reference-data",
      sourceProfileVersion: "2026.06.19",
      sourceMappingFingerprint: "fingerprint:mtgjson:set:2026.06.19",
      status: "observed",
      promotedCatalogItemId: null,
      normalized: magicSetReferenceObservation(),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: null,
      referenceRecordId: "ref_tsp",
    });
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.reference-promoted",
        payload: expect.objectContaining({
          referenceRecordId: "ref_tsp",
          promotionProfileKey: "mtg-set-reference-data",
          promotionProfileVersion: "2026.06.19",
          promotionPlanFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        }),
      }),
    );
  });

  it("promotes YGOJSON Yu-Gi-Oh set-reference observations into Reference Records", async () => {
    const fixture = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL("./__fixtures__/ygojson-yugioh-set-reference-data/beginners-edition-2.json", import.meta.url),
        ),
        "utf8",
      ),
    );
    const normalized = requireCatalogProviderSourceObservation({
      contract: ygojsonYugiohSetReferenceSourceObservationMappingContract,
      payload: fixture,
      observedAt: "2026-10-18T19:00:00.000Z",
    }).normalized;
    const harness = createChangedObservationRefreshHarness({
      providerKey: "ygojson",
      externalKey: "set:000f0093-1847-4db7-a315-5bd07f055c7a",
      sourceProfileKey: "yugioh-set-reference-data",
      sourceProfileVersion: "2026.10.25",
      sourceMappingFingerprint: "fingerprint:ygojson:set:2026.10.25",
      status: "observed",
      promotedCatalogItemId: null,
      referenceRecordRows: [
        {
          referenceRecordId: "ref_seed_yu_gi_oh_official_card_game",
          typeKey: "product-line",
          key: "yu-gi-oh-official-card-game",
        },
      ],
      persistReferenceDataEvents: true,
      normalized,
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({ observationId: "obs_changed", context });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: null,
      referenceRecordId: "ref_ygojson_set_000f0093_1847_4db7_a315_5bd07f055c7a",
    });
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.reference-promoted",
        payload: expect.objectContaining({
          referenceRecordId: "ref_ygojson_set_000f0093_1847_4db7_a315_5bd07f055c7a",
          promotionProfileKey: "yugioh-set-reference-data",
          promotionProfileVersion: "2026.10.25",
        }),
      }),
    );

    const projectedRows = new Map<string, Record<string, unknown>>();
    const projectionQuery = async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("reference_record_id = ANY")) {
        const ids = Array.isArray(params[0]) ? (params[0] as readonly string[]) : [];
        return {
          rows: ids
            .map((id) => projectedRows.get(id))
            .filter((row): row is Record<string, unknown> => row !== undefined),
        };
      }
      if (/INSERT\s+INTO\s+catalog_scope_records/.test(sql)) {
        projectedRows.set(String(params[4]), {
          scope_record_id: params[0],
          product_domain: params[1],
          scope_kind: params[2],
          reference_record_id: params[4],
          parent_scope_record_id: params[8] ?? null,
          product_line_scope_record_id: params[9] ?? null,
          series_scope_record_id: params[10] ?? null,
          lifecycle_status: params[16] ?? "draft",
        });
      } else if (/UPDATE\s+catalog_scope_records/.test(sql)) {
        const row = projectedRows.get(String(params[0]));
        if (row) row.lifecycle_status = params[1];
      }
      return { rows: [] };
    };
    const handlers = buildCatalogScopeRegistryProjectionHandlers({ query: projectionQuery });
    for (const streamId of [
      "catalog.reference-record-ref_seed_yu_gi_oh_official_card_game",
      "catalog.reference-record-ref_ygojson_set_000f0093_1847_4db7_a315_5bd07f055c7a",
    ]) {
      for (const event of await harness.deps.eventStore.readStream({ streamId })) {
        const handler = handlers[event.eventType];
        if (handler)
          await handler({ streamId, data: event.payload, timing: { recordedAt: "2026-10-18T19:00:00.000Z" } } as never);
      }
    }
    expect(projectedRows.get("ref_ygojson_set_000f0093_1847_4db7_a315_5bd07f055c7a")).toMatchObject({
      product_domain: "yugioh",
      scope_kind: "set",
      lifecycle_status: "active",
      parent_scope_record_id: "ref_seed_yu_gi_oh_official_card_game",
    });
  });

  it("reapplies YGOJSON set-reference observations after normalized-evidence chunk rehydration", async () => {
    const fixture = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL("./__fixtures__/ygojson-yugioh-set-reference-data/beginners-edition-2.json", import.meta.url),
        ),
        "utf8",
      ),
    );
    const observation = requireCatalogProviderSourceObservation({
      contract: ygojsonYugiohSetReferenceSourceObservationMappingContract,
      payload: fixture,
      observedAt: "2026-10-18T19:00:00.000Z",
    });
    const events = decideSourceObservation(initialSourceObservationState, {
      type: "RecordSourceObservation",
      ...observation,
    });
    expect(events.some((event) => event.type === "catalog.source-observation.normalized-evidence-chunk-recorded")).toBe(
      true,
    );
    const rehydrated = events.reduce(evolveSourceObservation, initialSourceObservationState);
    expect(rehydrated.normalized).toEqual(observation.normalized);
    expect(rehydrated.pendingNormalizedEvidenceChunks).toBeNull();
    expect(rehydrated.pendingSourcePayloadChunks).toBeNull();

    const harnessFor = (normalized: typeof observation.normalized) =>
      createChangedObservationRefreshHarness({
        providerKey: "ygojson",
        externalKey: "set:000f0093-1847-4db7-a315-5bd07f055c7a",
        sourceProfileKey: "yugioh-set-reference-data",
        sourceProfileVersion: "2026.10.25",
        sourceMappingFingerprint: "fingerprint:ygojson:set:2026.10.25",
        status: "promoted",
        promotedCatalogItemId: null,
        promotedReferenceRecordId: "ref_ygojson_set_000f0093_1847_4db7_a315_5bd07f055c7a",
        referenceRecordRows: [
          {
            referenceRecordId: "ref_seed_yu_gi_oh_official_card_game",
            typeKey: "product-line",
            key: "yu-gi-oh-official-card-game",
          },
        ],
        persistReferenceDataEvents: true,
        normalized,
      });
    const inlineHarness = harnessFor(observation.normalized);
    const rehydratedHarness = harnessFor(rehydrated.normalized!);
    const inlineServices = createSourceObservationRuntime(
      inlineHarness.deps,
      inlineHarness.items,
      inlineHarness.referenceData,
    );
    const rehydratedServices = createSourceObservationRuntime(
      rehydratedHarness.deps,
      rehydratedHarness.items,
      rehydratedHarness.referenceData,
    );
    const inlineResult = await inlineServices.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "original-source-profile",
    });
    const rehydratedResult = await rehydratedServices.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "original-source-profile",
    });

    expect(rehydratedResult).toEqual(inlineResult);
    expect(rehydratedResult).toMatchObject({ requested: 1, reapplied: 1, failed: 0, skipped: 0 });
    expect(rehydratedHarness.referenceRecordCreateCommands).toEqual(inlineHarness.referenceRecordCreateCommands);
    expect(rehydratedHarness.referenceRecordCreateCommands).toContainEqual(
      expect.objectContaining({
        referenceRecordId: "ref_ygojson_set_000f0093_1847_4db7_a315_5bd07f055c7a",
        relationships: expect.arrayContaining([
          { referenceId: "ref_seed_yu_gi_oh_official_card_game", relationshipType: "part-of" },
        ]),
      }),
    );
    expect(rehydratedHarness.itemCommands).toEqual([]);
    expect(rehydrated.normalized).toMatchObject({
      localeEvidence: (observation.normalized as Record<string, unknown>).localeEvidence,
      cardPrintEvidence: (observation.normalized as Record<string, unknown>).cardPrintEvidence,
    });
    const inlinePlan = inlineHarness.appendedSourceEvents.find(
      (event) => event.eventType === "catalog.source-observation.reference-promotion-plan-recorded",
    );
    const rehydratedPlan = rehydratedHarness.appendedSourceEvents.find(
      (event) => event.eventType === "catalog.source-observation.reference-promotion-plan-recorded",
    );
    expect(rehydratedPlan?.payload).toMatchObject({
      referenceRecordId: "ref_ygojson_set_000f0093_1847_4db7_a315_5bd07f055c7a",
      promotionPlanFingerprint: inlinePlan?.payload.promotionPlanFingerprint,
    });
    expect(rehydratedPlan?.payload.promotionPlanFingerprint).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("promotes Scrydex One Piece set-reference observations into Reference Records", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "scrydex",
      externalKey: "set:op01",
      sourceUrl: "https://api.scrydex.example/onepiece/v1/expansions/op01",
      sourceProfileKey: "scrydex-one-piece-set-reference",
      sourceProfileVersion: "2026.06.22",
      sourceMappingFingerprint: "fingerprint:scrydex:one-piece-set:2026.06.22",
      status: "observed",
      promotedCatalogItemId: null,
      normalized: onePieceSetReferenceObservation(),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: null,
      referenceRecordId: "ref_op01",
    });
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.reference-promoted",
        payload: expect.objectContaining({
          referenceRecordId: "ref_op01",
          promotionProfileKey: "one-piece-set-reference-data",
          promotionProfileVersion: "2026.06.22",
        }),
      }),
    );
  });

  it("promotes LorcanaJSON set-reference observations into Reference Records", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "lorcanajson",
      externalKey: "set:TFC",
      sourceUrl: "https://lorcanajson.org/files/current/en/sets/setdata.TFC.json",
      sourceProfileKey: "lorcana-set-reference-data",
      sourceProfileVersion: "2026.06.23",
      sourceMappingFingerprint: "fingerprint:lorcanajson:lorcana-set:2026.06.23",
      status: "observed",
      promotedCatalogItemId: null,
      normalized: lorcanaSetReferenceObservation(),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: null,
      referenceRecordId: "ref_tfc",
    });
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.reference-promoted",
        payload: expect.objectContaining({
          referenceRecordId: "ref_tfc",
          promotionProfileKey: "lorcana-set-reference-data",
          promotionProfileVersion: "2026.06.23",
          promotionPlanFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        }),
      }),
    );
  });

  it("refuses set-reference promotion on a poisoned Reference Record history before any receipt", async () => {
    // SYNTHETIC poison: the discovered Set history carries a second published
    // event. The fold would still end active; the transition is illegal.
    const harness = createChangedObservationRefreshHarness({
      providerKey: "lorcanajson",
      externalKey: "set:TFC",
      sourceUrl: "https://lorcanajson.org/files/current/en/sets/setdata.TFC.json",
      sourceProfileKey: "lorcana-set-reference-data",
      sourceProfileVersion: "2026.06.23",
      sourceMappingFingerprint: "fingerprint:lorcanajson:lorcana-set:2026.06.23",
      status: "observed",
      promotedCatalogItemId: null,
      normalized: lorcanaSetReferenceObservation(),
      referenceHistoryPoison: "repeated-publish",
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    // The product-line record is provisioned ahead of the Set and is the first
    // poisoned history the hierarchy reads.
    await expect(services.promoteObservation({ observationId: "obs_changed", context })).rejects.toThrow(
      "promotion-reference-history-invalid:catalog.reference-record-ref_disney-lorcana",
    );
    expect(harness.appendedSourceEvents).toEqual([]);
    expect(harness.referenceRecordCreateCommands).toEqual([]);
    expect(harness.itemCommands).toEqual([]);
  });

  it("refuses Catalog Item promotion on a poisoned Reference Record history before any Catalog write", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "observed",
      promotedCatalogItemId: null,
      referenceHistoryPoison: "repeated-publish",
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservations({ observationIds: ["obs_changed"], context });

    expect(result.outcomes).toEqual([
      {
        observationId: "obs_changed",
        status: "failed",
        catalogItemId: null,
        reason: expect.stringContaining("promotion-reference-history-invalid:catalog.reference-record-ref_"),
      },
    ]);
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toEqual([]);
    expect(harness.referenceRecordCreateCommands).toEqual([]);
  });

  it("fails image-backed promotion before writing partial Catalog Item commands when asset storage is unavailable", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "observed",
      promotedCatalogItemId: null,
      normalized: {
        ...pokemonObservation({
          expansionName: "Mega Evolution",
          seriesName: "Mega Evolution",
        }),
        imageBaseUrl: "https://assets.tcgdex.example/me01-001",
      },
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);
    const initialItemCommandCount = harness.itemCommands.length;

    await expect(
      services.promoteObservation({
        observationId: "obs_changed",
        context,
      }),
    ).rejects.toThrow("Catalog asset storage is required to promote source observation image assets.");
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("fails current Lorcana image promotion before writing partial Catalog Item commands when asset storage is unavailable", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "lorcanajson",
      externalKey: "card:TFC:41",
      sourceUrl: "https://lorcanajson.org/files/current/en/sets/setdata.TFC.json",
      sourceProfileKey: "lorcana-card-reference-data",
      sourceProfileVersion: "2026.06.23",
      sourceMappingFingerprint: "fingerprint:lorcanajson:lorcana-card:2026.06.23",
      status: "observed",
      promotedCatalogItemId: null,
      normalized: lorcanaCardPrintObservation({
        imageUrls: ["https://images.lorcanajson.org/cards/en/1/041.webp"],
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await expect(
      services.promoteObservation({
        observationId: "obs_changed",
        context,
      }),
    ).rejects.toThrow("Catalog asset storage is required to promote source observation image assets.");
    expect(harness.itemCommands).toEqual([]);
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("promotes a Lorcana card without a picture when its address is not on a known picture host", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "lorcanajson",
      externalKey: "card:TFC:41",
      sourceUrl: "https://lorcanajson.org/files/current/en/sets/setdata.TFC.json",
      sourceProfileKey: "lorcana-card-reference-data",
      sourceProfileVersion: "2026.06.23",
      sourceMappingFingerprint: "fingerprint:lorcanajson:lorcana-card:2026.06.23",
      status: "observed",
      promotedCatalogItemId: null,
      normalized: lorcanaCardPrintObservation({
        imageUrls: ["https://tcgplayer-cdn.tcgplayer.com/product/1005010_200w.jpg"],
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);
    const originalFetch = globalThis.fetch;
    const fetcher = vi.fn<typeof globalThis.fetch>();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    globalThis.fetch = fetcher;
    const result = await services.promoteObservation({ observationId: "obs_changed", context }).finally(() => {
      globalThis.fetch = originalFetch;
    });
    const logged = warn.mock.calls.map(([line]) => String(line));
    warn.mockRestore();

    expect(result.catalogItemId).toMatch(/^cat_/);
    expect(fetcher).not.toHaveBeenCalled();
    const commands = harness.itemCommands.map((entry) => entry.command);
    expect(commands).toContainEqual({ type: "SetCatalogItemImageUrls", imageUrls: [] });
    expect(commands).toContainEqual({ type: "SetCatalogItemProductAssetSets", productAssetSets: [] });
    expect(JSON.stringify(commands)).not.toContain("tcgplayer-cdn");
    expect(logged.filter((line) => line.includes("PictureHostRefusedError"))).toHaveLength(1);
    expect(logged.join()).not.toContain("tcgplayer-cdn");
  });

  it("refreshes a Lorcana card without touching its picture when the new address is on no known picture host", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "lorcanajson",
      externalKey: "card:TFC:41",
      sourceUrl: "https://lorcanajson.org/files/current/en/sets/setdata.TFC.json",
      sourceProfileKey: "lorcana-card-reference-data",
      sourceProfileVersion: "2026.06.23",
      sourceMappingFingerprint: "fingerprint:lorcanajson:lorcana-card:2026.06.23",
      status: "changed",
      normalized: lorcanaCardPrintObservation({
        imageUrls: ["https://api.lorcana.ravensburger.com/images/en/set1/1_synthetic.jpg"],
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await services.promoteObservation({ observationId: "obs_changed", context });
    const logged = warn.mock.calls.map(([line]) => String(line));
    warn.mockRestore();

    expect(result.catalogItemId).toBe("cat_existing");
    const types = harness.itemCommands.map((entry) => entry.command.type);
    expect(types).toContain("ReviseCatalogItemMetadata");
    expect(types).not.toContain("SetCatalogItemImageUrls");
    expect(types).not.toContain("SetCatalogItemProductAssetSets");
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({ eventType: "catalog.source-observation.promoted" }),
    );
    expect(logged.filter((line) => line.includes("PictureHostRefusedError"))).toHaveLength(1);
  });

  it("reuses a partially promoted TCGdex draft Catalog Item when retrying an observed Source Observation", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "observed",
      promotedCatalogItemId: null,
      partialCatalogItemId: "cat_partial",
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: "cat_partial",
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "ReviseCatalogItemMetadata",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.itemCommands).not.toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({ type: "CreateCatalogItem" }),
      }),
    );
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.promoted",
        payload: expect.objectContaining({
          catalogItemId: "cat_partial",
        }),
      }),
    );
  });

  it("repromotes promoted observations by resyncing the linked Catalog Item", async () => {
    const harness = createChangedObservationRefreshHarness({ status: "promoted" });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result).toEqual({
      observationId: "obs_changed",
      catalogItemId: "cat_existing",
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "ReviseCatalogItemMetadata",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("treats a single promotion retry as successful when the observation was already promoted concurrently", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "changed",
      promotedCatalogItemId: "cat_existing",
      promotionCommandAlreadyApplied: { catalogItemId: "cat_existing" },
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);
    const initialItemCommandCount = harness.itemCommands.length;

    await expect(
      services.promoteObservation({
        observationId: "obs_changed",
        context,
      }),
    ).resolves.toEqual({
      observationId: "obs_changed",
      catalogItemId: "cat_existing",
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toContain("ReviseCatalogItemMetadata");
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("treats a single promotion retry as successful when the observation is already promoted before processing", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "promoted",
      promotedCatalogItemId: "cat_existing",
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await expect(
      services.promoteObservation({
        observationId: "obs_changed",
        context,
      }),
    ).resolves.toEqual({
      observationId: "obs_changed",
      catalogItemId: "cat_existing",
    });
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("treats a promotion retry as successful when the observation was already promoted concurrently", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "changed",
      promotedCatalogItemId: "cat_existing",
      promotionCommandAlreadyApplied: { catalogItemId: "cat_existing" },
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservations({
      observationIds: ["obs_changed"],
      context,
    });

    expect(result).toMatchObject({
      requested: 1,
      promoted: 1,
      skipped: 0,
      failed: 0,
      outcomes: [
        {
          observationId: "obs_changed",
          status: "promoted",
          catalogItemId: "cat_existing",
          reason: null,
        },
      ],
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toContain("ReviseCatalogItemMetadata");
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("treats a bulk promotion retry as successful when the observation is already promoted before processing", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "promoted",
      promotedCatalogItemId: "cat_existing",
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);
    const result = await services.promoteObservations({
      observationIds: ["obs_changed"],
      context,
    });

    expect(result).toMatchObject({
      requested: 1,
      promoted: 1,
      skipped: 0,
      failed: 0,
      outcomes: [
        {
          observationId: "obs_changed",
          status: "promoted",
          catalogItemId: "cat_existing",
          reason: null,
        },
      ],
    });
    expect(harness.appendedSourceEvents).toEqual([]);
  });

  it("reapplies promoted observations by refreshing the linked Catalog Item without creating a replacement", async () => {
    const harness = createChangedObservationRefreshHarness({ status: "promoted" });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "original-source-profile",
    });

    expect(result).toMatchObject({
      requested: 1,
      reapplied: 1,
      skipped: 0,
      failed: 0,
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "ReviseCatalogItemMetadata",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.itemCommands).not.toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({ type: "CreateCatalogItem" }),
      }),
    );
    expect(harness.appendedSourceEvents).toEqual([
      expect.objectContaining({
        eventType: "catalog.source-observation.promotion-plan-recorded",
        payload: expect.objectContaining({
          catalogItemId: "cat_existing",
          promotionProfileKey: "pokemon-tcg",
          promotionProfileVersion: "2026.06.03",
          promotionPlanFingerprint: expect.any(String),
        }),
      }),
    ]);
  });

  it("reapplies promoted Magic observations with the original source profile version", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "scryfall",
      externalKey: "card:0000579f-7b35-4ed3-b44c-db2a538066fe",
      sourceUrl: "https://api.scryfall.com/cards/0000579f-7b35-4ed3-b44c-db2a538066fe",
      sourceProfileKey: "mtg-card-print-reference-data",
      sourceProfileVersion: "2026.06.19",
      sourceMappingFingerprint: "fingerprint:scryfall:2026.06.19",
      status: "promoted",
      promotedCatalogItemId: "cat_existing_magic_print",
      normalized: magicCardPrintObservation({ externalCatalogItemReferences: [] }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "original-source-profile",
    });

    expect(result).toMatchObject({
      requested: 1,
      reapplied: 1,
      skipped: 0,
      failed: 0,
    });
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "ReviseCatalogItemMetadata",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.appendedSourceEvents).toEqual([
      expect.objectContaining({
        eventType: "catalog.source-observation.promotion-plan-recorded",
        payload: expect.objectContaining({
          catalogItemId: "cat_existing_magic_print",
          promotionProfileKey: "mtg-card-print-reference-data",
          promotionProfileVersion: "2026.06.19",
        }),
      }),
    ]);
  });

  describe("a refresh of an Item whose picture address an operator set", () => {
    const observations = {
      Pokemon: {},
      Magic: {
        providerKey: "scryfall",
        externalKey: "card:0000579f-7b35-4ed3-b44c-db2a538066fe",
        sourceUrl: "https://api.scryfall.com/cards/0000579f-7b35-4ed3-b44c-db2a538066fe",
        sourceProfileKey: "mtg-card-print-reference-data",
        sourceProfileVersion: "2026.06.19",
        sourceMappingFingerprint: "fingerprint:scryfall:2026.06.19",
        normalized: magicCardPrintObservation({ externalCatalogItemReferences: [] }),
      },
      "One Piece": {
        providerKey: "scrydex",
        externalKey: "sealed:op01-booster-box",
        sourceProfileKey: "scrydex-one-piece-sealed-product",
        sourceProfileVersion: "2026.06.22",
        sourceMappingFingerprint: "fingerprint:scrydex:one-piece-sealed:2026.06.22",
        normalized: onePieceSealedProductObservation(),
      },
      Lorcana: {
        providerKey: "lorcanajson",
        externalKey: "card:TFC:41",
        sourceUrl: "https://lorcanajson.org/files/current/en/sets/setdata.TFC.json",
        sourceProfileKey: "lorcana-card-reference-data",
        sourceProfileVersion: "2026.06.23",
        sourceMappingFingerprint: "fingerprint:lorcanajson:lorcana-card:2026.06.23",
        normalized: lorcanaCardPrintObservation(),
      },
    } as const;
    const addressSet = (...imageUrls: string[]) => ({
      eventType: "catalog.catalog-item.image-urls-set",
      payload: { imageUrls },
    });
    const noAssetSet = { eventType: "catalog.catalog-item.product-asset-sets-set", payload: { productAssetSets: [] } };

    async function plannedTypes(
      game: keyof typeof observations,
      itemHistory: readonly (ReturnType<typeof addressSet> | typeof noAssetSet)[],
    ) {
      const harness = createChangedObservationRefreshHarness({
        ...observations[game],
        status: "promoted",
        promotedCatalogItemId: "cat_existing",
        itemHistory,
      });
      const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);
      const result = await services.reapplyObservations({
        observationIds: ["obs_changed"],
        context,
        reapplyProfileMode: "current-active-profile",
      });
      expect(result).toMatchObject({ reapplied: 1, failed: 0 });
      return harness.itemCommands.map(({ command }) => command.type);
    }

    it.each(["Pokemon", "Magic", "One Piece", "Lorcana"] as const)("keeps that address (%s)", async (game) => {
      const types = await plannedTypes(game, [addressSet(), noAssetSet, addressSet("https://assets.example/own.webp")]);
      expect(types).toContain("ReviseCatalogItemMetadata");
      expect(types).not.toContain("SetCatalogItemImageUrls");
      expect(types).not.toContain("SetCatalogItemProductAssetSets");
    });

    it.each(["Pokemon", "Magic", "One Piece", "Lorcana"] as const)(
      "still writes the picture when only promotions wrote one before (%s)",
      async (game) => {
        const types = await plannedTypes(game, [addressSet(), noAssetSet]);
        expect(types).toContain("SetCatalogItemImageUrls");
        expect(types).toContain("SetCatalogItemProductAssetSets");
      },
    );
  });

  it("reapplies promoted MTGJSON Magic set-reference observations without Catalog Item commands", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "mtgjson",
      externalKey: "set:TSP",
      sourceUrl: "https://mtgjson.com/api/v5/TSP.json",
      sourceProfileKey: "mtg-set-reference-data",
      sourceProfileVersion: "2026.06.19",
      sourceMappingFingerprint: "fingerprint:mtgjson:set:2026.06.19",
      status: "promoted",
      promotedCatalogItemId: null,
      promotedReferenceRecordId: "ref_tsp",
      normalized: magicSetReferenceObservation(),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const firstResult = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "current-active-profile",
    });
    const secondResult = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "current-active-profile",
    });

    expect(firstResult).toMatchObject({
      requested: 1,
      reapplied: 1,
      skipped: 0,
      failed: 0,
      outcomes: [
        {
          observationId: "obs_changed",
          status: "reapplied",
          catalogItemId: null,
          referenceRecordId: "ref_tsp",
          reason: null,
        },
      ],
    });
    expect(secondResult).toEqual(firstResult);
    expect(harness.itemCommands).toEqual([]);
    const planEvents = harness.appendedSourceEvents.filter(
      (event) => event.eventType === "catalog.source-observation.reference-promotion-plan-recorded",
    );
    expect(planEvents).toHaveLength(2);
    expect(planEvents).toEqual([
      expect.objectContaining({
        eventType: "catalog.source-observation.reference-promotion-plan-recorded",
        payload: expect.objectContaining({
          referenceRecordId: "ref_tsp",
          promotionProfileKey: "mtg-set-reference-data",
          promotionProfileVersion: "2026.06.19",
          promotionPlanFingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        }),
      }),
      expect.objectContaining({
        eventType: "catalog.source-observation.reference-promotion-plan-recorded",
        payload: expect.objectContaining({
          referenceRecordId: "ref_tsp",
          promotionProfileKey: "mtg-set-reference-data",
          promotionProfileVersion: "2026.06.19",
          promotionPlanFingerprint: planEvents[0]?.payload.promotionPlanFingerprint,
        }),
      }),
    ]);
  });

  it("promotes Magic sealed products with set fields and TCGplayer SKU selected options", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "tcgplayer",
      externalKey: "product:96601",
      sourceUrl: "https://mpapi.tcgplayer.invalid/catalog/product/96601",
      sourceProfileKey: "mtg-sealed-product-sku",
      sourceProfileVersion: "2026.06.19",
      sourceMappingFingerprint: "fingerprint:tcgplayer:mtg-sealed-product:2026.06.19",
      status: "observed",
      promotedCatalogItemId: null,
      normalized: magicSealedProductObservation({
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:96601" }],
        externalProductReferences: [
          {
            providerKey: "tcgplayer",
            externalKey: "sku:50096601",
            selectedOptions: [
              { dimensionId: "dim_product_form", optionId: "opt_unopened" },
              { dimensionId: "dim_language", optionId: "opt_english" },
            ],
          },
        ],
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result.catalogItemId).toMatch(/^cat_/);
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "AssignBlueprintToCatalogItem",
          blueprintId: "bpr_magic-sealed-product",
        }),
      }),
    );
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "AssignCatalogItemToCategory",
          categoryId: "cat_magic-sealed-products",
        }),
      }),
    );
    expect(harness.itemCommands.map((entry) => entry.command.type)).toEqual([
      "CreateCatalogItem",
      "AssignBlueprintToCatalogItem",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "SetCatalogItemFieldValue",
      "AssignCatalogItemToCategory",
      "SetCatalogItemTags",
      "SetCatalogItemImageUrls",
      "SetCatalogItemProductAssetSets",
      "LinkExternalProductReference",
      "LinkExternalCatalogItemReference",
      "LinkExternalProductReference",
      "SetCatalogItemImageFallback",
    ]);
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "SetCatalogItemFieldValue",
          fieldId: "fld_set",
          value: { referenceId: "ref_time-spiral" },
        }),
      }),
    );
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "SetCatalogItemFieldValue",
          fieldId: "fld_pack-count",
          value: 1,
        }),
      }),
    );
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "LinkExternalCatalogItemReference",
          providerKey: "tcgplayer",
          externalKey: "product:96601",
        }),
      }),
    );
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "LinkExternalProductReference",
          providerKey: "tcgplayer",
          externalKey: "sku:50096601",
          selectedOptions: [
            { dimensionId: "dim_product_form", optionId: "opt_unopened" },
            { dimensionId: "dim_language", optionId: "opt_english" },
          ],
        }),
      }),
    );
    expect(harness.itemCommands).not.toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          providerKey: "tcgplayer",
          externalKey: expect.stringMatching(/price|listing|inventory|seller/i),
        }),
      }),
    );
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.promoted",
        payload: expect.objectContaining({
          promotionProfileKey: "mtg-sealed-product-sku",
          promotionProfileVersion: "2026.06.19",
        }),
      }),
    );
  });

  describe("a Scrydex One Piece print whose field match a retained print key disputes (#12713)", () => {
    const seedLuffy = {
      catalog_item_id: "cat_seed_one_piece_luffy_romance_dawn",
      provider_item_keys: ["card:op01-003"],
      provider_link_keys: [],
      art_variant: "Standard Art",
    };
    const parallelLuffy = {
      catalog_item_id: "cat_luffy_romance_dawn_parallel",
      provider_item_keys: ["card:op01-003-p1"],
      provider_link_keys: [],
      art_variant: null,
    };
    const disputed =
      "Catalog Item cat_seed_one_piece_luffy_romance_dawn holds scrydex print card:op01-003, not card:op01-003-p1";
    const cases = [
      { name: "a single contradicting candidate", rows: [seedLuffy] },
      { name: "several candidates where one contradicts", rows: [seedLuffy, parallelLuffy] },
    ];

    function disputedPrintHarness(rows: (typeof cases)[number]["rows"]) {
      return createChangedObservationRefreshHarness({
        providerKey: "scrydex",
        externalKey: "card:op01-003-p1",
        sourceUrl: "https://api.scrydex.example/onepiece/v1/cards/op01-003-p1",
        sourceProfileKey: "scrydex-one-piece-card-print",
        sourceProfileVersion: "2026.06.22",
        sourceMappingFingerprint: "fingerprint:scrydex:one-piece-card:2026.06.22",
        status: "observed",
        promotedCatalogItemId: null,
        deterministicCatalogItemIds: rows.map((row) => row.catalog_item_id),
        printIdentityRows: rows,
        normalized: onePieceCardPrintObservation({ externalCatalogItemReferences: [] }),
      });
    }

    it.each(cases)("refuses to promote $name before any Catalog write", async ({ rows }) => {
      const harness = disputedPrintHarness(rows);
      const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

      const refusal = await services
        .promoteObservation({ observationId: "obs_changed", context })
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(Error);
      expect((refusal as Error).message).toContain(disputed);
      expect(harness.itemCommands).toEqual([]);
      expect(harness.appendedSourceEvents).toEqual([]);
    });

    it.each(cases)("previews $name as a blocking review diagnostic", async ({ rows }) => {
      const harness = disputedPrintHarness(rows);
      const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

      const preview = await services.previewPromoteObservations({ observationIds: ["obs_changed"] });

      expect(preview.validation.diagnostics).toContainEqual(
        expect.objectContaining({
          observationId: "obs_changed",
          code: "ambiguous-duplicate-candidates",
          path: "duplicatePrevention",
          diagnosticText: expect.stringContaining(disputed),
          blocking: true,
        }),
      );
      expect(harness.itemCommands).toEqual([]);
    });
  });

  it("promotes One Piece card prints with set fields and TCGplayer marketplace references", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "scrydex",
      externalKey: "card:op01-003",
      sourceUrl: "https://api.scrydex.example/onepiece/v1/cards/op01-003",
      sourceProfileKey: "scrydex-one-piece-card-print",
      sourceProfileVersion: "2026.06.22",
      sourceMappingFingerprint: "fingerprint:scrydex:one-piece-card:2026.06.22",
      status: "observed",
      promotedCatalogItemId: null,
      normalized: onePieceCardPrintObservation({
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:555001" }],
        externalProductReferences: [
          {
            providerKey: "tcgplayer",
            externalKey: "sku:888001",
            selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_near_mint" }],
          },
        ],
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(result.observationId).toBe("obs_changed");
    expect(result.catalogItemId).toMatch(/^cat_/);
    expect(harness.itemCommands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: expect.objectContaining({
            type: "AssignBlueprintToCatalogItem",
            blueprintId: "bpr_one-piece-card-print",
          }),
        }),
        expect.objectContaining({
          command: expect.objectContaining({
            type: "SetCatalogItemFieldValue",
            fieldId: "fld_set",
            value: { referenceId: "ref_op01" },
          }),
        }),
        expect.objectContaining({
          command: expect.objectContaining({
            type: "LinkExternalCatalogItemReference",
            providerKey: "tcgplayer",
            externalKey: "product:555001",
          }),
        }),
        expect.objectContaining({
          command: expect.objectContaining({
            type: "LinkExternalProductReference",
            providerKey: "tcgplayer",
            externalKey: "sku:888001",
            selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_near_mint" }],
          }),
        }),
      ]),
    );
  });

  it("promotes Lorcana card prints through the shared Catalog Item command pipeline", async () => {
    const originalFetch = globalThis.fetch;
    const storedAssetKeys: string[] = [];
    const harness = createChangedObservationRefreshHarness({
      providerKey: "lorcanajson",
      externalKey: "card:TFC:41",
      sourceUrl: "https://lorcanajson.org/files/current/en/sets/setdata.TFC.json",
      sourceProfileKey: "lorcana-card-reference-data",
      sourceProfileVersion: "2026.06.23",
      sourceMappingFingerprint: "fingerprint:lorcanajson:lorcana-card:2026.06.23",
      status: "observed",
      promotedCatalogItemId: null,
      normalized: lorcanaCardPrintObservation({
        imageUrls: ["https://images.lorcanajson.org/cards/en/1/041.webp"],
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:1005010" }],
        externalProductReferences: [
          {
            providerKey: "lorcanajson",
            externalKey: "card:TFC:41",
            selectedOptions: [{ dimensionId: "dim_language", optionId: "opt_english" }],
          },
        ],
      }),
      assetStorage: {
        async putObject(input) {
          storedAssetKeys.push(input.key);
          return {
            key: input.key,
            publicUrl: `https://assets.chasesets.test/${input.key}`,
          };
        },
        getObject: async () => null,
      },
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);
    globalThis.fetch = (async () =>
      new Response(lorcanaCardSvg(), {
        status: 200,
        headers: { "content-type": "image/svg+xml" },
      })) as typeof globalThis.fetch;

    const result = await services
      .promoteObservation({
        observationId: "obs_changed",
        context,
      })
      .finally(() => {
        globalThis.fetch = originalFetch;
      });

    expect(result.catalogItemId).toMatch(/^cat_/);
    expect(harness.itemCommands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: expect.objectContaining({
            type: "AssignBlueprintToCatalogItem",
            blueprintId: "bpr_lorcana-card-print",
          }),
        }),
        expect.objectContaining({
          command: expect.objectContaining({
            type: "AssignCatalogItemToCategory",
            categoryId: "cat_lorcana-card-prints",
          }),
        }),
        expect.objectContaining({
          command: expect.objectContaining({
            type: "SetCatalogItemFieldValue",
            fieldId: "fld_set",
            value: { referenceId: "ref_tfc" },
          }),
        }),
        expect.objectContaining({
          command: expect.objectContaining({
            type: "LinkExternalCatalogItemReference",
            providerKey: "tcgplayer",
            externalKey: "product:1005010",
          }),
        }),
        expect.objectContaining({
          command: expect.objectContaining({
            type: "LinkExternalProductReference",
            providerKey: "lorcanajson",
            externalKey: "card:tfc:41",
            selectedOptions: [{ dimensionId: "dim_language", optionId: "opt_english" }],
          }),
        }),
      ]),
    );
    const setImageUrlsCommand = harness.itemCommands.find(
      (entry) => entry.command.type === "SetCatalogItemImageUrls",
    )?.command;
    expect(setImageUrlsCommand).toMatchObject({
      type: "SetCatalogItemImageUrls",
      imageUrls: [expect.stringMatching(/^https:\/\/assets\.chasesets\.test\/catalog\/items\/cat_/)],
    });
    expect(JSON.stringify(setImageUrlsCommand)).not.toContain("images.lorcanajson.org");
    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "SetCatalogItemProductAssetSets",
          productAssetSets: [
            expect.objectContaining({
              sourcePolicy: expect.objectContaining({
                sourceProviderKey: "lorcanajson",
                sourceUrlHost: "images.lorcanajson.org",
                sourceUrlHash: expect.stringMatching(/^[a-f0-9]{64}$/),
              }),
            }),
          ],
        }),
      }),
    );
    expect(JSON.stringify(harness.itemCommands)).not.toContain("https://images.lorcanajson.org/cards/en/1/041.webp");
    expect(storedAssetKeys).toEqual(
      expect.arrayContaining([
        expect.stringContaining("/source-"),
        expect.stringContaining("/thumbnail-"),
        expect.stringContaining("/catalog-detail-"),
      ]),
    );
    expect(harness.itemCommands.map((entry) => entry.command.type)).not.toContain("SetCatalogItemPrice");
    expect(harness.appendedSourceEvents).toContainEqual(
      expect.objectContaining({
        eventType: "catalog.source-observation.promoted",
        payload: expect.objectContaining({
          promotionProfileKey: "lorcana-card-reference-data",
          promotionProfileVersion: "2026.06.23",
        }),
      }),
    );
  });

  it("reapplies promoted One Piece sealed products without replacing the Catalog Item or SKU options", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "scrydex",
      externalKey: "sealed:op01-booster-box",
      sourceProfileKey: "scrydex-one-piece-sealed-product",
      sourceProfileVersion: "2026.06.22",
      sourceMappingFingerprint: "fingerprint:scrydex:one-piece-sealed:2026.06.22",
      status: "promoted",
      promotedCatalogItemId: "cat_existing_one_piece_sealed",
      normalized: onePieceSealedProductObservation({
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:555900" }],
        externalProductReferences: [
          {
            providerKey: "tcgplayer",
            externalKey: "sku:888900",
            selectedOptions: [{ dimensionId: "dim_language", optionId: "opt_english" }],
          },
        ],
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const firstResult = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "current-active-profile",
    });

    expect(firstResult).toMatchObject({
      requested: 1,
      reapplied: 1,
      failed: 0,
      outcomes: [{ observationId: "obs_changed", status: "reapplied", catalogItemId: "cat_existing_one_piece_sealed" }],
    });
    expect(harness.itemCommands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          streamId: "catalog.item-cat_existing_one_piece_sealed",
          command: expect.objectContaining({
            type: "ReviseCatalogItemMetadata",
          }),
        }),
        expect.objectContaining({
          streamId: "catalog.item-cat_existing_one_piece_sealed",
          command: expect.objectContaining({
            type: "LinkExternalProductReference",
            providerKey: "tcgplayer",
            externalKey: "sku:888900",
            selectedOptions: [{ dimensionId: "dim_language", optionId: "opt_english" }],
          }),
        }),
      ]),
    );
    expect(harness.itemCommands).not.toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({ type: "CreateCatalogItem" }),
      }),
    );
  });

  it("reapplies promoted Lorcana card prints without replacing the Catalog Item", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "lorcanajson",
      externalKey: "card:TFC:41",
      sourceUrl: "https://lorcanajson.org/files/current/en/sets/setdata.TFC.json",
      sourceProfileKey: "lorcana-card-reference-data",
      sourceProfileVersion: "2026.06.23",
      sourceMappingFingerprint: "fingerprint:lorcanajson:lorcana-card:2026.06.23",
      status: "promoted",
      promotedCatalogItemId: "cat_existing_lorcana_card",
      normalized: lorcanaCardPrintObservation({
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:1005010" }],
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "current-active-profile",
    });

    expect(result).toMatchObject({
      requested: 1,
      reapplied: 1,
      failed: 0,
      outcomes: [{ observationId: "obs_changed", status: "reapplied", catalogItemId: "cat_existing_lorcana_card" }],
    });
    expect(harness.itemCommands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          streamId: "catalog.item-cat_existing_lorcana_card",
          command: expect.objectContaining({
            type: "ReviseCatalogItemMetadata",
          }),
        }),
        expect.objectContaining({
          streamId: "catalog.item-cat_existing_lorcana_card",
          command: expect.objectContaining({
            type: "SetCatalogItemFieldValue",
            fieldId: "fld_set",
            value: { referenceId: "ref_tfc" },
          }),
        }),
      ]),
    );
    expect(harness.itemCommands.map((entry) => entry.command.type)).not.toContain("CreateCatalogItem");
    expect(harness.appendedSourceEvents).toEqual([
      expect.objectContaining({
        eventType: "catalog.source-observation.promotion-plan-recorded",
        payload: expect.objectContaining({
          catalogItemId: "cat_existing_lorcana_card",
          promotionProfileKey: "lorcana-card-reference-data",
          promotionProfileVersion: "2026.06.23",
        }),
      }),
    ]);
  });

  it("reapplies promoted Magic sealed products without replacing the Catalog Item or SKU options", async () => {
    const harness = createChangedObservationRefreshHarness({
      providerKey: "tcgplayer",
      externalKey: "product:96601",
      sourceProfileKey: "mtg-sealed-product-sku",
      sourceProfileVersion: "2026.06.19",
      sourceMappingFingerprint: "fingerprint:tcgplayer:mtg-sealed-product:2026.06.19",
      status: "promoted",
      promotedCatalogItemId: "cat_existing_magic_sealed",
      normalized: magicSealedProductObservation({
        externalProductReferences: [
          {
            providerKey: "tcgplayer",
            externalKey: "sku:50096601",
            selectedOptions: [{ dimensionId: "dim_product_form", optionId: "opt_unopened" }],
          },
        ],
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const firstResult = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "original-source-profile",
    });
    const secondResult = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "original-source-profile",
    });

    expect(firstResult).toMatchObject({
      requested: 1,
      reapplied: 1,
      skipped: 0,
      failed: 0,
    });
    expect(secondResult).toEqual(firstResult);
    expect(harness.itemCommands.map((entry) => entry.command.type)).not.toContain("CreateCatalogItem");
    const skuLinkCommands = harness.itemCommands.filter(
      (entry) => entry.command.type === "LinkExternalProductReference" && entry.command.externalKey === "sku:50096601",
    );
    expect(skuLinkCommands).toEqual([
      expect.objectContaining({
        streamId: "catalog.item-cat_existing_magic_sealed",
        command: expect.objectContaining({
          selectedOptions: [{ dimensionId: "dim_product_form", optionId: "opt_unopened" }],
        }),
      }),
      expect.objectContaining({
        streamId: "catalog.item-cat_existing_magic_sealed",
        command: expect.objectContaining({
          selectedOptions: [{ dimensionId: "dim_product_form", optionId: "opt_unopened" }],
        }),
      }),
    ]);
    const planEvents = harness.appendedSourceEvents.filter(
      (event) => event.eventType === "catalog.source-observation.promotion-plan-recorded",
    );
    expect(planEvents).toHaveLength(2);
    expect(planEvents).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          catalogItemId: "cat_existing_magic_sealed",
          promotionProfileKey: "mtg-sealed-product-sku",
          promotionProfileVersion: "2026.06.19",
          promotionPlanFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      }),
      expect.objectContaining({
        payload: expect.objectContaining({
          catalogItemId: "cat_existing_magic_sealed",
          promotionProfileKey: "mtg-sealed-product-sku",
          promotionProfileVersion: "2026.06.19",
          promotionPlanFingerprint: planEvents[0]?.payload.promotionPlanFingerprint,
        }),
      }),
    ]);
  });

  it("fails original-profile reapply for promoted observations with retired legacy profile metadata", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "promoted",
      sourceProfileVersion: "legacy",
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "original-source-profile",
    });

    expect(result).toMatchObject({
      requested: 1,
      reapplied: 0,
      skipped: 0,
      failed: 1,
      outcomes: [
        {
          observationId: "obs_changed",
          status: "failed",
          reason:
            "Source Observation obs_changed is missing original source profile version and cannot be reapplied with original-source-profile mode.",
        },
      ],
    });
    expect(harness.itemCommands).toEqual([]);
  });

  it("links TCGplayer product ids as Catalog Item references during promotion", async () => {
    const harness = createChangedObservationRefreshHarness({
      normalized: {
        ...pokemonObservation({
          expansionName: "Scarlet & Violet",
          seriesName: "Scarlet & Violet",
          name: "Sprigatito",
        }),
        externalCatalogItemReferences: [{ providerKey: "tcgplayer", externalKey: "product:490001" }],
      },
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(harness.itemCommands).toContainEqual(
      expect.objectContaining({
        command: expect.objectContaining({
          type: "LinkExternalCatalogItemReference",
          providerKey: "tcgplayer",
          externalKey: "product:490001",
        }),
      }),
    );
  });

  it("fails reapply for promoted observations missing their linked Catalog Item", async () => {
    const harness = createChangedObservationRefreshHarness({
      status: "promoted",
      promotedCatalogItemId: null,
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    const result = await services.reapplyObservations({
      observationIds: ["obs_changed"],
      context,
      reapplyProfileMode: "original-source-profile",
    });

    expect(result).toMatchObject({
      requested: 1,
      reapplied: 0,
      failed: 1,
      outcomes: [
        {
          observationId: "obs_changed",
          status: "failed",
          reason: "Promoted source observation is missing its Catalog Item.",
        },
      ],
    });
    expect(harness.itemCommands).toEqual([]);
  });

  it("keeps promoted metadata as fallback when templates own display card numbering", async () => {
    const harness = createChangedObservationRefreshHarness({
      expansionAttributes: {
        "printed-card-count": 102,
      },
      normalized: pokemonObservation({
        cardNumber: "43",
        expansionCardCount: 110,
        expansionName: "Base Set",
        name: "Abra",
        rarity: "Common",
        seriesName: "Base",
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(harness.itemCommands[0]?.command).toMatchObject({
      type: "ReviseCatalogItemMetadata",
      title: {
        values: {
          en: "Abra",
        },
      },
      subtitle: {
        values: {
          en: "",
        },
      },
    });
  });

  it("does not special-case promo metadata when templates own display subtitles", async () => {
    const harness = createChangedObservationRefreshHarness({
      expansionAttributes: {
        "printed-card-count": null,
      },
      normalized: pokemonObservation({
        cardNumber: "SM01",
        expansionCardCount: 200,
        expansionName: "Sun & Moon Promos",
        name: "Rowlet",
        rarity: "Promo",
        seriesName: "Sun & Moon",
        cardVariantKey: "standard",
        cardVariantLabel: "Standard Set",
        cardVariantSourceKey: "normal",
        parallelSet: false,
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(harness.itemCommands[0]?.command).toMatchObject({
      type: "ReviseCatalogItemMetadata",
      title: {
        values: {
          en: "Rowlet",
        },
      },
      subtitle: {
        values: {
          en: "",
        },
      },
    });
  });

  it("uses the source name as fallback metadata without hard-coded card-number formatting", async () => {
    const harness = createChangedObservationRefreshHarness({
      normalized: pokemonObservation({
        cardNumber: "XY01",
        expansionCardCount: null,
        expansionName: "XY Promos",
        name: "Pikachu",
        rarity: "Promo",
        seriesName: "XY",
        cardVariantKey: "standard",
        cardVariantLabel: "Standard Set",
        cardVariantSourceKey: "normal",
        parallelSet: false,
      }),
    });
    const services = createSourceObservationRuntime(harness.deps, harness.items, harness.referenceData);

    await services.promoteObservation({
      observationId: "obs_changed",
      context,
    });

    expect(harness.itemCommands[0]?.command).toMatchObject({
      type: "ReviseCatalogItemMetadata",
      title: {
        values: {
          en: "Pikachu",
        },
      },
      subtitle: {
        values: {
          en: "",
        },
      },
    });
  });
});

function lorcanaCardSvg(): string {
  return `
    <svg width="120" height="168" viewBox="0 0 120 168" xmlns="http://www.w3.org/2000/svg">
      <rect x="0" y="0" width="120" height="168" rx="8" ry="8" fill="rgb(78, 52, 121)" />
      <rect x="10" y="12" width="100" height="72" rx="4" ry="4" fill="rgb(244, 217, 119)" />
      <rect x="10" y="96" width="100" height="48" rx="4" ry="4" fill="rgb(240, 240, 246)" />
    </svg>
  `;
}

function yugiohSealedProductObservation(
  overrides: Partial<SourceObservationYugiohSealedProductNormalized> = {},
): SourceObservationYugiohSealedProductNormalized {
  return {
    kind: "yugioh-sealed-product",
    tcg: "yugioh",
    languageCode: "en",
    name: "Legend of Blue Eyes White Dragon Booster Box",
    setCode: null,
    setName: null,
    expansionName: null,
    cardNumber: null,
    sealedProductForm: "booster-box",
    releaseDate: "2002-03-08",
    productLineName: "Yu-Gi-Oh!",
    barcode: null,
    imageUrls: [],
    boxOfSetEvidence: ["11111111-1111-4111-8111-111111111111"],
    ...overrides,
  };
}

function yugiohReferenceResolutionDeps(referenceRecordIds: readonly string[]): CatalogRuntimeDeps {
  return {
    db: {
      query: async <T>() => ({
        rowCount: referenceRecordIds.length,
        rows: referenceRecordIds.map((referenceRecordId) => ({ reference_record_id: referenceRecordId })) as T[],
      }),
    },
  } as object as CatalogRuntimeDeps;
}

// Two active items already share a Japanese print in the expansion record TCGdex keys by provider id and
// language; トリプレットビート normalizes to an empty name key, so only the resolved record finds them.
function japaneseDuplicateHarness() {
  const harness = createChangedObservationRefreshHarness({
    status: "observed",
    promotedCatalogItemId: null,
    externalKey: "ja:sv1a-001:reverse-holo",
    referenceRecordRows: [],
    normalized: {
      ...pokemonObservation({
        expansionName: "トリプレットビート",
        seriesName: "スカーレット&バイオレット",
        name: "ニャオハ",
      }),
      languageCode: "ja",
      cardNumber: "001",
      setId: "sv1a",
      expansionId: "sv1a",
      seriesId: "sv",
    },
  });
  const duplicateOperands: unknown[][] = [];
  const db = harness.deps.db;
  const deps = {
    ...harness.deps,
    db: {
      query: async <T>(sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("FROM catalog_items AS item") && sql.includes("item.status NOT IN")) {
          duplicateOperands.push([...values]);
          const sameExpansion = JSON.stringify(values).includes("ref_tcgdex_expansion_ja_sv1a");
          const ids = sameExpansion ? ["cat_ja_a", "cat_ja_b"] : [];
          return { rowCount: ids.length, rows: ids.map((catalog_item_id) => ({ catalog_item_id })) as T[] };
        }
        return db.query<T>(sql, values);
      },
    },
  } as typeof harness.deps;
  return { harness, deps, duplicateOperands };
}
