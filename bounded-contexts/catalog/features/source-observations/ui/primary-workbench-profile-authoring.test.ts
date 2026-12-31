import { catalogProviderProfileSectionFields } from "../api/provider-profile-admin-contracts";
import {
  buildCatalogPrimaryWorkbenchReadModel,
  buildCatalogPrimaryWorkbenchSourceObservationReviewQuery,
  catalogProviderProfileEditableSectionKeys,
  cleanVerificationReport,
  controlPlaneOverview,
  describe,
  expect,
  integrationJobSummary,
  it,
  jsonClone,
  lifecycleImpact,
  profileAuthoringModel,
  profileReview,
  sourceObservationListItem,
  sourceObservationScope,
  tcgdexPokemonCardSourceObservationMappingContract,
  tcgdexPokemonTcgProviderProfile,
  tcgplayerAutomationClientProviderProfile,
  validateCatalogPrimaryWorkbenchReadModelContract,
  type CatalogProviderIntegrationProfile,
} from "./primary-workbench-read-model-test-support";

describe("Catalog primary workbench read model - profile authoring", () => {
  it("builds provider profile overview and draft creation evidence from typed review records", () => {
    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl: "https://admin.example/catalog/integrations?providerKey=tcgdex&section=profile-work",
      scopes: { items: [sourceObservationScope()], total: 1, count: 1 },
      profileReviews: {
        items: [
          profileReview({
            active: true,
            lifecycle: "active",
            referenceCount: 3,
            authoringAudit: {
              createdAt: "2026-06-08T00:00:00.000Z",
              createdByUserId: "user_admin",
              updatedAt: "2026-06-09T00:00:00.000Z",
              updatedByUserId: "user_editor",
            },
            migrationEvidence: {
              evidenceText: "Validated mapping change.",
              mappingFingerprintBefore: "sha256:old",
              mappingFingerprintAfter: "sha256:new",
              fixtureRunId: "fixture_run_001",
              recordedAt: "2026-06-09T00:10:00.000Z",
            },
          }),
        ],
        total: 1,
        count: 1,
      },
      controlPlaneOverview: null,
      canManageCatalog: true,
    });

    expect(readModel.profileAuthoring.status).toBe("ready");
    expect(readModel.profileAuthoring.selectedProfile).toMatchObject({
      providerKey: "tcgdex",
      profileKey: "tcgdex-pokemon-card",
      profileVersion: "2026.06.04",
      lifecycle: "active",
      referenceCount: 3,
      mappingFingerprint: "sha256:new",
      validation: {
        status: "valid",
        diagnosticCount: 0,
      },
      fixtures: {
        coveredFlows: ["normal", "changed", "replay"],
      },
      migrationEvidence: {
        state: "recorded",
        fixtureRunId: "fixture_run_001",
      },
    });
    expect(readModel.profileAuthoring.cloneDraft).toMatchObject({
      commandKey: "provider-profile.clone",
      sourceProviderKey: "tcgdex",
      sourceProfileVersion: "2026.06.04",
      targetProfileVersion: "2026.06.04-draft",
      targetLifecycle: "draft",
      state: "available",
      blockers: [],
    });
    expect(readModel.profileAuthoring.cloneDraft.immutableIdentityFacts.map((fact) => fact.key)).toEqual([
      "provider-key",
      "profile-key",
      "source-contract-owner",
      "source-contract-repository",
      "connector-kind",
      "supported-scopes",
    ]);
    expect(readModel.actions.find((action) => action.key === "provider-profile.clone")).toMatchObject({
      state: "available",
      blockers: [],
    });
  });

  it("projects every registered profile section into guided workspaces without raw editors", () => {
    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl:
        "https://admin.example/catalog/integrations?providerKey=tcgdex&section=profile-work&profileVersion=2026.06.04-draft",
      scopes: { items: [sourceObservationScope()], total: 1, count: 1 },
      profileReviews: {
        items: [profileReview({ active: false, lifecycle: "draft", profileVersion: "2026.06.04-draft" })],
        total: 1,
        count: 1,
      },
      controlPlaneOverview: null,
      canManageCatalog: true,
    });

    expect(readModel.profileAuthoring.sectionGroups.map((group) => group.key)).toEqual([
      "profile-foundation",
      "provider-acquisition",
      "observation-mapping",
      "catalog-promotion",
      "evidence-lifecycle",
    ]);
    expect(readModel.profileAuthoring.sectionWorkspaces.map((workspace) => workspace.sectionKey)).toEqual([
      ...catalogProviderProfileEditableSectionKeys,
    ]);
    for (const workspace of readModel.profileAuthoring.sectionWorkspaces) {
      expect(workspace.commandKey).toBe("provider-profile.edit-section");
      expect(workspace.actionState).toBe("available");
      expect(workspace.fields.length).toBeGreaterThan(0);
      // Every field Catalog defines for the section is drawn from that definition; the rest only show values.
      const defined = catalogProviderProfileSectionFields[workspace.sectionKey];
      expect(
        workspace.fields
          .filter((field) => defined.some((definition) => definition.key === field.key))
          .map((field) => field.key),
        workspace.sectionKey,
      ).toEqual(defined.map((definition) => definition.key));
      for (const field of workspace.fields) {
        const definition = defined.find((candidate) => candidate.key === field.key);
        if (!definition) {
          expect(field.disabled, `${workspace.sectionKey}.${field.key}`).toBe(true);
          continue;
        }
        expect(field, `${workspace.sectionKey}.${field.key}`).toMatchObject({
          label: definition.label,
          control: definition.control,
          required: definition.required,
          helpText: definition.helpText,
        });
        if (definition.fixedValue !== null) {
          expect(field.disabled, `${workspace.sectionKey}.${field.key}`).toBe(true);
        }
      }
      expect(`${workspace.displayName} ${workspace.fields.map((field) => field.label).join(" ")}`).not.toMatch(
        /raw JSON|Profile JSON|Candidate JSON|Active JSON/i,
      );
    }
  });

  it("projects provider option queries and their cache health from profile data", () => {
    const baseOverview = controlPlaneOverview();
    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl:
        "https://admin.example/catalog/integrations?providerKey=tcgdex&unitKey=tcgdex:pokemon:card:import&importScope=en:3:base:base1&section=profile-work&profileVersion=2026.06.04-draft",
      scopes: { items: [sourceObservationScope()], total: 1, count: 1 },
      profileReviews: {
        items: [
          profileReview({
            active: false,
            lifecycle: "draft",
            profileVersion: "2026.06.04-draft",
            profile: jsonClone(tcgdexPokemonTcgProviderProfile),
            capabilities: [...tcgdexPokemonTcgProviderProfile.capabilities],
            supportedScopes: [...tcgdexPokemonTcgProviderProfile.supportedScopes],
            languageOptions: [...tcgdexPokemonTcgProviderProfile.languageOptions],
          }),
        ],
        total: 1,
        count: 1,
      },
      controlPlaneOverview: controlPlaneOverview({
        providerReadiness: {
          ...baseOverview.providerReadiness,
          providers: [
            {
              ...baseOverview.providerReadiness.providers[0]!,
              optionQueryHealth: {
                status: "degraded",
                diagnosticCodes: ["provider-option-query-stale-cache-used"],
                message: "Stale provider option query cache used during adapter recovery.",
              },
            },
          ],
        },
      }),
      canManageCatalog: true,
    });

    const providerOptions = readModel.profileAuthoring.sectionWorkspaces.find(
      (workspace) => workspace.sectionKey === "provider-options",
    );
    expect(providerOptions?.optionQueries.map((query) => query.queryKind)).toEqual([
      "languages",
      "series",
      "expansions",
    ]);
    expect(providerOptions?.optionQueries[1]).toMatchObject({
      queryKeySynonyms: [],
      scope: "series",
      parentScope: "language",
      parentRequired: false,
      parentValueKind: "language-code",
      operation: "tcgdex-list-series",
    });
    expect(providerOptions?.optionQueries[2]?.outputMappings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Description", path: "tcgdex-expansion-card-count" }),
        expect.objectContaining({ label: "Image fallback 1", path: "symbolUrl" }),
        expect.objectContaining({ label: "Metadata: expansionId", path: "expansionId" }),
      ]),
    );
    expect(providerOptions?.optionQueries[0]?.cacheState).toMatchObject({
      status: "degraded",
      diagnosticCodes: ["provider-option-query-stale-cache-used"],
      freshTtlMinutes: 15,
      staleTtlHours: 24,
    });
    expect(providerOptions?.optionQueries[0]?.cacheState.description).toContain("Stale provider option query cache");
  });

  it("keeps the option queries of TCGplayer provider-neutral", () => {
    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl:
        "https://admin.example/catalog/integrations?providerKey=tcgplayer&unitKey=tcgplayer%3Aproduct-line%3Acategory%3Aimport&importScope=en%3A3&section=profile-work&profileVersion=2026.06.04-draft",
      scopes: {
        items: [
          sourceObservationScope({
            provider_key: "tcgplayer",
            language_code: "en",
            product_line_id: "3",
            product_line_name: "Pokemon",
            series_id: "",
            series_name: "",
            expansion_id: "",
            expansion_name: "",
          }),
        ],
        total: 1,
        count: 1,
      },
      profileReviews: {
        items: [
          profileReview({
            providerKey: "tcgplayer",
            profileKey: "tcgplayer-pokemon",
            active: false,
            lifecycle: "draft",
            profileVersion: "2026.06.04-draft",
            displayName: "TCGplayer Pokemon",
            connectorKind: "tcgplayer-automation-client",
            profile: jsonClone(tcgplayerAutomationClientProviderProfile),
            capabilities: [...tcgplayerAutomationClientProviderProfile.capabilities],
            supportedScopes: [...tcgplayerAutomationClientProviderProfile.supportedScopes],
            languageOptions: [...tcgplayerAutomationClientProviderProfile.languageOptions],
          }),
        ],
        total: 1,
        count: 1,
      },
      controlPlaneOverview: null,
      canManageCatalog: true,
    });

    const providerOptions = readModel.profileAuthoring.sectionWorkspaces.find(
      (workspace) => workspace.sectionKey === "provider-options",
    );
    expect(providerOptions?.optionQueries.map((query) => [query.queryKind, query.operation])).toEqual([
      ["product-lines", "tcgplayer-list-product-lines"],
      ["set-names", "tcgplayer-list-set-names"],
      ["products", "tcgplayer-list-products"],
      ["skus", "tcgplayer-list-skus"],
    ]);
    expect(providerOptions?.optionQueries.find((query) => query.queryKind === "set-names")).toMatchObject({
      queryKeySynonyms: ["set-name", "sets"],
      parentScope: "product-line/category",
      parentRequired: true,
      parentValueKind: "product-line-id",
    });
  });

  it("projects Scrydex-style option queries without adding provider-specific Admin branches", () => {
    const scrydexProfile = {
      ...tcgdexPokemonTcgProviderProfile,
      providerKey: "scrydex",
      displayName: "Scrydex",
      supportedScopes: ["product/card"],
      optionQueries: [
        {
          queryKind: "sets",
          queryKeySynonyms: ["expansions"],
          displayName: "Set",
          scope: "expansion",
          parentScope: null,
          operation: "scrydex-list-sets",
          output: {
            valuePath: "id",
            labelPath: "name",
            metadataPaths: { setId: "id", code: "code" },
          },
        },
      ],
    } satisfies CatalogProviderIntegrationProfile;
    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl:
        "https://admin.example/catalog/integrations?providerKey=scrydex&section=profile-work&profileVersion=2026.06.22-draft",
      scopes: {
        items: [
          sourceObservationScope({
            provider_key: "scrydex",
            product_line_id: "one-piece-card-game",
            product_line_name: "One Piece Card Game",
            series_id: "",
            series_name: "",
            expansion_id: "op01",
            expansion_name: "Romance Dawn",
          }),
        ],
        total: 1,
        count: 1,
      },
      profileReviews: {
        items: [
          profileReview({
            providerKey: "scrydex",
            profileKey: "one-piece-card-print-source-observation",
            active: false,
            lifecycle: "draft",
            profileVersion: "2026.06.22-draft",
            displayName: "Scrydex",
            connectorKind: "scrydex-json",
            profile: jsonClone(scrydexProfile),
            capabilities: [...scrydexProfile.capabilities],
            supportedScopes: [...scrydexProfile.supportedScopes],
            languageOptions: [...scrydexProfile.languageOptions],
          }),
        ],
        total: 1,
        count: 1,
      },
      controlPlaneOverview: null,
      canManageCatalog: true,
    });

    const providerOptions = readModel.profileAuthoring.sectionWorkspaces.find(
      (workspace) => workspace.sectionKey === "provider-options",
    );
    expect(providerOptions?.optionQueries).toEqual([
      expect.objectContaining({
        queryKind: "sets",
        queryKeySynonyms: ["expansions"],
        scope: "expansion",
        operation: "scrydex-list-sets",
        outputMappings: expect.arrayContaining([
          expect.objectContaining({ label: "Value", path: "id" }),
          expect.objectContaining({ label: "Metadata: code", path: "code" }),
        ]),
      }),
    ]);
  });

  it("shows duplicate evidence of a dry run with its diagnostics and a summary that stays short for a long path", () => {
    const longPath =
      "source.payload.card.localized.attributes.marketplace.identity.deeply.nested.collectorNumber.with.extra.context.for.operator.review";
    const executableMappingContract = {
      ...tcgdexPokemonCardSourceObservationMappingContract,
      duplicatePrevention: {
        ...tcgdexPokemonCardSourceObservationMappingContract.duplicatePrevention,
        mergeCandidateEvidence: [
          {
            selector: { kind: "path", path: longPath, required: true, nullPolicy: "diagnostic" },
            owner: "catalog-merge-evidence",
            uses: ["duplicate-prevention"],
            redaction: "none",
          },
        ],
      },
    };
    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl:
        "https://admin.example/catalog/integrations?providerKey=tcgdex&section=profile-work&profileVersion=2026.06.04-draft",
      scopes: { items: [sourceObservationScope()], total: 1, count: 1 },
      profileReviews: {
        items: [
          profileReview({
            active: false,
            lifecycle: "draft",
            profileVersion: "2026.06.04-draft",
            profile: jsonClone(tcgdexPokemonTcgProviderProfile),
            executableMappingContract: jsonClone(executableMappingContract),
            validation: {
              status: "invalid",
              diagnostics: [
                {
                  code: "long-path-review",
                  path: "executableMappingContract.duplicatePrevention.mergeCandidateEvidence.0",
                  diagnosticText: "Long source path needs operator review.",
                  severity: "warning",
                },
              ],
            },
          }),
        ],
        total: 1,
        count: 1,
      },
      controlPlaneOverview: null,
      canManageCatalog: true,
    });

    const row = readModel.validationReadiness.dryRunEvidence[0]?.duplicateCandidates.find(
      (candidate) => candidate.key === "duplicate-prevention.mergeCandidateEvidence.0",
    );
    expect(row).toMatchObject({
      label: "Merge evidence 1",
      path: "executableMappingContract.duplicatePrevention.mergeCandidateEvidence.0",
      owner: "catalog-merge-evidence",
      uses: ["duplicate-prevention"],
      diagnostics: [
        expect.objectContaining({ diagnosticText: "Long source path needs operator review.", severity: "warning" }),
      ],
    });
    expect(row?.summary).toContain("...");
    expect(row?.summary.length).toBeLessThanOrEqual(120);
  });

  it("marks section save outcomes, diagnostics, and stale conflicts at section scope", () => {
    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl:
        "https://admin.example/catalog/integrations?providerKey=tcgdex&section=profile-work&profileVersion=2026.06.04-draft&commandIntent=provider-profile.edit-section&commandStatus=error&commandResult=section-conflict&commandSection=source-contract",
      scopes: { items: [sourceObservationScope()], total: 1, count: 1 },
      profileReviews: {
        items: [
          profileReview({
            active: false,
            lifecycle: "draft",
            profileVersion: "2026.06.04-draft",
            validation: {
              status: "invalid",
              diagnostics: [
                {
                  code: "source-contract-owner",
                  path: "sourceContract.owner",
                  diagnosticText: "Source contract owner is required.",
                  severity: "error",
                },
              ],
            },
          }),
        ],
        total: 1,
        count: 1,
      },
      controlPlaneOverview: null,
      canManageCatalog: true,
    });

    const sourceContract = readModel.profileAuthoring.sectionWorkspaces.find(
      (workspace) => workspace.sectionKey === "source-contract",
    );

    expect(sourceContract).toMatchObject({
      status: "error",
      staleState: "conflict",
      saveOutcome: "conflict",
      blockers: ["profile-section-stale"],
    });
    expect(sourceContract?.diagnostics[0]).toMatchObject({
      path: "sourceContract.owner",
      diagnosticText: "Source contract owner is required.",
    });
  });

  it("keeps profile evidence visible while denying draft creation for view-only operators", () => {
    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl: "https://admin.example/catalog/integrations?providerKey=tcgdex&section=profile-work",
      scopes: { items: [sourceObservationScope()], total: 1, count: 1 },
      profileReviews: { items: [profileReview({ active: true, lifecycle: "active" })], total: 1, count: 1 },
      controlPlaneOverview: null,
      canManageCatalog: false,
    });

    expect(readModel.profileAuthoring.selectedProfile?.profileVersion).toBe("2026.06.04");
    expect(readModel.profileAuthoring.cloneDraft).toMatchObject({
      state: "denied",
      blockers: ["permission-denied"],
    });
    expect(readModel.actions.find((action) => action.key === "provider-profile.clone")).toMatchObject({
      state: "denied",
      blockers: ["permission-denied"],
    });
  });

  it("fails closed when route-selected profile version is stale", () => {
    const readModel = buildCatalogPrimaryWorkbenchReadModel({
      requestUrl:
        "https://admin.example/catalog/integrations?providerKey=tcgdex&section=profile-work&profileVersion=missing-version",
      scopes: { items: [sourceObservationScope()], total: 1, count: 1 },
      profileReviews: { items: [profileReview({ active: true, lifecycle: "active" })], total: 1, count: 1 },
      controlPlaneOverview: null,
      canManageCatalog: true,
    });

    expect(readModel.profileAuthoring.status).toBe("stale-selection");
    expect(readModel.profileAuthoring.selectedProfile).toBeNull();
    expect(readModel.profileAuthoring.cloneDraft).toMatchObject({
      state: "blocked",
      blockers: ["profile-version-missing"],
      targetProfileVersion: null,
    });
  });
});
