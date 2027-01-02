import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  drainLocalProjectionHandlerSets,
} from "@chase-sets/bounded-context-runtime";
import {
  createTestDatabaseSnapshot,
  type TestDatabaseSnapshot,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { globalPositionFromBigInt, type StoredEvent } from "@chase-sets/event-core/storage";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as catalogModule } from "../../../../index";
import type { CatalogRuntimeDeps } from "../../../../support/authoring-support/runtime-support";
import { seedCatalogDatabase } from "../../../../support/authoring-support/seed";
import { createCatalogServices, type CatalogServices } from "../../../../support/authoring-support/services";
import { seedContext as context } from "../../../../support/seed-support/context";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemEvent,
  type CatalogItemState,
} from "../../../catalog-items/domain/domain";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateEvent,
  type CatalogMergeCandidatePromotionPlan,
  type CatalogMergeCandidateReviewSnapshot,
} from "../../domain/catalog-merge-candidate";
import { decideSourceObservation, evolveSourceObservation, initialSourceObservationState } from "../../domain/domain";
import { getSourceObservationDetail } from "../../read-model/queries";
import type { BlueprintId, CatalogItemId, FieldId, ReferenceRecordId } from "../../../../ids";
import { createCatalogIntegrationRolloutControlPolicyFromEnv } from "../governance/catalog-integration-rollout-controls";
import {
  loadCatalogItemPromotionProfile,
  requireSourceObservationMappingContract,
} from "../source-observation-promotion-execution";
import * as referenceHierarchy from "../source-observation-promotion-reference-hierarchy";
import {
  createSyntheticDisplayIdentityQueryable,
  syntheticResolvedDisplayTemplate,
  type SyntheticDisplayIdentityFixture,
  type SyntheticDisplayTemplate,
} from "../seeding/synthetic-display-identity-queryable";
import type { CatalogAssetStorage } from "../seeding/asset-storage";
import {
  catalogMergeCandidateFingerprint,
  catalogMergeCandidateIdForFingerprint,
} from "./catalog-merge-candidate-matcher";
import * as promotionImageFallback from "./promotion-image-fallback";
import { createPostgresPromotionTargetExclusion } from "./promotion-target-exclusion";
import type { PromotionTargetExclusion } from "./promotion-target-exclusion";
import type { PromotionTargetDiscovery } from "./promotion-target-discovery";
import {
  magicCandidate,
  magicObservation,
  observationRow,
  registeredMagicProfile,
  registeredMagicProfiles,
} from "../../tests/magic-provider-role-fixture";
import {
  requireCatalogProviderSourceObservationMappingContract,
  tcgdexPokemonTcgProviderProfile,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../provider-integration-profiles";
import {
  catalogProviderIntegrationProfileVersions,
  catalogProviderProfileVersionIngestionUnitKey,
} from "../providers/registry";
import tcgplayerOnePieceCard from "../__fixtures__/tcgplayer-one-piece-single-card/normal.json";
import ygojsonSealedProduct from "../__fixtures__/ygojson-yugioh-sealed-product-reference-data/normal.json";
import ygoprodeckCardPrint from "../__fixtures__/ygoprodeck-yugioh-card-print/normal.json";
import { catalogMergeCandidateStreamId, sourceObservationStreamId } from "../source-observation-stream-identity";
import {
  applyCatalogMergeCandidatePromotion,
  catalogMergeCandidateTargetId,
  isPassingPictureFailure,
  loadCandidateApplication,
  requirePinnedProfileEligible,
  snapshotWithAuthoredFacts,
  shouldBlockDuplicatePrevention,
  type CatalogMergeCandidateApplicationPorts,
} from "./catalog-merge-candidate-application";
import {
  normalizeCatalogProviderSourceObservation,
  requireCatalogProviderSourceObservation,
  type CatalogProviderSourceObservationInput,
} from "./provider-source-observation-normalizer";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const pinned = { providerKey: "tcgdex", profileKey: "pokemon-tcg", profileVersion: "2026.06.24" };

function version(
  overrides: Partial<{
    profileKey: string;
    profileVersion: string;
    lifecycle: CatalogProviderIntegrationProfileVersionRecord["lifecycle"];
    active: boolean;
    capabilities: readonly string[];
    unitKey: string;
  }> = {},
): CatalogProviderIntegrationProfileVersionRecord {
  return {
    providerKey: "tcgdex",
    profileKey: overrides.profileKey ?? pinned.profileKey,
    profileVersion: overrides.profileVersion ?? pinned.profileVersion,
    lifecycle: overrides.lifecycle ?? "active",
    active: overrides.active ?? true,
    ingestionUnitIdentity: { unitKey: overrides.unitKey ?? "tcgdex:pokemon:en" },
    profile: {
      status: "active",
      capabilities: overrides.capabilities ?? ["catalog-item-promotion"],
      normalizedObservationMapping: { kind: "pokemon-card" },
    },
  } as unknown as CatalogProviderIntegrationProfileVersionRecord;
}

const deprecated = () => version({ lifecycle: "deprecated", active: false });

describe("pinned application profile eligibility", () => {
  it("keeps an active pinned profile eligible", () => {
    expect(requirePinnedProfileEligible([version()], pinned)).toMatchObject(pinned);
  });

  it("keeps a pin eligible when a competing version of the same profile was activated", () => {
    const successor = version({ profileVersion: "2026.10.01" });
    expect(requirePinnedProfileEligible([deprecated(), successor], pinned)).toMatchObject({
      ...pinned,
      lifecycle: "deprecated",
    });
  });

  it.each([
    ["deprecated with no successor", [deprecated()]],
    [
      "deprecated beside an unrelated active unit",
      [
        deprecated(),
        version({ profileKey: "pokemon-tcg-ja", profileVersion: "2026.10.01", unitKey: "tcgdex:pokemon:ja" }),
      ],
    ],
    ["retired", [version({ lifecycle: "retired", active: false })]],
    ["stripped of promotion capability", [version({ capabilities: ["source-observation-import"] })]],
  ])("refuses a pin that was %s", (_name, versions) => {
    expect(() => requirePinnedProfileEligible(versions, pinned)).toThrow("promotion-application-profile-revoked");
  });

  it("refuses a pin whose record is missing or duplicated", () => {
    expect(() => requirePinnedProfileEligible([], pinned)).toThrow("promotion-application-profile-missing");
    expect(() => requirePinnedProfileEligible([version(), version()], pinned)).toThrow(
      "promotion-application-profile-missing",
    );
  });

  it("allocates a deterministic candidate target only from the candidate id", () => {
    expect(catalogMergeCandidateTargetId("cand_a")).toBe(catalogMergeCandidateTargetId("cand_a"));
    expect(catalogMergeCandidateTargetId("cand_a")).toMatch(/^cat_candidate_[a-f0-9]{64}$/);
    expect(catalogMergeCandidateTargetId("cand_a")).not.toBe(catalogMergeCandidateTargetId("cand_b"));
  });

  it("does not block a plan for review-only bridge evidence without concrete duplicate candidates", () => {
    expect(
      shouldBlockDuplicatePrevention({
        status: "review-only",
        ruleKey: "exact-external-catalog-item-reference",
        candidateCatalogItemIds: [],
        evidenceSummary: {
          ruleKey: "exact-external-catalog-item-reference",
          matchKind: "exact-external-catalog-item-reference",
          evidenceText: "0 external Catalog Item reference(s)",
          candidateCatalogItemIds: [],
        },
      }),
    ).toBe(false);
    expect(
      shouldBlockDuplicatePrevention({
        status: "review-only",
        ruleKey: "exact-external-catalog-item-reference",
        candidateCatalogItemIds: ["cat_existing"],
        evidenceSummary: {
          ruleKey: "exact-external-catalog-item-reference",
          matchKind: "exact-external-catalog-item-reference",
          evidenceText: "1 external Catalog Item reference(s)",
          candidateCatalogItemIds: ["cat_existing"],
        },
      }),
    ).toBe(true);
    expect(
      shouldBlockDuplicatePrevention({
        status: "blocked",
        ruleKey: "exact-external-catalog-item-reference",
        diagnosticText: "Multiple Catalog Items match this Source Observation's external catalog item references.",
        candidateCatalogItemIds: [],
        evidenceSummary: {
          ruleKey: "exact-external-catalog-item-reference",
          matchKind: "exact-external-catalog-item-reference",
          evidenceText: "0 external Catalog Item reference(s)",
          candidateCatalogItemIds: [],
        },
      }),
    ).toBe(true);
  });
});

describe("retained application checkpoint replay", () => {
  const candidateId = "cand_synthetic";
  const at = "2026-10-11T00:00:00.000Z";
  const initiator = { jobId: "job_synthetic", unitId: candidateId };
  type Event = Readonly<{ type: string; data: Record<string, unknown> }>;

  // Created, approved, planned and applied exactly as the decider emits them.
  function lifecycle() {
    const created = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
      type: "CreateCatalogMergeCandidate",
      candidateId,
      snapshot: reviewSnapshot(),
      createdAt: at,
    })[0]!;
    const createdState = evolveCatalogMergeCandidate(initialCatalogMergeCandidateState, created);
    const approved = decideCatalogMergeCandidate(createdState, {
      type: "PromoteCatalogMergeCandidate",
      reason: "Synthetic approval.",
      actor: { userId: "usr_synthetic", accountId: "acc_synthetic" },
      promotedAt: at,
    })[0]!;
    const approvedState = evolveCatalogMergeCandidate(createdState, approved);
    const plan = applicationPlan(2);
    const planned = decideCatalogMergeCandidate(approvedState, {
      type: "PlanCatalogMergeCandidatePromotion",
      plan,
      plannedAt: at,
    })[0]!;
    const applied = decideCatalogMergeCandidate(evolveCatalogMergeCandidate(approvedState, planned), {
      type: "RecordCatalogMergeCandidatePromotionApplied",
      application: completionOf(plan),
      appliedAt: at,
    })[0]!;
    const deferred = decideCatalogMergeCandidate(createdState, {
      type: "DeferCatalogMergeCandidate",
      reason: "Synthetic deferral.",
      actor: { userId: "usr_synthetic", accountId: "acc_synthetic" },
      deferredAt: at,
    })[0]!;
    return { created, approved, planned, applied, deferred };
  }

  function applicationPlan(approvalVersion: number): CatalogMergeCandidatePromotionPlan {
    const target = catalogMergeCandidateTargetId(candidateId);
    return {
      approvalVersion,
      ...initiator,
      catalogItemId: target,
      mode: "create",
      targetBaseline: { streamVersion: 0, status: null },
      identityFingerprint: reviewSnapshot().identityFingerprint,
      membership: reviewSnapshot().membership,
      profiles: [{ providerKey: "tcgdex", profileKey: "pokemon-tcg", profileVersion: "2026.06.24" }],
      catalogMapping: { blueprintId: "bp_synthetic", categoryId: "cat_synthetic", fields: [] },
      referenceRecordIds: {},
      assetPlan: null,
      commands: [{ type: "CreateCatalogItem", itemId: target }],
      planFingerprint: `sha256:${"a".repeat(64)}`,
    };
  }

  function completionOf(plan: CatalogMergeCandidatePromotionPlan) {
    return {
      approvalVersion: plan.approvalVersion,
      catalogItemId: plan.catalogItemId,
      appliedMode: plan.mode,
      planFingerprint: plan.planFingerprint,
      jobId: plan.jobId,
      unitId: plan.unitId,
    };
  }

  // A checkpoint pair the decider would never emit, written as raw retained history.
  function checkpoints(plan: Record<string, unknown>, candidate = candidateId): readonly Event[] {
    const completion = completionOf(plan as CatalogMergeCandidatePromotionPlan);
    return [
      { type: "catalog.merge-candidate.promotion-planned", data: { candidateId: candidate, plan, plannedAt: at } },
      {
        type: "catalog.merge-candidate.promotion-applied",
        data: { candidateId: candidate, ...completion, appliedAt: at },
      },
    ];
  }

  function retained(events: readonly (Event | CatalogMergeCandidateEvent)[]): EventStore {
    const rows = events.map((event, index) => ({
      eventType: event.type,
      payload: structuredClone(event.data),
      streamVersion: index + 1,
    }));
    return {
      readStream: async ({ streamId, fromVersion = 1, limit = 1000 }: Parameters<EventStore["readStream"]>[0]) =>
        streamId === catalogMergeCandidateStreamId(candidateId)
          ? rows.filter((row) => row.streamVersion >= fromVersion).slice(0, limit)
          : [],
    } as unknown as EventStore;
  }

  // Only the event store is wired: a replay that tried to plan, execute or append would fail differently.
  function applicationPorts(eventStore: EventStore) {
    const applyCandidateCommandAtVersion = vi.fn();
    const ports = { deps: { eventStore }, applyCandidateCommandAtVersion };
    return { ports: ports as unknown as CatalogMergeCandidateApplicationPorts, applyCandidateCommandAtVersion };
  }

  function apply(eventStore: EventStore, unit = initiator) {
    return applyCatalogMergeCandidatePromotion(applicationPorts(eventStore).ports, {
      candidateId,
      ...unit,
      approvalReason: "Synthetic.",
      context: {} as never,
    });
  }

  it("reads a created/approved prefix without checkpoints unchanged", async () => {
    const { created, approved } = lifecycle();
    const loaded = await loadCandidateApplication(retained([created, approved]), candidateId);
    expect(loaded).toMatchObject({ version: 2, approvalVersion: 2 });
    expect(loaded.state).toMatchObject({ status: "promoted", promotionPlan: null, promotionApplication: null });
  });

  it("loads the choices from the recorded approval for application planning", async () => {
    const { created } = lifecycle();
    const resolution = {
      conflictCode: "name-mismatch",
      fieldPath: "catalogItem.name",
      chosenValue: "Kept catalog name",
      reason: "Keep the reviewed Catalog value.",
      observationIds: ["obs_synthetic"],
    };
    const approved = decideCatalogMergeCandidate(
      evolveCatalogMergeCandidate(initialCatalogMergeCandidateState, created),
      {
        type: "PromoteCatalogMergeCandidate",
        reason: "Resolved the name.",
        actor: { userId: "usr_synthetic", accountId: "acc_synthetic" },
        promotedAt: at,
        conflictResolutions: [resolution],
      },
    )[0]!;
    const loaded = await loadCandidateApplication(retained([created, approved]), candidateId);
    expect(loaded.resolvedConflicts).toEqual([resolution]);
    expect(loaded.state.snapshot?.proposedCatalogItemFacts.name).toBe("Synthetic review card");
  });

  it("recovers one valid plan and completion for its initiating unit only, with no writes", async () => {
    const { created, approved, planned, applied } = lifecycle();
    const eventStore = retained([created, approved, planned, applied]);
    const { ports, applyCandidateCommandAtVersion } = applicationPorts(eventStore);
    await expect(
      applyCatalogMergeCandidatePromotion(ports, {
        candidateId,
        ...initiator,
        approvalReason: "Synthetic.",
        context: {} as never,
      }),
    ).resolves.toEqual({
      candidateId,
      status: "promoted",
      catalogItemId: null,
      reason: null,
      appliedCatalogItemId: catalogMergeCandidateTargetId(candidateId),
      appliedMode: "create",
      approvalVersion: 2,
      planFingerprint: `sha256:${"a".repeat(64)}`,
    });
    await expect(apply(eventStore, { jobId: "job_later", unitId: candidateId })).resolves.toMatchObject({
      status: "skipped-not-eligible",
      reason: "Catalog Merge Candidate application is already complete.",
    });
    expect(applyCandidateCommandAtVersion).not.toHaveBeenCalled();
  });

  it.each<[string, () => readonly (Event | CatalogMergeCandidateEvent)[]]>([
    [
      "a plan with no commands and an invalid fingerprint, completed by a matching record",
      () => {
        const { created, approved } = lifecycle();
        const poisoned = { ...applicationPlan(2), commands: [], planFingerprint: "synthetic-invalid-fingerprint" };
        return [created, approved, ...checkpoints(poisoned)];
      },
    ],
    [
      "a plan whose fingerprint is not the planner's sha256 format",
      () => {
        const { created, approved } = lifecycle();
        return [created, approved, ...checkpoints({ ...applicationPlan(2), planFingerprint: "synthetic-invalid" })];
      },
    ],
    [
      "a plan without approved provenance or profile evidence",
      () => {
        const { created, approved } = lifecycle();
        return [created, approved, ...checkpoints({ ...applicationPlan(2), membership: [], profiles: [] })];
      },
    ],
    [
      "a repeated completion",
      () => {
        const { created, approved, planned, applied } = lifecycle();
        return [created, approved, planned, applied, applied];
      },
    ],
    [
      "a repeated plan",
      () => {
        const { created, approved, planned, applied } = lifecycle();
        return [created, approved, planned, planned, applied];
      },
    ],
    [
      "checkpoints recorded for another candidate",
      () => {
        const { created, approved } = lifecycle();
        return [created, approved, ...checkpoints(applicationPlan(2), "cand_synthetic_other")];
      },
    ],
    [
      "a completion recorded before its plan",
      () => {
        const { created, approved, planned, applied } = lifecycle();
        return [created, approved, applied, planned];
      },
    ],
    [
      "a plan recorded before its approval",
      () => {
        const { created, approved } = lifecycle();
        const [planned, applied] = checkpoints(applicationPlan(3));
        return [created, planned!, approved, applied!];
      },
    ],
    [
      "a review event after the bound plan",
      () => {
        const { created, approved, planned, deferred } = lifecycle();
        return [created, approved, planned, deferred];
      },
    ],
    [
      "a completion that disagrees with its plan",
      () => {
        const { created, approved, planned, applied } = lifecycle();
        return [created, approved, planned, { ...applied, data: { ...applied.data, catalogItemId: "cat_synthetic" } }];
      },
    ],
  ])("refuses retained history with %s before the applied shortcut", async (_name, history) => {
    const conflict = /^promotion-application-conflicting-history/;
    await expect(loadCandidateApplication(retained(history()), candidateId)).rejects.toThrow(conflict);
    await expect(apply(retained(history()))).rejects.toThrow(conflict);
  });
});

describe("Catalog Item authority from each member's own reviewed provider unit (registered Magic profiles)", () => {
  const scopeRecordId = "scope_time_spiral";
  const at = "2026-10-27T00:00:00.000Z";
  const scryfallCardPrint = registeredMagicProfile("scryfall-card-print");
  type Event = Readonly<{ type: string; data: unknown }>;
  type Arranged = Readonly<{
    candidateId: string;
    snapshot: CatalogMergeCandidateReviewSnapshot;
    eventStore: EventStore;
  }>;

  // The real matcher builds the candidate; member streams are what the
  // Source Observation decider records for each mapped observation.
  function arrange(
    members: readonly CatalogProviderSourceObservationInput[],
    review: (snapshot: CatalogMergeCandidateReviewSnapshot) => CatalogMergeCandidateReviewSnapshot = (s) => s,
  ): Arranged {
    const matched = magicCandidate(members.map(observationRow), scopeRecordId);
    const snapshot = review(matched.snapshot);
    const streams = new Map<string, readonly Event[]>([
      [
        catalogMergeCandidateStreamId(matched.candidateId),
        decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
          type: "CreateCatalogMergeCandidate",
          candidateId: matched.candidateId,
          snapshot,
          createdAt: at,
        }),
      ],
      ...members.map((member): [string, readonly Event[]] => [
        sourceObservationStreamId(member.observationId),
        decideSourceObservation(initialSourceObservationState, { type: "RecordSourceObservation", ...member }),
      ]),
    ]);
    const eventStore = {
      readStream: async ({ streamId, fromVersion = 1, limit = 1000 }: Parameters<EventStore["readStream"]>[0]) =>
        (streams.get(streamId) ?? [])
          .map((event, index) => ({
            eventType: event.type,
            payload: structuredClone(event.data),
            streamVersion: index + 1,
          }))
          .filter((row) => row.streamVersion >= fromVersion)
          .slice(0, limit),
    } as unknown as EventStore;
    return { candidateId: matched.candidateId, snapshot, eventStore };
  }

  // Nothing past provider-role resolution is wired: a candidate write, a
  // database read or a Reference Data call is recorded and fails by name.
  async function apply(arranged: Arranged, versions = registeredMagicProfiles()) {
    const touched: string[] = [];
    const allowed: unknown[] = [];
    const refuse = (what: string) => () => {
      touched.push(what);
      throw new Error(`unexpected-${what}`);
    };
    const ports = {
      deps: { eventStore: arranged.eventStore, db: { query: refuse("database") } },
      referenceData: {},
      profileVersions: {
        listProfileVersions: async (providerKey: string) =>
          versions.filter((version) => version.providerKey === providerKey),
        getActiveProfileVersion: refuse("profile-selector"),
      },
      rolloutControlPolicy: { assertAllowed: (input: unknown) => void allowed.push(input) },
      applyCandidateCommandAtVersion: refuse("candidate-write"),
    } as unknown as CatalogMergeCandidateApplicationPorts;
    const settled = await applyCatalogMergeCandidatePromotion(ports, {
      candidateId: arranged.candidateId,
      jobId: "job_provider_roles",
      unitId: arranged.candidateId,
      approvalReason: "Synthetic.",
      context: {} as never,
    }).then(
      (result) => ({ result, error: null }),
      (error: unknown) => ({ result: null, error }),
    );
    return { ...settled, touched: [...new Set(touched)], allowed };
  }

  const mixed = (card: Parameters<typeof magicObservation>[1] = {}) => [
    magicObservation("mtgjson-card"),
    magicObservation("scryfall-card-print", card),
  ];
  const scryfallPromotion = {
    capability: "promotion",
    providerKey: "scryfall",
    unitKey: catalogProviderProfileVersionIngestionUnitKey(scryfallCardPrint),
  };
  const replaced = (overrides: Partial<CatalogProviderIntegrationProfileVersionRecord>) =>
    registeredMagicProfiles().map((version) =>
      version === scryfallCardPrint ? { ...version, ...overrides } : version,
    );
  const successor = (kind = scryfallCardPrint.profile.normalizedObservationMapping.kind) =>
    ({
      ...scryfallCardPrint,
      profileVersion: "2026.10.27",
      profile: {
        ...scryfallCardPrint.profile,
        normalizedObservationMapping: { ...scryfallCardPrint.profile.normalizedObservationMapping, kind },
      },
    }) as CatalogProviderIntegrationProfileVersionRecord;

  it("AC1 reproduction: a mixed MTGJSON/Scryfall candidate passes its MTGJSON member and resolves only the Scryfall card-print unit", async () => {
    const arranged = arrange(mixed());
    expect(arranged.snapshot.membership.map((member) => member.providerKey)).toEqual(["mtgjson", "scryfall"]);
    expect(arranged.snapshot.conflicts).toEqual([]);

    const { error, touched, allowed } = await apply(arranged);

    // The pre-repair baseline refused here with promotion-plan-blocked:promotion-profile-unavailable
    // at the MTGJSON lookup. Now only the Scryfall member is resolved and gated, and the
    // application proceeds to load its Catalog mapping (the first unwired dependency).
    expect(allowed).toEqual([scryfallPromotion]);
    expect(touched).toEqual(["database"]);
    expect(error).toMatchObject({ message: "unexpected-database" });
  });

  // The snapshot a reviewer's edit that dropped the Scryfall external reference leaves.
  const withoutScryfallReference = (snapshot: CatalogMergeCandidateReviewSnapshot) => ({
    ...snapshot,
    matches: { catalogItemId: null, productIds: [] },
    proposedExternalCatalogItemReferences: snapshot.proposedExternalCatalogItemReferences.filter(
      (entry) => entry.providerKey !== "scryfall",
    ),
  });

  it.each([
    ["with its reviewed Scryfall external reference", true],
    ["whose reviewer dropped the Scryfall external reference", false],
  ])("AC2: an MTGJSON-only candidate %s is skipped as reference-only with zero writes", async (_name, reference) => {
    const arranged = arrange([magicObservation("mtgjson-card")], reference ? undefined : withoutScryfallReference);
    expect(
      arranged.snapshot.proposedExternalCatalogItemReferences.some((entry) => entry.providerKey === "scryfall"),
    ).toBe(reference);

    const { result, error, touched, allowed } = await apply(arranged);

    expect(error).toBeNull();
    expect(result).toStrictEqual({
      candidateId: arranged.candidateId,
      status: "skipped-not-eligible",
      disposition: "reference-only",
      catalogItemId: null,
      reason: expect.stringMatching(/^Catalog Merge Candidate has no item-producing member/),
      appliedCatalogItemId: null,
      appliedMode: null,
      approvalVersion: null,
      planFingerprint: null,
    });
    expect(touched).toEqual([]);
    expect(allowed).toEqual([]);
  });

  it("AC2: an MTGJSON set-reference-only candidate is skipped as reference-only with zero writes", async () => {
    const arranged = arrange([magicObservation("mtgjson-set")]);

    const { result, error, touched, allowed } = await apply(arranged);

    expect(error).toBeNull();
    expect(result).toStrictEqual({
      candidateId: arranged.candidateId,
      status: "skipped-not-eligible",
      disposition: "reference-only",
      catalogItemId: null,
      reason: expect.stringMatching(/^Catalog Merge Candidate has no item-producing member/),
      appliedCatalogItemId: null,
      appliedMode: null,
      approvalVersion: null,
      planFingerprint: null,
    });
    expect(touched).toEqual([]);
    expect(allowed).toEqual([]);
  });

  it("keeps an unregistered non-promotable member blocked", async () => {
    const arranged = arrange([magicObservation("mtgjson-set")], (snapshot) => snapshot);
    const versions = registeredMagicProfiles().filter((version) => version.profileKey !== "mtg-set-reference-data");

    const { result, error, touched, allowed } = await apply(arranged, versions);

    expect(result).toBeNull();
    expect(error).toMatchObject({ code: "promotion-plan-blocked:no-promotable-member" });
    expect(touched).toEqual([]);
    expect(allowed).toEqual([]);
  });

  it("AC3: an active Scryfall card-print profile never qualifies a Scryfall member reviewed under the image-evidence unit", async () => {
    const arranged = arrange([magicObservation("mtgjson-card"), magicObservation("scryfall-image-evidence")]);
    expect(arranged.snapshot.membership.map((member) => member.sourceProfileKey)).toEqual([
      "mtg-card-reference-data",
      "mtg-card-image-evidence",
    ]);

    const { result, touched, allowed } = await apply(arranged);

    expect(result).toMatchObject({ status: "skipped-not-eligible", disposition: "reference-only" });
    expect(touched).toEqual([]);
    expect(allowed).toEqual([]);
  });

  it("AC3: a reviewed tuple that names the card-print unit for an image-evidence revision qualifies nothing", async () => {
    const arranged = arrange(
      [magicObservation("mtgjson-card"), magicObservation("scryfall-image-evidence")],
      (snapshot) => ({
        ...snapshot,
        membership: snapshot.membership.map((member) =>
          member.providerKey === "scryfall" ? { ...member, sourceProfileKey: scryfallCardPrint.profileKey } : member,
        ),
      }),
    );

    const { error, touched, allowed } = await apply(arranged);

    expect(error).toMatchObject({ code: "promotion-plan-blocked:member-revision-missing" });
    expect(touched).toEqual([]);
    expect(allowed).toEqual([]);
  });

  it.each<[string, string, () => readonly CatalogProviderIntegrationProfileVersionRecord[]]>([
    [
      "is not registered",
      "promotion-profile-unavailable",
      () => registeredMagicProfiles().filter((version) => version !== scryfallCardPrint),
    ],
    [
      "is deprecated without a successor",
      "promotion-profile-inactive",
      () => replaced({ lifecycle: "deprecated", active: false }),
    ],
    ["is retired", "promotion-profile-inactive", () => replaced({ lifecycle: "retired", active: false })],
    ["is registered twice", "promotion-profile-ambiguous", () => [...registeredMagicProfiles(), scryfallCardPrint]],
    [
      "is active in two competing versions",
      "promotion-profile-ambiguous",
      () => [...registeredMagicProfiles(), successor()],
    ],
    [
      "is succeeded by a version that maps another kind",
      "promotion-profile-incompatible",
      () => [...replaced({ lifecycle: "deprecated", active: false }), successor("magic-sealed-product")],
    ],
  ])(
    "AC2/AC3: the Scryfall card-print unit that %s fails closed with %s and no writes",
    async (_name, code, versions) => {
      const { error, touched } = await apply(arrange(mixed()), versions());

      expect(error).toMatchObject({ code: `promotion-plan-blocked:${code}` });
      expect(touched).toEqual([]);
    },
  );

  it("AC2/AC3: a retained Scryfall revision without the required name fails closed before planning", async () => {
    const [mtgjson, scryfall] = mixed();
    const { name: _name, ...nameless } = scryfall!.normalized as unknown as Record<string, unknown>;
    const arranged = arrange([mtgjson!, { ...scryfall!, normalized: nameless as never }]);
    // The approved name exists only because the MTGJSON member carries it.
    expect(arranged.snapshot.proposedCatalogItemFacts.name).toBe("Fury Sliver");

    const { error, touched, allowed } = await apply(arranged);

    expect(error).toMatchObject({ code: "promotion-plan-blocked:promotion-facts-missing" });
    expect(allowed).toEqual([scryfallPromotion]);
    expect(touched).toEqual([]);
  });

  it("AC3: an approved fact that only the MTGJSON member carries never authors the Item", async () => {
    // As checked in, the Scryfall fixture has no rarity; the approved rarity is MTGJSON's.
    const arranged = arrange(mixed({ scryfallRarity: null }));
    expect(arranged.snapshot.proposedCatalogItemFacts.rarity).toBe("uncommon");

    const { error, touched } = await apply(arranged);

    // Optional reference-only facts are omitted; planning continues until the
    // first unwired database dependency. A fallback mutant would instead
    // carry MTGJSON rarity into the Item plan and fail the DB discriminant.
    expect(error).toMatchObject({ message: "unexpected-database" });
    expect(touched).toEqual(["database"]);
  });

  it("AC3: an optional fact recovered from candidate identity is not authored by the Scryfall member", async () => {
    const [mtgjson, scryfall] = mixed();
    const { cardNumber: _cardNumber, ...withoutCardNumber } = scryfall!.normalized as unknown as Record<
      string,
      unknown
    >;
    const arranged = arrange([mtgjson!, { ...scryfall!, normalized: withoutCardNumber as never }]);
    const effective = snapshotWithAuthoredFacts(arranged.snapshot, [
      {
        revision: { normalized: withoutCardNumber, providerKey: "scryfall" },
        normalized: withoutCardNumber,
        version: scryfallCardPrint,
      },
    ] as never);

    expect(effective.proposedCatalogItemFacts).not.toHaveProperty("collectorNumber");
    expect(effective.fieldProvenance).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ fieldPath: "catalogItem.collectorNumber" })]),
    );
  });

  it("AC3: an optional MTGJSON-only rarity is omitted before display planning", () => {
    const [mtgjson, scryfall] = mixed({ scryfallRarity: null });
    const arranged = arrange([mtgjson!, scryfall!]);
    const effective = snapshotWithAuthoredFacts(arranged.snapshot, [
      {
        revision: { normalized: scryfall!.normalized, providerKey: "scryfall" },
        normalized: scryfall!.normalized,
        version: scryfallCardPrint,
      },
    ] as never);

    expect(effective.proposedCatalogItemFacts).not.toHaveProperty("rarity");
    expect(effective.fieldProvenance).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ fieldPath: "catalogItem.rarity" })]),
    );
  });

  it("AC3: a reviewer's correction is reviewed authority, not reference facts", async () => {
    // The snapshot a reviewer's rarity correction leaves: the value with manual provenance on the
    // first member, as the merge-candidate runtime records an edit.
    const arranged = arrange(mixed({ scryfallRarity: null }), (snapshot) => {
      const anchor = snapshot.membership[0]!;
      return {
        ...snapshot,
        matches: { catalogItemId: null, productIds: [] },
        proposedCatalogItemFacts: { ...snapshot.proposedCatalogItemFacts, rarity: "uncommon" },
        fieldProvenance: [
          ...snapshot.fieldProvenance.filter((entry) => entry.fieldPath !== "catalogItem.rarity"),
          {
            fieldPath: "catalogItem.rarity",
            value: "uncommon",
            observationId: anchor.observationId,
            providerKey: anchor.providerKey,
            sourceProfileKey: anchor.sourceProfileKey,
            sourceProfileVersion: anchor.sourceProfileVersion,
            confidence: "manual",
            evidence: { operatorCorrection: true },
          },
        ],
      };
    });

    const { error, touched } = await apply(arranged);

    expect(error).toMatchObject({ message: "unexpected-database" });
    expect(touched).toEqual(["database"]);
  });
});

const onePixel = { create: { width: 1, height: 1, channels: 3, background: "#633399" } } as const;

async function stubCatalogPictureIO() {
  const stored = new Map<string, Uint8Array>();
  const putObject = vi.fn<CatalogAssetStorage["putObject"]>(async ({ key, body }) => {
    stored.set(key, body);
    return { key, publicUrl: `https://assets.example/${key}` };
  });
  const getObject = vi.fn<CatalogAssetStorage["getObject"]>(async (key) => {
    const body = stored.get(key);
    return body ? { body } : null;
  });
  const bytes = await sharp({
    create: { width: 12, height: 16, channels: 3, background: "#633399" },
  })
    .png()
    .toBuffer();
  const fetcher = vi.fn(async () => new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", fetcher);
  return { fetcher, putObject, getObject };
}

describe("Lorcana ink color from item-producing members", () => {
  const inkPath = "catalogItem.inkColor";
  const lorcanaRevision = (providerKey: string, externalKey: string, inkColor: string | null) => {
    const normalized = { kind: "lorcana-card-print", tcg: "lorcana", name: "Card", inkColor };
    return {
      revision: {
        id: `obs_${externalKey}`,
        providerKey,
        externalKey,
        sourceRecordHash: `hash_${externalKey}`,
        sourceProfileKey: `${providerKey}-lorcana`,
        sourceProfileVersion: "1",
        sourceMappingFingerprint: "fp",
        normalized,
      },
      normalized,
      version: { providerKey, profileKey: `${providerKey}-lorcana`, profileVersion: "1" },
    };
  };
  const snapshot = (facts: Record<string, unknown> = {}, provenance: readonly Record<string, unknown>[] = []) =>
    ({
      identity: {},
      membership: [
        { observationId: "obs_a", providerKey: "scrydex", externalKey: "a", sourceRecordHash: "hash_a" },
        { observationId: "obs_b", providerKey: "scrydex", externalKey: "b", sourceRecordHash: "hash_b" },
      ],
      proposedCatalogItemFacts: { name: "Card", ...facts },
      fieldProvenance: [...provenance],
    }) as never;

  it("supplies the item-producing member's ink when the reviewed snapshot has none", () => {
    const effective = snapshotWithAuthoredFacts(snapshot(), [lorcanaRevision("scrydex", "a", "Amber")] as never);

    expect(effective.proposedCatalogItemFacts.inkColor).toBe("Amber");
    expect(effective.fieldProvenance).toContainEqual(
      expect.objectContaining({ fieldPath: inkPath, value: "Amber", observationId: "obs_a", confidence: "exact" }),
    );
  });

  it.each([false, true])(
    "uses a LorcanaJSON author's ink with no Scrydex value (blank Scrydex author: %s)",
    (blank) => {
      const effective = snapshotWithAuthoredFacts(snapshot(), [
        lorcanaRevision("lorcanajson", "a", " Amethyst "),
        ...(blank ? [lorcanaRevision("scrydex", "b", "  ")] : []),
      ] as never);

      expect(effective.proposedCatalogItemFacts.inkColor).toBe("Amethyst");
      expect(effective.fieldProvenance.filter((entry) => entry.fieldPath === inkPath)).toEqual([
        expect.objectContaining({ providerKey: "lorcanajson", value: "Amethyst", observationId: "obs_a" }),
      ]);
    },
  );

  it("takes ink only from the Scrydex member when another provider also authors the item", () => {
    const effective = snapshotWithAuthoredFacts(snapshot(), [
      lorcanaRevision("scrydex", "a", "Amber"),
      lorcanaRevision("lorcanajson", "b", "Amethyst"),
    ] as never);

    expect(effective.proposedCatalogItemFacts.inkColor).toBe("Amber");
    expect(effective.fieldProvenance.filter((entry) => entry.fieldPath === inkPath)).toEqual([
      expect.objectContaining({ value: "Amber", observationId: "obs_a" }),
    ]);
  });

  it("does not fall back when Scrydex authors disagree", () => {
    const effective = snapshotWithAuthoredFacts(snapshot(), [
      lorcanaRevision("scrydex", "a", "Amber"),
      lorcanaRevision("scrydex", "b", "Ruby"),
      lorcanaRevision("lorcanajson", "c", "Ruby"),
    ] as never);

    expect(effective.proposedCatalogItemFacts).not.toHaveProperty("inkColor");
    expect(effective.fieldProvenance).not.toContainEqual(expect.objectContaining({ fieldPath: inkPath }));
  });

  it("supplies nothing when fallback authors disagree", () => {
    const effective = snapshotWithAuthoredFacts(snapshot(), [
      lorcanaRevision("lorcanajson", "a", "Amber"),
      lorcanaRevision("lorcanajson", "b", "Ruby"),
    ] as never);

    expect(effective.proposedCatalogItemFacts).not.toHaveProperty("inkColor");
    expect(effective.fieldProvenance).not.toContainEqual(expect.objectContaining({ fieldPath: inkPath }));
  });

  it("keeps a reviewer's blank ink instead of restoring the source value", () => {
    const manual = { fieldPath: inkPath, value: "", observationId: "obs_a", confidence: "manual" };
    const effective = snapshotWithAuthoredFacts(snapshot({ inkColor: "" }, [manual]), [
      lorcanaRevision("scrydex", "a", "Amber"),
    ] as never);

    expect(effective.proposedCatalogItemFacts.inkColor).toBe("");
    expect(effective.fieldProvenance.filter((entry) => entry.fieldPath === inkPath)).toEqual([manual]);
  });

  it("does not restore source ink when the reviewed snapshot has ink provenance but no fact", () => {
    const manual = { fieldPath: inkPath, value: null, observationId: "obs_a", confidence: "manual" };
    const effective = snapshotWithAuthoredFacts(snapshot({}, [manual]), [
      lorcanaRevision("scrydex", "a", "Amber"),
    ] as never);

    expect(effective.proposedCatalogItemFacts).not.toHaveProperty("inkColor");
    expect(effective.fieldProvenance.filter((entry) => entry.fieldPath === inkPath)).toEqual([manual]);
  });

  it("keeps a reviewer's ink correction", () => {
    const manual = { fieldPath: inkPath, value: "Ruby", observationId: "obs_a", confidence: "manual" };
    const effective = snapshotWithAuthoredFacts(snapshot({ inkColor: "Ruby" }, [manual]), [
      lorcanaRevision("scrydex", "a", "Amber"),
    ] as never);

    expect(effective.proposedCatalogItemFacts.inkColor).toBe("Ruby");
  });
});

describe("Catalog Merge Candidate Catalog-owned pictures", () => {
  const scryfall = magicObservation("scryfall-card-print");
  const at = scryfall.observedAt;
  const existingId = "cat_synthetic_existing" as CatalogItemId;
  const referenceId = "ref_synthetic_set" as ReferenceRecordId;
  const reference = { targetReferenceRecordId: referenceId, referenceRecordIdsByTypeKey: {} };
  const magic = registeredMagicProfile("scryfall-card-print");
  const imageUrls: Readonly<Record<string, string>> = {
    scryfall: "https://cards.scryfall.io/normal/front/synthetic.jpg?1790000000",
    scrydex: "https://images.scrydex.com/onepiece/synthetic/large",
    tcgplayer: "https://tcgplayer-cdn.tcgplayer.com/product/123_200w.jpg",
    ygojson: "https://ms.yugipedia.com//placeholder/LOB-EN-box.png",
    ygoprodeck: "https://images.ygoprodeck.com/images/cards/123.jpg",
  };
  const scrydexYugiohImage = "https://images.scrydex.com/yugioh/synthetic/large";
  type ImageKind =
    | "magic-card-print"
    | "one-piece-card-print"
    | "one-piece-sealed-product"
    | "yugioh-card-print"
    | "yugioh-sealed-product";

  beforeEach(() => {
    vi.spyOn(referenceHierarchy, "resolvePromotionReferenceHierarchy").mockResolvedValue(reference);
    vi.spyOn(referenceHierarchy, "resolvePromotionReferenceHierarchyReadOnly").mockResolvedValue(reference);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function member(
    providerKey: string,
    kind: ImageKind | "lorcana-card-print" | "pokemon-card",
    url = imageUrls[providerKey] ?? imageUrls.ygoprodeck!,
    normalized: JsonObject = {},
  ): { observation: CatalogProviderSourceObservationInput; version: CatalogProviderIntegrationProfileVersionRecord } {
    const registered =
      kind === "lorcana-card-print" || kind === "one-piece-card-print" || kind === "pokemon-card"
        ? (catalogProviderIntegrationProfileVersions.find(
            (entry) => entry.providerKey === providerKey && entry.profile.normalizedObservationMapping.kind === kind,
          ) ?? magic)
        : magic;
    const profile = {
      ...magic.profile,
      duplicatePreventionMapping: { ...magic.profile.duplicatePreventionMapping, rules: [] },
      normalizedObservationMapping: { ...magic.profile.normalizedObservationMapping, kind },
    };
    const version = { ...registered, providerKey, profile };
    const observation = {
      ...scryfall,
      observationId: `obs_synthetic_${providerKey}_${kind}`,
      providerKey,
      sourceProfileKey: version.profileKey,
      sourceProfileVersion: version.profileVersion,
      sourceUpdatedAt: null,
      normalized: {
        ...scryfall.normalized,
        kind,
        tcg:
          kind === "magic-card-print"
            ? "magic"
            : kind === "lorcana-card-print"
              ? "lorcana"
              : kind.startsWith("one-piece-")
                ? "one-piece"
                : kind === "pokemon-card"
                  ? "pokemon"
                  : "yugioh",
        imageUrls: url ? [url] : [],
        ...normalized,
      },
    } as CatalogProviderSourceObservationInput;
    return { observation, version };
  }

  async function arrange(
    members: readonly ReturnType<typeof member>[],
    existing: readonly CatalogItemEvent[] | null = null,
    templates?: SyntheticDisplayIdentityFixture["templates"],
    snapshotOverrides: Partial<CatalogMergeCandidateReviewSnapshot> = {},
    storedPrints: { own?: JsonObject; english?: readonly JsonObject[] } = {},
  ) {
    const candidateId = "cand_synthetic_picture";
    const candidateStream = catalogMergeCandidateStreamId(candidateId);
    const targetId = existing ? existingId : (catalogMergeCandidateTargetId(candidateId) as CatalogItemId);
    const itemStream = `catalog.item-${targetId}`;
    const snapshot: CatalogMergeCandidateReviewSnapshot = {
      ...reviewSnapshot(),
      matches: { catalogItemId: existing ? existingId : null, productIds: [] },
      proposedCatalogItemFacts: { name: "Fury Sliver" },
      ...snapshotOverrides,
      membership: members.map(({ observation }) => ({
        observationId: observation.observationId,
        syncRunId: null,
        providerKey: observation.providerKey,
        externalKey: observation.externalKey,
        sourceRecordHash: observation.sourceRecordHash,
        sourceProfileKey: observation.sourceProfileKey,
        sourceProfileVersion: observation.sourceProfileVersion,
        sourceMappingFingerprint: observation.sourceMappingFingerprint,
        observedAt: at,
        addedAt: at,
      })),
    };
    const created = decideCatalogMergeCandidate(initialCatalogMergeCandidateState, {
      type: "CreateCatalogMergeCandidate",
      candidateId,
      snapshot,
      createdAt: at,
    });
    let candidateState = created.reduce(evolveCatalogMergeCandidate, initialCatalogMergeCandidateState);
    type Event = Readonly<{ type: string; data: unknown; metadata?: JsonObject }>;
    const streams = new Map<string, readonly Event[]>([
      [candidateStream, created],
      [itemStream, existing ?? []],
    ]);
    function keepCandidate(events: readonly CatalogMergeCandidateEvent[]) {
      streams.set(candidateStream, [...streams.get(candidateStream)!, ...events]);
      candidateState = events.reduce(evolveCatalogMergeCandidate, candidateState);
      return candidateState;
    }
    const recordCandidate = (command: Parameters<typeof decideCatalogMergeCandidate>[1]) =>
      keepCandidate(decideCatalogMergeCandidate(candidateState, command));
    recordCandidate({
      type: "PromoteCatalogMergeCandidate",
      reason: "Synthetic approval.",
      actor: { userId: "usr_synthetic", accountId: "acc_synthetic" },
      promotedAt: at,
    });
    const observationStates = new Map<string, typeof initialSourceObservationState>();
    function recordObservation(observation: CatalogProviderSourceObservationInput) {
      const streamId = sourceObservationStreamId(observation.observationId);
      const state = observationStates.get(streamId) ?? initialSourceObservationState;
      const events = decideSourceObservation(state, { type: "RecordSourceObservation", ...observation });
      streams.set(streamId, [...(streams.get(streamId) ?? []), ...events]);
      observationStates.set(streamId, events.reduce(evolveSourceObservation, state));
    }
    for (const { observation } of members) recordObservation(observation);
    let itemEvents = existing ?? [];
    let item = itemEvents.reduce(evolveCatalogItem, initialCatalogItemState);
    function recordItem(events: readonly CatalogItemEvent[]) {
      itemEvents = [...itemEvents, ...events];
      streams.set(itemStream, itemEvents);
      item = events.reduce(evolveCatalogItem, item);
    }
    const rows = (streamId: string): StoredEvent[] =>
      (streams.get(streamId) ?? []).map((event, index) => ({
        eventId: `evt_synthetic_${index + 1}`,
        streamId,
        eventType: event.type,
        payload: structuredClone(event.data) as JsonObject,
        streamVersion: index + 1,
        globalPosition: globalPositionFromBigInt(BigInt(index + 1)),
        tenantId: context.tenantId,
        performedByUserId: context.audit.performedByUserId,
        forAccountId: context.audit.forAccountId,
        occurredAt: at as StoredEvent["occurredAt"],
        recordedAt: at as StoredEvent["recordedAt"],
        metadata: event.metadata ?? {},
      }));
    const guard = vi.fn();
    const readStream = vi.fn<EventStore["readStream"]>(
      async ({ streamId, fromVersion = 1, limit = 1000, omitPayloadOf = [] }) =>
        rows(streamId)
          .slice(fromVersion - 1, fromVersion - 1 + limit)
          .map((event) => (omitPayloadOf.includes(event.eventType) ? { ...event, payload: {} } : event)),
    );
    const eventStore: EventStore = {
      readStream,
      appendToStream: vi.fn(),
      readAll: vi.fn(),
    };
    const promotionTargetExclusion: PromotionTargetExclusion = {
      detach: async () => {
        throw new Error("Synthetic promotion target exclusion does not detach references");
      },
      sharedReferences: async () => new Set(),
      async acquire({ selectTarget }) {
        const evidence: PromotionTargetDiscovery = {
          items: new Map([[targetId, item]]),
          histories: new Map([[itemStream, rows(itemStream)]]),
          bindings: new Map(),
          sources: new Map(),
          keys: new Map(),
          shared: new Map(),
        };
        return {
          targetId: await selectTarget(evidence, vi.fn()),
          evidence,
          append: async ({ expectedVersion, events }) => {
            expect(expectedVersion).toBe(itemEvents.length);
            const previousLength = itemEvents.length;
            const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
            recordItem(
              events.map((event, index) => ({
                ...codec.decode({
                  ...event,
                  streamVersion: previousLength + index + 1,
                } as Parameters<typeof codec.decode>[0]),
                ...(event.metadata ? { metadata: event.metadata } : {}),
              })),
            );
            return rows(itemStream).slice(previousLength);
          },
          guard,
          preparePlan: async () => 0,
          applyCommands: async (commands) => {
            for (const command of commands) recordItem(decideCatalogItem(item, command));
            return item;
          },
          applyPlan: async (plan, _context, keeper) => {
            expect(keeper!.expectedVersion).toBe(streams.get(candidateStream)!.length);
            for (const command of plan.commands) recordItem(decideCatalogItem(item, command));
            keepCandidate(
              keeper!.events.map(({ eventType, payload }) => ({ type: eventType, data: payload })) as never,
            );
          },
        };
      },
    };
    const db = createSyntheticDisplayIdentityQueryable({
      ...(templates === undefined ? {} : { templates }),
      referenceRecords: [
        {
          reference_record_id: referenceId,
          type_key: "set",
          key: "synthetic-set",
          name: "Synthetic set",
          attributes: {},
          relationships: [],
          status: "active",
        },
      ],
      fallback: {
        async query<T>(sql: string, values: readonly unknown[] = []) {
          const result = sql.includes(" AS id FROM catalog_")
            ? [{ id: values[0] }]
            : sql.includes("SELECT product_asset_sets FROM catalog_items")
              ? [{ product_asset_sets: item.productAssetSets }]
              : sql.includes('AS "officialCount"')
                ? sql.includes("language_code = 'en'")
                  ? (storedPrints.english ?? [])
                  : [storedPrints.own].filter(Boolean)
                : [];
          return { rows: result as T[], rowCount: result.length };
        },
      },
    });
    const { fetcher, putObject, getObject } = await stubCatalogPictureIO();
    const listProfileVersions = vi.fn(async (providerKey: string) =>
      [...new Set(members.map(({ version }) => version))].filter((entry) => entry.providerKey === providerKey),
    );
    const ports = {
      deps: { eventStore, db, promotionTargetExclusion, assetStorage: { putObject, getObject } },
      referenceData: {},
      profileVersions: { listProfileVersions },
      rolloutControlPolicy: { assertAllowed: vi.fn() },
      applyCandidateCommandAtVersion: async ({
        command,
      }: Parameters<CatalogMergeCandidateApplicationPorts["applyCandidateCommandAtVersion"]>[0]) =>
        recordCandidate(command),
    } as unknown as CatalogMergeCandidateApplicationPorts;
    const apply = (jobId = "job_synthetic_picture") =>
      applyCatalogMergeCandidatePromotion(ports, {
        candidateId,
        jobId,
        unitId: candidateId,
        approvalReason: "Synthetic approval.",
        context,
      });
    return {
      apply,
      fetcher,
      putObject,
      getObject,
      readStream,
      guard,
      listProfileVersions,
      plan: () => candidateState.promotionPlan!,
      item: () => item,
      itemEvents: () => itemEvents,
      recordItem,
      recordObservation,
      recordOtherCandidate(otherId: string) {
        streams.set(catalogMergeCandidateStreamId(otherId), created);
      },
      forgetPlannedBlueprintKey: () =>
        rewritePlan((plan) => {
          delete plan.catalogMapping.blueprintKey;
        }),
      /** The plan and Item as promotion wrote them before Catalog cut a card's corners. */
      forgetCardShape() {
        const before = <T>(value: T): T =>
          JSON.parse(JSON.stringify(value).replaceAll("-card-shape-v1-", "-trim-alpha-v1-")) as T;
        rewritePlan((plan) => Object.assign(plan, before(plan)));
        const earlier = before(itemEvents);
        itemEvents = [];
        item = initialCatalogItemState;
        recordItem(earlier);
      },
      /** The plan and Item as promotion wrote them before it recorded a card's variant. */
      forgetCardVariant() {
        rewritePlan((plan) => {
          const fields = plan.catalogMapping.fields as { fieldPath: string }[];
          plan.catalogMapping.fields = fields.filter(({ fieldPath }) => fieldPath !== "catalogItem.cardVariant");
          plan.commands = plan.commands.filter(({ fieldId }) => fieldId !== "card-variant");
        });
        const kept = itemEvents.filter(({ data }) => (data as { fieldId?: string }).fieldId !== "card-variant");
        itemEvents = [];
        item = initialCatalogItemState;
        recordItem(kept);
      },
    };

    type RecordedPlan = { catalogMapping: Record<string, unknown>; commands: { fieldId?: string }[] };
    function rewritePlan(edit: (plan: RecordedPlan) => void) {
      const recorded = streams.get(candidateStream)!.map((event) => {
        const data = structuredClone(event.data) as { plan?: RecordedPlan };
        if (data.plan) edit(data.plan);
        return { ...event, data };
      });
      streams.set(candidateStream, recorded);
      candidateState = (recorded as unknown as readonly CatalogMergeCandidateEvent[]).reduce(
        evolveCatalogMergeCandidate,
        initialCatalogMergeCandidateState,
      );
    }
  }

  it("carries only the resolver's support-safe display identity evidence on a blocked plan", async () => {
    const fixture = await arrange([member("scryfall", "magic-card-print")], null, [
      {
        key: "synthetic-matched-template",
        target_kind: "blueprint",
        target_id: "magic-card-print",
        priority: 1,
        title_template: "{item.unknown}",
        subtitle_template: null,
        required_field_keys: [],
      },
    ]);
    const failure = await fixture.apply().catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "promotion-plan-blocked:display-identity-unresolvable" });
    expect(failure).toHaveProperty("displayIdentity", {
      missingTokens: ["item.unknown"],
      templateKey: "synthetic-matched-template",
      templateReason: "unresolved-title-tokens",
    });
    expect(fixture.itemEvents()).toEqual([]);
  });

  function expectCatalogPicture(fixture: Awaited<ReturnType<typeof arrange>>, providerKey: string) {
    const [asset] = fixture.item().productAssetSets;
    expect(asset?.sourcePolicy).toMatchObject({
      sourceProviderKey: providerKey,
      approval: "catalog-owned-rehost-approved",
    });
    const detail = asset!.variants.find((variant) => variant.role === "catalog-detail" && variant.density === 1)!;
    expect(detail.publicUrl).toMatch(/^https:\/\/assets\.example\//);
    expect(fixture.plan().commands).toEqual(
      expect.arrayContaining([
        { type: "SetCatalogItemImageUrls", imageUrls: [detail.publicUrl] },
        { type: "SetCatalogItemProductAssetSets", productAssetSets: [asset] },
      ]),
    );
    expect(fixture.item().imageUrls).toEqual([detail.publicUrl]);
  }

  it.each<[string, ImageKind]>([
    ["scryfall", "magic-card-print"],
    ["scrydex", "one-piece-card-print"],
    ["scrydex", "one-piece-sealed-product"],
    ["ygoprodeck", "yugioh-card-print"],
    ["ygojson", "yugioh-sealed-product"],
  ])("rehosts %s %s evidence into a created Catalog Item", async (providerKey, kind) => {
    const fixture = await arrange([member(providerKey, kind)]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "create" });
    expectCatalogPicture(fixture, providerKey);
    expect(fixture.fetcher).toHaveBeenCalledTimes(1);
  });

  it("rehosts the picture of a card whose provider dates it by a release years ago", async () => {
    const card = member("scrydex", "one-piece-card-print");
    const fixture = await arrange([
      { ...card, observation: { ...card.observation, sourceUpdatedAt: "2022-12-02T00:00:00.000Z" } },
    ]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "create" });
    expectCatalogPicture(fixture, "scrydex");
  });

  const { scopeRecordId } = reviewSnapshot().identity;
  const scopeSet = {
    targetReferenceRecordId: scopeRecordId as ReferenceRecordId,
    referenceRecordIdsByTypeKey: { set: scopeRecordId },
  };

  describe("an applied Item promoted to a Set other than its scope's", () => {
    const setOf = (item: CatalogItemState) => item.fieldValues.find(({ fieldId }) => String(fieldId) === "set")?.value;
    const card = () => member("scrydex", "one-piece-card-print", "");
    const promoted = async (snapshotOverrides: Partial<CatalogMergeCandidateReviewSnapshot> = {}) => {
      const fixture = await arrange([card()], null, undefined, snapshotOverrides);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(setOf(fixture.item())).toEqual({ referenceId });
      return fixture;
    };

    it("moves to the scope's Set once", async () => {
      const fixture = await promoted();
      const before = fixture.itemEvents().length;
      vi.mocked(referenceHierarchy.resolvePromotionReferenceHierarchyReadOnly).mockResolvedValue(scopeSet);
      fixture.guard.mockClear();

      await expect(fixture.apply("job_synthetic_scope_set")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.guard.mock.calls).toEqual([[`catalog.reference-record-${scopeRecordId}`, 0]]);
      expect(fixture.itemEvents().slice(before)).toEqual([
        {
          type: "catalog.catalog-item.field-value-set",
          data: { fieldId: "set", value: { referenceId: scopeRecordId } },
          metadata: { correctedByCandidateId: "cand_synthetic_picture" },
        },
      ]);
      await expect(fixture.apply("job_synthetic_scope_set_again")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.itemEvents()).toHaveLength(before + 1);
    });

    it("stays when the scope is not the Set promotion would choose, or an operator chose one", async () => {
      const fixture = await promoted();
      await expect(fixture.apply("job_synthetic_other_scope")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(setOf(fixture.item())).toEqual({ referenceId });

      const chosen = { referenceId: "ref_synthetic_operator_set" };
      fixture.recordItem(
        decideCatalogItem(fixture.item(), {
          type: "SetCatalogItemFieldValue",
          fieldId: "set" as FieldId,
          value: chosen,
        }),
      );
      vi.mocked(referenceHierarchy.resolvePromotionReferenceHierarchyReadOnly).mockResolvedValue(scopeSet);
      await expect(fixture.apply("job_synthetic_operator_set")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(setOf(fixture.item())).toEqual(chosen);
    });

    it("stays when a reviewer chose the Set", async () => {
      const { observation } = card();
      const fixture = await promoted({
        fieldProvenance: [
          {
            fieldPath: "catalogItem.setName",
            value: "Reviewed set",
            observationId: observation.observationId,
            providerKey: observation.providerKey,
            sourceProfileKey: observation.sourceProfileKey,
            sourceProfileVersion: observation.sourceProfileVersion,
            confidence: "manual",
            evidence: {},
          },
        ],
      });
      vi.mocked(referenceHierarchy.resolvePromotionReferenceHierarchyReadOnly).mockResolvedValue(scopeSet);
      await expect(fixture.apply("job_synthetic_reviewed_set")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(setOf(fixture.item())).toEqual({ referenceId });
    });

    it("stays, and still gets its missing card back, when its reference evidence no longer resolves", async () => {
      const fixture = await arrangeAppliedWithoutCardBack(member("scryfall", "magic-card-print", ""));
      vi.mocked(referenceHierarchy.resolvePromotionReferenceHierarchyReadOnly).mockRejectedValue(
        new Error("promotion-reference-history-invalid:synthetic"),
      );
      await expect(fixture.apply("job_synthetic_unresolvable")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().imageFallback).not.toBeNull();
      expect(setOf(fixture.item())).toEqual({ referenceId });
    });

    it("fails, so it is retried, when its reference evidence cannot be read", async () => {
      const fixture = await promoted();
      vi.mocked(referenceHierarchy.resolvePromotionReferenceHierarchyReadOnly).mockRejectedValue(
        new Error("synthetic connection failure"),
      );
      await expect(fixture.apply("job_synthetic_outage")).rejects.toThrow("synthetic connection failure");
    });
  });

  it("gives both reference reads the candidate's scope", async () => {
    const fixture = await arrange([member("scrydex", "one-piece-card-print", "")]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    const scope = expect.objectContaining({ scopeRecordId });
    expect(referenceHierarchy.resolvePromotionReferenceHierarchy).toHaveBeenCalledWith(scope);
    expect(referenceHierarchy.resolvePromotionReferenceHierarchyReadOnly).toHaveBeenCalledWith(scope);
  });

  it.each<ImageKind>([
    "one-piece-card-print",
    "one-piece-sealed-product",
    "yugioh-card-print",
    "yugioh-sealed-product",
  ])("does not fetch or publish a TCGplayer picture for %s", async (kind) => {
    const fixture = await arrange([member("tcgplayer", kind)]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "create" });
    expect(fixture.item().productAssetSets).toEqual([]);
    expect(fixture.item().imageUrls).toEqual([]);
    expect(fixture.fetcher).not.toHaveBeenCalled();
    expect(fixture.putObject).not.toHaveBeenCalled();
  });

  it.each<string>(["ygojson", "ygoprodeck"])(
    "ignores unapproved %s sealed-product image evidence",
    async (provider) => {
      const fixture = await arrange([member(provider, "yugioh-sealed-product", imageUrls.ygoprodeck)]);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().productAssetSets).toEqual([]);
      expect(fixture.item().imageUrls).toEqual([]);
      expect(fixture.fetcher).not.toHaveBeenCalled();
      expect(fixture.putObject).not.toHaveBeenCalled();
    },
  );

  it.each(["", "https://images.example/unapproved.jpg"])(
    "uses Scrydex when YGOJSON has no approved picture (%s)",
    async (url) => {
      const fixture = await arrange([
        member("ygojson", "yugioh-sealed-product", url),
        member("scrydex", "yugioh-sealed-product", scrydexYugiohImage),
      ]);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expectCatalogPicture(fixture, "scrydex");
      expect(fixture.fetcher).toHaveBeenCalledExactlyOnceWith(
        scrydexYugiohImage,
        expect.objectContaining({ redirect: "manual" }),
      );
    },
  );

  it("uses only YGOJSON when both members have pictures, regardless of member order", async () => {
    const scrydex = member("scrydex", "yugioh-sealed-product", scrydexYugiohImage);
    const ygojson = member("ygojson", "yugioh-sealed-product");
    for (const members of [
      [scrydex, ygojson],
      [ygojson, scrydex],
    ]) {
      const fixture = await arrange(members);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expectCatalogPicture(fixture, "ygojson");
      expect(fixture.fetcher).toHaveBeenCalledExactlyOnceWith(
        imageUrls.ygojson,
        expect.objectContaining({ redirect: "manual" }),
      );
    }
  });

  it("does not use Scrydex when the YGOJSON picture cannot be downloaded", async () => {
    const fixture = await arrange([
      member("scrydex", "yugioh-sealed-product", scrydexYugiohImage),
      member("ygojson", "yugioh-sealed-product"),
    ]);
    fixture.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(fixture.apply()).resolves.toMatchObject({
      status: "promoted",
      diagnosticCode: "asset-processing-failed",
    });
    expect(fixture.item().productAssetSets).toEqual([]);
    expect(fixture.fetcher).toHaveBeenCalledExactlyOnceWith(imageUrls.ygojson, expect.anything());
    expect(fixture.putObject).not.toHaveBeenCalled();
  });

  it("never fetches an approved provider's non-image host", async () => {
    const fixture = await arrange([member("scrydex", "one-piece-card-print", imageUrls.tcgplayer)]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(fixture.item().imageUrls).toEqual([]);
    expect(fixture.fetcher).not.toHaveBeenCalled();
  });

  it("keeps the registered TCGplayer One Piece listing as evidence without using its picture or giving it Item authority", async () => {
    const version = catalogProviderIntegrationProfileVersions.find(
      (entry) => entry.providerKey === "tcgplayer" && entry.profileKey === "one-piece-single-card-product-sku",
    )!;
    const { observation, diagnostics } = normalizeCatalogProviderSourceObservation({
      contract: requireSourceObservationMappingContract(version),
      payload: { ...tcgplayerOnePieceCard, imageUrls: [imageUrls.tcgplayer!] },
      observedAt: at,
    });
    expect(diagnostics).toEqual([]);
    expect(observation?.normalized).toMatchObject({
      kind: "provider-product",
      tcg: "one-piece",
      imageUrls: [imageUrls.tcgplayer],
    });
    const fixture = await arrange([
      member("scrydex", "one-piece-card-print", ""),
      { observation: observation!, version },
    ]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(fixture.item().productAssetSets).toEqual([]);
    expect(fixture.item().imageUrls).toEqual([]);
    expect(fixture.fetcher).not.toHaveBeenCalled();
    expect(fixture.putObject).not.toHaveBeenCalled();
    expect(fixture.plan().profiles.map(({ providerKey }) => providerKey)).toEqual(["scrydex"]);
  });

  function registeredYugiohMember(providerKey: string, profileKey: string, payload: JsonValue) {
    const registered = catalogProviderIntegrationProfileVersions.find(
      (entry) => entry.providerKey === providerKey && entry.profileKey === profileKey && entry.active,
    )!;
    const version = {
      ...registered,
      profile: {
        ...registered.profile,
        duplicatePreventionMapping: { ...registered.profile.duplicatePreventionMapping, rules: [] },
      },
    } as CatalogProviderIntegrationProfileVersionRecord;
    const { observation, diagnostics } = normalizeCatalogProviderSourceObservation({
      contract: requireSourceObservationMappingContract(version),
      payload,
      observedAt: at,
    });
    expect(diagnostics).toEqual([]);
    return { observation: observation!, version };
  }

  it("promotes a registered YGOPRODeck card print with its Set reference", async () => {
    const card = registeredYugiohMember("ygoprodeck", "yugioh-card-print-reference-data", ygoprodeckCardPrint);
    expect(card.version.profile.capabilities).toContain("catalog-item-promotion");
    const fixture = await arrange([card], null, undefined, {
      proposedCatalogItemFacts: { name: "Dark Magician", collectorNumber: "SDY-006" },
    });
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "create" });
    expect(fixture.plan().profiles).toEqual([
      expect.objectContaining({ providerKey: "ygoprodeck", profileVersion: card.version.profileVersion }),
    ]);
    expect(fixture.plan().commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "AssignBlueprintToCatalogItem", blueprintId: "yugioh-card-print" }),
        expect.objectContaining({ type: "AssignCatalogItemToCategory", categoryId: "yugioh-card-prints" }),
        expect.objectContaining({ type: "SetCatalogItemFieldValue", fieldId: "set", value: { referenceId } }),
        expect.objectContaining({ type: "SetCatalogItemFieldValue", fieldId: "card-number", value: "SDY-006" }),
      ]),
    );
  });

  it("keeps a YGOPRODeck card print reference-only without the promotion capability", async () => {
    const card = registeredYugiohMember("ygoprodeck", "yugioh-card-print-reference-data", ygoprodeckCardPrint);
    const referenceOnly = {
      ...card,
      version: {
        ...card.version,
        profile: {
          ...card.version.profile,
          capabilities: card.version.profile.capabilities.filter((entry) => entry !== "catalog-item-promotion"),
        },
      } as CatalogProviderIntegrationProfileVersionRecord,
    };
    const fixture = await arrange([referenceOnly], null, undefined, {
      proposedCatalogItemFacts: { name: "Dark Magician" },
    });
    await expect(fixture.apply()).resolves.toMatchObject({
      status: "skipped-not-eligible",
      disposition: "reference-only",
    });
    expect(fixture.itemEvents()).toEqual([]);
  });

  it("promotes a registered YGOJSON sealed product with its Set reference", async () => {
    const sealed = registeredYugiohMember("ygojson", "yugioh-sealed-product-reference-data", ygojsonSealedProduct);
    expect(sealed.version.profile.catalogFieldMapping.fieldKeys.cardNumber).toBe("sealed-product-number");
    const fixture = await arrange([sealed], null, undefined, {
      proposedCatalogItemFacts: { name: "Legend of Blue Eyes White Dragon Booster Box" },
    });
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "create" });
    expect(fixture.plan().commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "AssignBlueprintToCatalogItem", blueprintId: "yugioh-sealed-product" }),
        expect.objectContaining({ type: "AssignCatalogItemToCategory", categoryId: "yugioh-sealed-products" }),
        expect.objectContaining({ type: "SetCatalogItemFieldValue", fieldId: "set", value: { referenceId } }),
      ]),
    );
  });

  function itemWithoutPicture(languageCode = "en") {
    const created = decideCatalogItem(initialCatalogItemState, {
      type: "CreateCatalogItem",
      itemId: existingId,
      languageCode,
      title: { defaultLocale: "en", values: { en: "Fury Sliver" } },
      subtitle: { defaultLocale: "en", values: { en: "" } },
      description: { defaultLocale: "en", values: { en: "" } },
    });
    const assigned = decideCatalogItem(created.reduce(evolveCatalogItem, initialCatalogItemState), {
      type: "AssignBlueprintToCatalogItem",
      blueprintId: magic.profile.catalogFieldMapping.blueprintKey as BlueprintId,
    });
    return [...created, ...assigned];
  }

  it("names the other-language Item and the references it already holds when it cannot take the candidate", async () => {
    const zhTwItem = itemWithoutPicture("zh-tw");
    const holder = zhTwItem.reduce(evolveCatalogItem, initialCatalogItemState);
    const shared = [
      { providerKey: "tcgplayer", externalKey: "product:600001" },
      { providerKey: "cardmarket", externalKey: "product:770001" },
    ];
    const linked = shared.flatMap((reference) =>
      decideCatalogItem(holder, { type: "LinkExternalCatalogItemReference", ...reference }),
    );
    const fixture = await arrange([member("scryfall", "magic-card-print")], [...zhTwItem, ...linked], undefined, {
      identity: { ...reviewSnapshot().identity, languageCode: "ja" },
      proposedExternalCatalogItemReferences: [...shared, { providerKey: "tcgplayer", externalKey: "product:600002" }],
    });

    const error = await fixture.apply().catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "promotion-plan-blocked:incompatible-target" });
    expect((error as Error).message).toBe(
      "promotion-plan-blocked:incompatible-target: cat_synthetic_existing (language zh-TW, blueprint " +
        `${magic.profile.catalogFieldMapping.blueprintKey}, draft) cannot take this candidate (language ja, blueprint ` +
        `${magic.profile.catalogFieldMapping.blueprintKey}); it holds cardmarket:product:770001, tcgplayer:product:600001`,
    );
    expect(fixture.putObject).not.toHaveBeenCalled();
  });

  it("refreshes a same-language Item whose stored language differs from the candidate identity only in case", async () => {
    const fixture = await arrange([member("scryfall", "magic-card-print")], itemWithoutPicture("zh-tw"), undefined, {
      identity: { ...reviewSnapshot().identity, languageCode: "zh-tw" },
    });
    expect(fixture.item().languageCode).toBe("zh-TW");

    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "refresh" });
  });

  it("adds a picture when application refreshes an existing Item without an asset set", async () => {
    const fixture = await arrange([member("scryfall", "magic-card-print")], itemWithoutPicture());
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "refresh" });
    expectCatalogPicture(fixture, "scryfall");
  });

  it.each<[string, ImageKind, string]>([
    ["scryfall", "magic-card-print", "https://cards.scryfall.io/normal/front/renamed.jpg"],
    ["ygojson", "yugioh-sealed-product", "https://ms.yugipedia.com//placeholder/renamed.png"],
  ])("leaves a stored %s source hash unchanged even when the evidence URL changes", async (provider, kind, newUrl) => {
    const first = await arrange([member(provider, kind)], itemWithoutPicture());
    await first.apply();
    expectCatalogPicture(first, provider);
    const second = await arrange([member(provider, kind, newUrl)], first.itemEvents());
    await expect(second.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "refresh" });
    expect(second.item().productAssetSets).toEqual(first.item().productAssetSets);
    expect(second.item().imageUrls).toEqual(first.item().imageUrls);
    expect(second.plan().commands.map(({ type }) => type)).not.toContain("SetCatalogItemProductAssetSets");
    expect(second.plan().commands.map(({ type }) => type)).not.toContain("SetCatalogItemImageUrls");
    expect(second.putObject).not.toHaveBeenCalled();
  });

  it("blocks disagreeing approved picture evidence before download", async () => {
    const first = member("scrydex", "one-piece-card-print");
    const fixture = await arrange([
      first,
      {
        ...first,
        observation: {
          ...member("scrydex", "one-piece-card-print", "https://images.scrydex.com/onepiece/different/large")
            .observation,
          observationId: `${first.observation.observationId}_different`,
        },
      },
    ]);
    await expect(fixture.apply()).rejects.toMatchObject({ code: "promotion-plan-blocked:asset-provenance-ambiguous" });
    expect(fixture.fetcher).not.toHaveBeenCalled();
    expect(fixture.plan()).toBeNull();
  });

  it.each([[null], ["No rarity mark"]])("promotes a Pokemon card as a draft with the rarity %s", async (rarity) => {
    const proposedCatalogItemFacts = { name: "Fury Sliver", ...(rarity ? { rarity } : {}) };
    const fixture = await arrange([member("tcgdex", "pokemon-card", "", { rarity })], null, undefined, {
      proposedCatalogItemFacts,
    });
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "create" });
    const item = fixture.item();
    expect(item.status).toBe("draft");
    expect(item.fieldValues.find(({ fieldId }) => String(fieldId) === "rarity")?.value ?? null).toBe(rarity);
  });

  describe("a card whose picture is on a host Catalog does not know", () => {
    const tcgplayerPicture = imageUrls.tcgplayer!;
    const lorcanaPicture = "https://images.lorcanajson.org/synthetic.webp";
    const pokemonCard = (imageBaseUrl: string) => {
      const card = member("tcgdex", "pokemon-card", "", { imageBaseUrl });
      const { connector } = catalogProviderIntegrationProfileVersions.find(
        ({ providerKey }) => providerKey === "tcgdex",
      )!.profile;
      return { ...card, version: { ...card.version, profile: { ...card.version.profile, connector } } };
    };
    const lorcanaCard = (url: string) => member("lorcanajson", "lorcana-card-print", url);
    const expectNoPicture = (fixture: Awaited<ReturnType<typeof arrange>>) => {
      expect(fixture.item().productAssetSets).toEqual([]);
      expect(fixture.item().imageUrls).toEqual([]);
      expect(fixture.putObject).not.toHaveBeenCalled();
    };

    it.each([
      ["Lorcana", () => lorcanaCard(tcgplayerPicture)],
      ["Lorcana", () => lorcanaCard("https://synthetic.invalid/card.webp")],
      ["Pokemon", () => pokemonCard("https://tcgplayer-cdn.tcgplayer.com/product")],
    ])("is promoted without it, and the host is never asked (%s)", async (_game, card) => {
      const fixture = await arrange([card()]);
      const outcome = await fixture.apply();
      expect(outcome).toMatchObject({ status: "promoted", appliedMode: "create" });
      expect(outcome).not.toHaveProperty("diagnosticCode");
      expect(fixture.fetcher).not.toHaveBeenCalled();
      expectNoPicture(fixture);
    });

    it.each([
      ["Lorcana", () => lorcanaCard(lorcanaPicture), lorcanaPicture],
      [
        "Pokemon",
        () => pokemonCard("https://assets.tcgdex.net/en/neo/neo3/20"),
        "https://assets.tcgdex.net/en/neo/neo3/20/high.webp",
      ],
    ])("is promoted without it when a known host redirects there (%s)", async (_game, card, address) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fixture = await arrange([card()]);
      fixture.fetcher.mockResolvedValue(new Response(null, { status: 302, headers: { location: tcgplayerPicture } }));
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "create" });
      expect(fixture.fetcher).toHaveBeenCalledExactlyOnceWith(address, expect.objectContaining({ redirect: "manual" }));
      expectNoPicture(fixture);
      const logged = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("promotion-picture"));
      expect(logged).toHaveLength(1);
      expect(JSON.parse(logged[0]!)).toMatchObject({ errorName: "PictureHostRefusedError" });
      expect(logged[0]).not.toContain("https://");
    });

    it("does not make a known picture ambiguous", async () => {
      const lorcast = member("lorcast", "lorcana-card-print", "https://synthetic.invalid/card.webp");
      const fixture = await arrange([lorcanaCard(lorcanaPicture), lorcast]);
      const scan = sharp({ create: { width: 63, height: 88, channels: 3, background: "#f4c700" } });
      const body = new Uint8Array(await scan.webp().toBuffer());
      fixture.fetcher.mockResolvedValueOnce(new Response(body, { headers: { "content-type": "image/webp" } }));
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().productAssetSets).toHaveLength(1);
    });
  });

  it("classifies a failed download without failing Catalog Item promotion", async () => {
    const fixture = await arrange([member("scryfall", "magic-card-print")]);
    fixture.fetcher.mockRejectedValueOnce(new Error("synthetic transport failure"));
    const outcome = await fixture.apply();
    expect(outcome).toMatchObject({ status: "promoted", diagnosticCode: "asset-processing-failed" });
    await expect(fixture.apply()).resolves.toEqual(outcome);
    expect(fixture.item().id).not.toBeNull();
    expect(fixture.item().productAssetSets).toEqual([]);
    expect(fixture.putObject).not.toHaveBeenCalled();
  });

  it("logs why a picture is missing without its source URL", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fixture = await arrange([member("scryfall", "magic-card-print")]);
    fixture.fetcher.mockResolvedValueOnce(new Response("generic_user_agent", { status: 400 }));
    await fixture.apply();
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        operation: "catalog.promotion-picture.failed",
        catalogItemId: fixture.item().id,
        providerKey: "scryfall",
        errorName: "BoundedHttpObjectError",
        code: "response-invalid",
        httpStatus: 400,
      },
    ]);
  });

  it("does not count a failed picture retry as another Catalog Item promotion", async () => {
    const fixture = await arrange([member("scryfall", "magic-card-print")]);
    fixture.fetcher.mockRejectedValue(new Error("synthetic transport failure"));
    await expect(fixture.apply()).resolves.toMatchObject({
      status: "promoted",
      diagnosticCode: "asset-processing-failed",
    });
    const before = fixture.itemEvents();

    await expect(fixture.apply("job_synthetic_picture_retry")).resolves.toMatchObject({
      status: "skipped-not-eligible",
      diagnosticCode: "asset-processing-failed",
      appliedCatalogItemId: null,
    });
    expect(fixture.itemEvents()).toEqual(before);
    expect(fixture.item().productAssetSets).toEqual([]);
    expect(fixture.fetcher).toHaveBeenCalledTimes(2);
    expect(fixture.putObject).not.toHaveBeenCalled();
  });

  it.each<[string, () => Response]>([
    ["its host has no file at the address", () => new Response("gone", { status: 404 })],
    ["its host answered with HTTP 403 instead of a picture", () => new Response("no", { status: 403 })],
    [
      "its host redirects to an address Catalog does not follow",
      () => new Response(null, { status: 301, headers: { location: "https://synthetic.invalid/card.jpg" } }),
    ],
    ["its file is too large", () => new Response("x", { headers: { "content-length": String(11 * 1024 * 1024) } })],
    [
      "its host could not be reached",
      () => {
        throw new Error("synthetic transport failure");
      },
    ],
    [
      "its file could not be read as a picture, or not be stored",
      () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    ],
  ])("says of a promoted card still without a picture that %s", async (words, answer) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fixture = await arrange([member("scryfall", "magic-card-print")]);
    fixture.fetcher.mockImplementation(async () => answer());
    await expect(fixture.apply()).resolves.toMatchObject({ diagnosticCode: "asset-processing-failed" });
    await expect(fixture.apply("job_synthetic_picture_retry")).resolves.toMatchObject({
      status: "skipped-not-eligible",
      reason: `Catalog Merge Candidate application is already complete; its picture could not be prepared: ${words}.`,
      diagnosticCode: "asset-processing-failed",
    });
  });

  it("fills an already-applied candidate's missing picture without rewriting its retained promotion", async () => {
    const fixture = await arrange([member("scryfall", "magic-card-print")]);
    fixture.fetcher.mockRejectedValueOnce(new Error("synthetic transport failure"));
    const first = await fixture.apply();
    const plan = fixture.plan();
    const before = fixture.itemEvents().length;

    const second = await fixture.apply("job_synthetic_picture_reapply");
    expect(second).toMatchObject({ status: "promoted", planFingerprint: first.planFingerprint });
    expect(second).not.toHaveProperty("diagnosticCode");
    expect(fixture.plan()).toEqual(plan);
    expect(
      fixture
        .itemEvents()
        .slice(before)
        .map(({ type }) => type),
    ).toEqual(["catalog.catalog-item.image-urls-set", "catalog.catalog-item.product-asset-sets-set"]);
    expect(fixture.item().productAssetSets).toHaveLength(1);
    const writes = fixture.putObject.mock.calls.length;

    await expect(fixture.apply("job_synthetic_picture_later")).resolves.toMatchObject({
      status: "skipped-not-eligible",
    });
    expect(fixture.fetcher).toHaveBeenCalledTimes(2);
    expect(fixture.putObject).toHaveBeenCalledTimes(writes);
    await expect(fixture.apply()).resolves.toEqual(first);
  });

  describe("a picture its provider supplies after promotion", () => {
    const pictured = ({ observation }: ReturnType<typeof member>, normalized: JsonObject = {}) =>
      ({
        ...observation,
        sourceRecordHash: `${observation.sourceRecordHash}-pictured`,
        normalized: { ...observation.normalized, imageUrls: [imageUrls[observation.providerKey]!], ...normalized },
      }) as CatalogProviderSourceObservationInput;
    async function arrangeWithoutPicture(card: ReturnType<typeof member>) {
      const { name, cardNumber } = card.observation.normalized as { name: string; cardNumber: string };
      const fixture = await arrange([card], null, undefined, {
        proposedCatalogItemFacts: { name, collectorNumber: cardNumber },
      });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().productAssetSets).toEqual([]);
      return fixture;
    }

    const yugiohCard = () =>
      registeredYugiohMember("ygoprodeck", "yugioh-card-print-reference-data", ygoprodeckCardPrint);

    it.each([
      ["YGOPRODeck", yugiohCard],
      ["Scryfall", () => member("scryfall", "magic-card-print", "")],
    ])("is added to the applied Item once and keeps its approval and plan (%s)", async (_provider, cardOf) => {
      const card = cardOf();
      const fixture = await arrangeWithoutPicture(card);
      const plan = fixture.plan();
      const before = fixture.itemEvents().length;
      await expect(fixture.apply("job_synthetic_unchanged")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      fixture.recordObservation(pictured(card));

      await expect(fixture.apply("job_synthetic_pictured")).resolves.toMatchObject({
        status: "promoted",
        planFingerprint: plan.planFingerprint,
      });
      expect(
        fixture
          .itemEvents()
          .slice(before)
          .map(({ type }) => type),
      ).toEqual(["catalog.catalog-item.image-urls-set", "catalog.catalog-item.product-asset-sets-set"]);
      expect(fixture.item().productAssetSets).toHaveLength(1);
      expect(fixture.plan()).toEqual(plan);

      await expect(fixture.apply("job_synthetic_pictured_again")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.fetcher).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["YGOPRODeck", yugiohCard],
      ["Scryfall", () => member("scryfall", "magic-card-print", "")],
    ])("does not replace a picture an operator gave the Item (%s)", async (_provider, cardOf) => {
      const card = cardOf();
      const fixture = await arrangeWithoutPicture(card);
      const imageUrls = ["https://assets.example/operator.webp"];
      fixture.recordItem(decideCatalogItem(fixture.item(), { type: "SetCatalogItemImageUrls", imageUrls }));
      fixture.recordObservation(pictured(card));

      await expect(fixture.apply("job_synthetic_operator_picture")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.item()).toMatchObject({ imageUrls, productAssetSets: [] });
      expect(fixture.fetcher).not.toHaveBeenCalled();
    });

    it.each([
      ["YGOPRODeck", yugiohCard],
      ["Scryfall", () => member("scryfall", "magic-card-print", "")],
    ])("is not added when an operator removed the address the Item had (%s)", async (_provider, cardOf) => {
      const card = cardOf();
      const fixture = await arrangeWithoutPicture(card);
      for (const imageUrls of [["https://assets.example/operator.webp"], []])
        fixture.recordItem(decideCatalogItem(fixture.item(), { type: "SetCatalogItemImageUrls", imageUrls }));
      fixture.recordObservation(pictured(card));

      await expect(fixture.apply("job_synthetic_operator_removal")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.item()).toMatchObject({ imageUrls: [], productAssetSets: [] });
      expect(fixture.fetcher).not.toHaveBeenCalled();
    });

    it("is not taken from a record its provider has since given to another product", async () => {
      const card = member("scryfall", "magic-card-print", "");
      const fixture = await arrangeWithoutPicture(card);
      const { mergeIdentity } = card.observation.normalized;
      fixture.recordObservation(
        pictured(card, {
          cardNumber: "999",
          mergeIdentity: { ...mergeIdentity, collectorNumber: "999" },
        } as JsonObject),
      );

      await expect(fixture.apply("job_synthetic_other_card")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.fetcher).not.toHaveBeenCalled();
    });

    it("is left out when providers disagree, and the Item still gets its missing card back", async () => {
      const first = member("scryfall", "magic-card-print", "");
      const second = {
        ...first,
        observation: { ...first.observation, observationId: `${first.observation.observationId}_second` },
      };
      const fixture = await arrangeAppliedWithoutCardBack(first, second);
      fixture.recordObservation(pictured(first));
      fixture.recordObservation(
        pictured(second, { imageUrls: ["https://cards.scryfall.io/normal/front/different.jpg?1790000000"] }),
      );

      await expect(fixture.apply("job_synthetic_disagreeing")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item()).toMatchObject({ productAssetSets: [], imageFallback: { usage: "permanent" } });
      expect(fixture.fetcher).not.toHaveBeenCalled();
    });

    it("is not used when an operator already removed the Item's picture", async () => {
      const card = yugiohCard();
      const fixture = await arrangeWithoutPicture(card);
      fixture.recordItem([
        { type: "catalog.catalog-item.product-asset-sets-set", data: { productAssetSets: [] } },
      ] as unknown as readonly CatalogItemEvent[]);
      fixture.recordObservation(pictured(card));

      await expect(fixture.apply("job_synthetic_removed")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.item().productAssetSets).toEqual([]);
      expect(fixture.fetcher).not.toHaveBeenCalled();
    });
  });

  describe("a Pokemon card's picture", () => {
    const address = "https://assets.tcgdex.net/en/swsh/swsh12.5/GG35";
    const { connector } = catalogProviderIntegrationProfileVersions.find(
      ({ providerKey }) => providerKey === "tcgdex",
    )!.profile;
    const pokemonCard = (imageBaseUrl: string | null) => {
      const card = member("tcgdex", "pokemon-card", "", { imageBaseUrl });
      return { ...card, version: { ...card.version, profile: { ...card.version.profile, connector } } };
    };
    const later = (sourceRecordHash: string) => ({ ...pokemonCard(address).observation, sourceRecordHash });
    const answerWithPicture = async (fixture: Awaited<ReturnType<typeof arrange>>) => {
      const scan = sharp({ create: { width: 63, height: 88, channels: 3, background: "#f4c700" } });
      const body = new Uint8Array(await scan.webp().toBuffer());
      fixture.fetcher.mockResolvedValueOnce(new Response(body, { headers: { "content-type": "image/webp" } }));
    };

    it("is left out when its address has none, and is filled in once it does", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fixture = await arrange([pokemonCard(address)]);
      fixture.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await expect(fixture.apply()).resolves.toMatchObject({
        status: "promoted",
        appliedMode: "create",
        diagnosticCode: "asset-processing-failed",
      });
      expect(fixture.item()).toMatchObject({ productAssetSets: [], imageUrls: [] });

      await answerWithPicture(fixture);
      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().productAssetSets).toHaveLength(1);
    });

    it.each([
      ["gave the Item", [["https://assets.example/operator.webp"]]],
      ["removed from the Item", [["https://assets.example/operator.webp"], []]],
    ])("does not replace a picture an operator %s", async (_what, addresses) => {
      const fixture = await arrange([pokemonCard(null)]);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      const imageUrls = addresses.at(-1)!;
      for (const urls of addresses)
        fixture.recordItem(decideCatalogItem(fixture.item(), { type: "SetCatalogItemImageUrls", imageUrls: urls }));
      fixture.recordObservation(later("synthetic-later"));
      await answerWithPicture(fixture);

      await expect(fixture.apply("job_synthetic_operator_picture")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.item()).toMatchObject({ imageUrls, productAssetSets: [] });
      expect(fixture.fetcher).not.toHaveBeenCalled();
    });

    it.each<[string, () => Promise<Response>, boolean]>([
      ["is unavailable", async () => new Response(null, { status: 503 }), true],
      ["asks to slow down", async () => new Response(null, { status: 429 }), true],
      ["refuses the connection", () => Promise.reject(new TypeError("fetch failed")), true],
      ["forbids the request", async () => new Response(null, { status: 403 }), false],
      ["sends no picture", async () => new Response("<p>", { headers: { "content-type": "text/html" } }), false],
    ])("fails the card when its host %s, and says whether that can pass", async (_case, answer, passes) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fixture = await arrange([pokemonCard(address)]);
      fixture.fetcher.mockImplementationOnce(answer);
      const failure: unknown = await fixture.apply().catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "asset-processing-failed" });
      expect(isPassingPictureFailure(failure)).toBe(passes);
      expect(fixture.item().id).toBeNull();
    });

    describe("at an address Catalog worked out, because TCGdex's record names none", () => {
      const promo = "https://assets.tcgdex.net/en/me/mep/027";
      const recorded = (imageBaseUrl: string, image?: string, sourceRecordHash?: string) => {
        const card = pokemonCard(imageBaseUrl);
        const sourcePayload = { id: "mep-027", localId: "027", ...(image ? { image } : {}) };
        const hash = sourceRecordHash ? { sourceRecordHash } : {};
        return { ...card, observation: { ...card.observation, ...hash, sourcePayload } };
      };
      const page = async () => new Response("<p>", { headers: { "content-type": "text/html" } });

      it.each<[string, () => Promise<Response>]>([
        ["a page", page],
        ["a refusal", async () => new Response(null, { status: 403 })],
        ["nothing", async () => new Response(null, { status: 404 })],
      ])("is left out when the host answers with %s", async (_case, answer) => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const fixture = await arrange([recorded(promo)]);
        fixture.fetcher.mockImplementationOnce(answer);
        await expect(fixture.apply()).resolves.toMatchObject({
          status: "promoted",
          appliedMode: "create",
          diagnosticCode: "asset-processing-failed",
        });
        expect(fixture.item()).toMatchObject({ productAssetSets: [], imageUrls: [] });
      });

      it("still fails the card when the host cannot answer, so that it is tried again", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const fixture = await arrange([recorded(promo)]);
        fixture.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
        const failure: unknown = await fixture.apply().catch((error: unknown) => error);
        expect(isPassingPictureFailure(failure)).toBe(true);
        expect(fixture.item().id).toBeNull();
      });

      it("still fails the card when its record names that address and a page answers", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const fixture = await arrange([recorded(promo, promo)]);
        fixture.fetcher.mockImplementationOnce(page);
        await expect(fixture.apply()).rejects.toMatchObject({ code: "asset-processing-failed" });
        expect(fixture.item().id).toBeNull();
      });

      it.each<[string, () => Promise<Response>]>([
        ["has no file", async () => new Response(null, { status: 404 })],
        ["is unavailable", async () => new Response(null, { status: 503 })],
        ["is gone", () => Promise.reject(new TypeError("fetch failed"))],
        ["sends a page as a PNG", async () => new Response("<p>", { headers: { "content-type": "image/png" } })],
      ])("is left out when pokemon-tcg-data's host %s, and stored as WebP later", async (_what, answer) => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const elsewhere = "https://images.pokemontcg.io/smp/SM170_hires.png";
        const fixture = await arrange([recorded(elsewhere)]);
        fixture.fetcher.mockImplementationOnce(answer);
        await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "create" });
        expect(fixture.item()).toMatchObject({ productAssetSets: [], imageUrls: [] });

        const png = await sharp({ create: { width: 630, height: 880, channels: 3, background: "#884422" } })
          .png()
          .toBuffer();
        fixture.fetcher.mockResolvedValueOnce(
          new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } }),
        );
        await expect(fixture.apply("job_synthetic_elsewhere")).resolves.toMatchObject({ status: "promoted" });
        expect(fixture.item().productAssetSets).toMatchObject([
          { sourcePolicy: { sourceUrlHost: "images.pokemontcg.io", sourceContentType: "image/webp" } },
        ]);
        expect(fixture.fetcher.mock.calls.map((call: readonly unknown[]) => String(call[0]))).toEqual([
          elsewhere,
          elsewhere,
        ]);
      });

      it("gives way to a picture a later record names", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const fixture = await arrange([recorded(promo)]);
        fixture.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
        await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
        const named = "https://assets.tcgdex.net/en/me/mep-named/027";
        fixture.recordObservation(recorded(named, named, "synthetic-named").observation);

        await answerWithPicture(fixture);
        await expect(fixture.apply("job_synthetic_named")).resolves.toMatchObject({ status: "promoted" });
        expect(fixture.item().productAssetSets).toHaveLength(1);
        expect(fixture.fetcher.mock.calls.map((call: readonly unknown[]) => String(call[0]))).toEqual([
          `${promo}/high.webp`,
          `${named}/high.webp`,
        ]);
      });

      it("is asked for again when the latest record names none either", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const fixture = await arrange([recorded(promo)]);
        fixture.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
        await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
        const card = recorded(promo, undefined, "synthetic-unnamed").observation;
        fixture.recordObservation({
          ...card,
          normalized: { ...card.normalized, imageBaseUrl: null },
        } as typeof card);

        await answerWithPicture(fixture);
        await expect(fixture.apply("job_synthetic_unnamed")).resolves.toMatchObject({ status: "promoted" });
        expect(fixture.item().productAssetSets).toHaveLength(1);
      });
    });

    it("is kept when a later record's address has none", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const first = await arrange([pokemonCard(address)], itemWithoutPicture());
      await answerWithPicture(first);
      await expect(first.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "refresh" });
      const { productAssetSets } = first.item();
      expect(productAssetSets).toHaveLength(1);

      for (const imageBaseUrl of [address, null]) {
        const second = await arrange([pokemonCard(imageBaseUrl)], first.itemEvents());
        second.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
        await expect(second.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "refresh" });
        expect(second.item().productAssetSets).toEqual(productAssetSets);
      }
    });

    it("is added to the applied Item after another import, and nothing else of it changes", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const card = pokemonCard(null);
      const { name, cardNumber } = card.observation.normalized as { name: string; cardNumber: string };
      const fixture = await arrange([card], null, undefined, {
        proposedCatalogItemFacts: { name, collectorNumber: cardNumber },
      });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      const plan = fixture.plan();
      const applied = fixture.item();
      const before = fixture.itemEvents().length;
      fixture.recordObservation(later("synthetic-pictured"));

      fixture.fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(fixture.apply("job_synthetic_unavailable")).resolves.toMatchObject({
        status: "skipped-not-eligible",
        diagnosticCode: "asset-processing-failed",
      });
      expect(fixture.itemEvents()).toHaveLength(before);

      await answerWithPicture(fixture);
      await expect(fixture.apply("job_synthetic_pictured")).resolves.toMatchObject({ status: "promoted" });
      const added = fixture.itemEvents().slice(before);
      expect(added.map(({ type }) => type)).toEqual(["catalog.catalog-item.product-asset-sets-set"]);
      expect(fixture.item()).toEqual({ ...applied, productAssetSets: fixture.item().productAssetSets });
      expect(fixture.item().productAssetSets).toHaveLength(1);
      expect(fixture.plan()).toEqual(plan);

      await expect(fixture.apply("job_synthetic_again")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.fetcher).toHaveBeenCalledTimes(2);
    });
  });

  describe("the picture of a Pokemon card whose record names one of its own print since", () => {
    const shared = "https://assets.tcgdex.net/en/base/base1/4";
    const own = "https://images.scrydex.com/pokemon/base1-4u/large";
    const { connector } = catalogProviderIntegrationProfileVersions.find(
      ({ providerKey }) => providerKey === "tcgdex",
    )!.profile;
    const charizard = (imageBaseUrl: string) => {
      const card = member("tcgdex", "pokemon-card", "", { imageBaseUrl });
      return { ...card, version: { ...card.version, profile: { ...card.version.profile, connector } } };
    };
    const scan = (background: string) => sharp({ create: { width: 63, height: 88, channels: 3, background } });
    const ownPicture = async () =>
      new Response(new Uint8Array(await scan("#0044cc").png().toBuffer()), {
        headers: { "content-type": "image/png" },
      });

    /** The applied Item with its card's one picture, and a later record that names the print's own. */
    async function arrangeShared() {
      const fixture = await arrange([charizard(shared)]);
      fixture.fetcher.mockResolvedValueOnce(
        new Response(new Uint8Array(await scan("#f4c700").webp().toBuffer()), {
          headers: { "content-type": "image/webp" },
        }),
      );
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      fixture.recordObservation({ ...charizard(own).observation, sourceRecordHash: "synthetic-own-print" });
      fixture.fetcher.mockClear();
      return fixture;
    }

    it("is replaced by it, once", async () => {
      const fixture = await arrangeShared();
      const before = fixture.item();
      fixture.fetcher.mockResolvedValueOnce(await ownPicture());
      await expect(fixture.apply("job_synthetic_print")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item()).toEqual({ ...before, productAssetSets: fixture.item().productAssetSets });
      expect(fixture.item().productAssetSets).toMatchObject([
        { sourcePolicy: { sourceProviderKey: "tcgdex", sourceUrlHost: "images.scrydex.com" } },
      ]);
      expect(fixture.fetcher).toHaveBeenCalledExactlyOnceWith(own, expect.anything());

      await expect(fixture.apply("job_synthetic_again")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.fetcher).toHaveBeenCalledOnce();
    });

    it("stays while the card's records name different ones", async () => {
      const second = { observationId: "obs_synthetic_second", externalKey: "synthetic-second" };
      const other = "https://images.scrydex.com/pokemon/base1-4s/large";
      const first = charizard(shared);
      const fixture = await arrange([first, { ...first, observation: { ...first.observation, ...second } }]);
      fixture.fetcher.mockResolvedValueOnce(
        new Response(new Uint8Array(await scan("#f4c700").webp().toBuffer()), {
          headers: { "content-type": "image/webp" },
        }),
      );
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      fixture.fetcher.mockClear();
      const name = (pictures: readonly [string, string], sourceRecordHash: string) =>
        pictures.forEach((url, index) =>
          fixture.recordObservation({
            ...charizard(url).observation,
            ...(index === 1 ? second : {}),
            sourceRecordHash,
          }),
        );
      const expectToStay = async (job: string) => {
        const before = fixture.item();
        await expect(fixture.apply(job)).resolves.toMatchObject({ status: "skipped-not-eligible" });
        expect(fixture.item()).toEqual(before);
      };

      name([own, other], "synthetic-differs");
      await expectToStay("job_synthetic_differs");
      expect(fixture.fetcher).not.toHaveBeenCalled();

      name([own, own], "synthetic-agrees");
      fixture.fetcher.mockResolvedValueOnce(await ownPicture());
      await expect(fixture.apply("job_synthetic_agrees")).resolves.toMatchObject({ status: "promoted" });

      // The Item has the picture one of them names, and the other one's does not take turns with it.
      name([own, other], "synthetic-differs-again");
      await expectToStay("job_synthetic_differs_again");
      expect(fixture.fetcher).toHaveBeenCalledOnce();
    });

    it("gets its corners cut when the print's own cannot be had", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fixture = await arrangeShared();
      fixture.forgetCardShape();
      fixture.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await expect(fixture.apply("job_synthetic_corners")).resolves.toMatchObject({
        status: "promoted",
        diagnosticCode: "asset-processing-failed",
      });
      expect(fixture.item().productAssetSets).toMatchObject([{ sourcePolicy: { sourceUrlHost: "assets.tcgdex.net" } }]);
      expect(JSON.stringify(fixture.item().productAssetSets)).not.toContain("-trim-alpha-v1-");
    });

    it("stays when the print's own cannot be had", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fixture = await arrangeShared();
      const before = fixture.item();
      for (const status of [404, 503]) {
        fixture.fetcher.mockResolvedValueOnce(new Response(null, { status }));
        await expect(fixture.apply(`job_synthetic_${status}`)).resolves.toMatchObject({
          status: "skipped-not-eligible",
          diagnosticCode: "asset-processing-failed",
        });
        expect(fixture.item()).toEqual(before);
      }
    });

    it.each([
      ["gave the Item another", [["https://assets.example/operator.webp"]]],
      ["took it away", [["https://assets.example/operator.webp"], []]],
    ])("stays as an operator left it who %s", async (_what, addresses) => {
      const fixture = await arrangeShared();
      for (const imageUrls of addresses)
        fixture.recordItem(decideCatalogItem(fixture.item(), { type: "SetCatalogItemImageUrls", imageUrls }));
      const before = fixture.item();
      await expect(fixture.apply("job_synthetic_operator")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.item()).toEqual(before);
      expect(fixture.fetcher).not.toHaveBeenCalled();
    });
  });

  describe("the note that a Pokemon card's picture shows another print", () => {
    const shared = "https://assets.tcgdex.net/en/base/base1/4";
    const own = "https://images.scrydex.com/pokemon/base1-4r/large";
    const note = "The picture shows another print of this card.";
    const earlierNote =
      "TCGDex provides one image for this card number. This Catalog Item represents the Reverse Holofoil variant, so the image may not show the exact foil or pattern.";
    const { connector } = catalogProviderIntegrationProfileVersions.find(
      ({ providerKey }) => providerKey === "tcgdex",
    )!.profile;
    const reverse = (imageBaseUrl: string, imageDisclaimer: string | null) => {
      const card = member("tcgdex", "pokemon-card", "", { imageBaseUrl, imageDisclaimer });
      return { ...card, version: { ...card.version, profile: { ...card.version.profile, connector } } };
    };
    const answer = async (fixture: Awaited<ReturnType<typeof arrange>>, type: "webp" | "png" = "webp") => {
      const background = type === "webp" ? "#f4c700" : "#0044cc";
      const scan = sharp({ create: { width: 63, height: 88, channels: 3, background } }).toFormat(type);
      fixture.fetcher.mockResolvedValueOnce(
        new Response(new Uint8Array(await scan.toBuffer()), { headers: { "content-type": `image/${type}` } }),
      );
    };
    const description = (fixture: Awaited<ReturnType<typeof arrange>>) => fixture.item().description.values.en ?? "";
    const say = (fixture: Awaited<ReturnType<typeof arrange>>, words: string) =>
      fixture.recordItem(
        decideCatalogItem(fixture.item(), {
          type: "ReviseCatalogItemMetadata",
          title: fixture.item().title!,
          subtitle: fixture.item().subtitle,
          description: { defaultLocale: "en", values: { en: words } },
        }),
      );

    /** The Item as the scope review made it before it wrote the note, and the record that has one. */
    async function arrangeWithoutNote() {
      const fixture = await arrange([reverse(shared, null)]);
      await answer(fixture);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(description(fixture)).toBe("");
      fixture.recordObservation({ ...reverse(shared, note).observation, sourceRecordHash: "synthetic-with-note" });
      return fixture;
    }

    it("is written with the picture", async () => {
      const fixture = await arrange([reverse(shared, note)]);
      await answer(fixture);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "create" });
      expect(description(fixture)).toBe(note);
    });

    it("waits for the picture when its host has none yet", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fixture = await arrange([reverse(shared, note)]);
      fixture.fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(description(fixture)).toBe("");

      await answer(fixture);
      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().productAssetSets).toHaveLength(1);
      expect(description(fixture)).toBe(note);
    });

    it("is added once to an Item promoted without it", async () => {
      const fixture = await arrangeWithoutNote();
      const before = fixture.item();
      const events = fixture.itemEvents().length;
      await expect(fixture.apply("job_synthetic_note")).resolves.toMatchObject({ status: "promoted" });
      expect(
        fixture
          .itemEvents()
          .slice(events)
          .map(({ type }) => type),
      ).toEqual(["catalog.catalog-item.metadata-revised"]);
      expect(fixture.item()).toEqual({ ...before, description: { defaultLocale: "en", values: { en: note } } });

      await expect(fixture.apply("job_synthetic_again")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.itemEvents()).toHaveLength(events + 1);
    });

    it.each([
      ["someone's own words", ["A card with a printing error."]],
      ["a description someone emptied", ["A card with a printing error.", ""]],
    ])("does not replace %s", async (_what, words) => {
      const fixture = await arrangeWithoutNote();
      for (const said of words) say(fixture, said);
      await expect(fixture.apply("job_synthetic_own_words")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(description(fixture)).toBe(words.at(-1));
    });

    it("is not added beside a picture an operator gave", async () => {
      const fixture = await arrangeWithoutNote();
      const imageUrls = ["https://assets.example/operator.webp"];
      fixture.recordItem(decideCatalogItem(fixture.item(), { type: "SetCatalogItemImageUrls", imageUrls }));
      await expect(fixture.apply("job_synthetic_operator")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(description(fixture)).toBe("");
    });

    it("takes the place of an earlier one, also from a record imported with it", async () => {
      const fixture = await arrange([reverse(shared, earlierNote)]);
      await answer(fixture);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(description(fixture)).toBe(note);

      say(fixture, earlierNote);
      await expect(fixture.apply("job_synthetic_words")).resolves.toMatchObject({ status: "promoted" });
      expect(description(fixture)).toBe(note);
      await expect(fixture.apply("job_synthetic_again")).resolves.toMatchObject({ status: "skipped-not-eligible" });
    });

    it.each([note, earlierNote])("goes when the Item gets its print's own picture: %s", async (written) => {
      const fixture = await arrange([reverse(shared, note)]);
      await answer(fixture);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      say(fixture, written);
      fixture.recordObservation({ ...reverse(own, null).observation, sourceRecordHash: "synthetic-own-print" });
      await answer(fixture, "png");
      await expect(fixture.apply("job_synthetic_print")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().productAssetSets).toMatchObject([
        { sourcePolicy: { sourceUrlHost: "images.scrydex.com" } },
      ]);
      expect(description(fixture)).toBe("");
    });
  });

  describe("a card picture made before Catalog cut a card's corners", () => {
    const tcgdex = catalogProviderIntegrationProfileVersions.find(({ providerKey }) => providerKey === "tcgdex")!;
    const cards = {
      Pokemon() {
        const card = member("tcgdex", "pokemon-card", "", { imageBaseUrl: "https://assets.tcgdex.net/en/neo/neo3/20" });
        const profile = { ...card.version.profile, connector: tcgdex.profile.connector };
        return { ...card, version: { ...card.version, profile } };
      },
      Lorcana: () => member("lorcanajson", "lorcana-card-print", "https://images.lorcanajson.org/synthetic.webp"),
      Magic: () => member("scryfall", "magic-card-print"),
      "One Piece": () => member("scrydex", "one-piece-card-print"),
      "Yu-Gi-Oh!"() {
        const card = registeredYugiohMember("ygoprodeck", "yugioh-card-print-reference-data", ygoprodeckCardPrint);
        const normalized = { ...card.observation.normalized, imageUrls: [imageUrls.ygoprodeck!] };
        return { ...card, observation: { ...card.observation, normalized } as CatalogProviderSourceObservationInput };
      },
    };
    async function arrangeUncut(card = cards.Magic()) {
      const { name, cardNumber } = card.observation.normalized as { name: string; cardNumber: string };
      const fixture = await arrange([card], null, undefined, {
        proposedCatalogItemFacts: { name, collectorNumber: cardNumber },
      });
      const scan = sharp({ create: { width: 63, height: 88, channels: 3, background: "#f4c700" } });
      const body = new Uint8Array(await scan.webp().toBuffer());
      fixture.fetcher.mockResolvedValueOnce(new Response(body, { headers: { "content-type": "image/webp" } }));
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      fixture.forgetCardShape();
      expect(fixture.item().productAssetSets).toHaveLength(1);
      fixture.fetcher.mockClear();
      fixture.putObject.mockClear();
      return fixture;
    }
    const versions = (item: CatalogItemState) => [
      ...new Set(
        item.productAssetSets.flatMap(({ variants }) =>
          variants.map(({ storageKey }) => /-(card-shape|trim-alpha)-v1-/.exec(storageKey)?.[1]),
        ),
      ),
    ];
    const expectUntouched = async (fixture: Awaited<ReturnType<typeof arrange>>) => {
      const before = fixture.itemEvents();
      await expect(fixture.apply("job_synthetic_corners")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.itemEvents()).toEqual(before);
      expect(fixture.putObject).not.toHaveBeenCalled();
      expect(fixture.fetcher).not.toHaveBeenCalled();
    };

    it.each([
      ["Pokemon", false],
      ["Lorcana", false],
      ["Magic", true],
      ["One Piece", true],
      ["Yu-Gi-Oh!", true],
    ] as const)("is made again once from the Item's own stored source (%s)", async (game, hasAddress) => {
      const fixture = await arrangeUncut(cards[game]());
      const plan = fixture.plan();
      const [uncut] = fixture.item().productAssetSets;
      const before = fixture.itemEvents().length;
      expect(versions(fixture.item())).toEqual(["trim-alpha"]);
      expect(fixture.item().imageUrls).toHaveLength(hasAddress ? 1 : 0);

      const outcome = await fixture.apply("job_synthetic_corners");
      expect(outcome).toMatchObject({ status: "promoted", planFingerprint: plan.planFingerprint });
      expect(outcome).not.toHaveProperty("diagnosticCode");
      expect(
        fixture
          .itemEvents()
          .slice(before)
          .map(({ type }) => type),
      ).toEqual([
        ...(hasAddress ? ["catalog.catalog-item.image-urls-set"] : []),
        "catalog.catalog-item.product-asset-sets-set",
      ]);
      const [cut] = fixture.item().productAssetSets;
      expect(versions(fixture.item())).toEqual(["card-shape"]);
      expect({ ...cut, variants: [] }).toEqual({ ...uncut, variants: [] });
      expect(fixture.item().imageUrls).toEqual(
        hasAddress
          ? [cut!.variants.find(({ role, density }) => role === "catalog-detail" && density === 1)!.publicUrl]
          : [],
      );
      expect(fixture.plan()).toEqual(plan);
      expect(fixture.fetcher).not.toHaveBeenCalled();
      expect(fixture.putObject).toHaveBeenCalledTimes(cut!.variants.length);

      fixture.putObject.mockClear();
      await expectUntouched(fixture);
    });

    it("stays removed when it was taken down, before or while its sizes were being made", async () => {
      const removal = (item: CatalogItemState) =>
        decideCatalogItem(item, { type: "SetCatalogItemProductAssetSets", productAssetSets: [] });
      const removed = await arrangeUncut();
      removed.recordItem(removal(removed.item()));
      await expectUntouched(removed);

      const during = await arrangeUncut();
      const read = during.getObject.getMockImplementation()!;
      during.getObject.mockImplementation(async (key) => {
        during.recordItem(removal(during.item()));
        return read(key);
      });
      await expect(during.apply("job_synthetic_corners")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(during.item().productAssetSets).toEqual([]);
    });

    it("is left alone when its Item is removed, before or while its sizes were being made", async () => {
      const remove = (item: CatalogItemState) => decideCatalogItem(item, { type: "RemoveDraftCatalogItem" });
      const removed = await arrangeUncut();
      removed.recordItem(remove(removed.item()));
      await expectUntouched(removed);

      const during = await arrangeUncut();
      const uncut = during.item().productAssetSets;
      const read = during.getObject.getMockImplementation()!;
      during.getObject.mockImplementation(async (key) => {
        during.recordItem(remove(during.item()));
        return read(key);
      });
      await expect(during.apply("job_synthetic_corners")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(during.item()).toMatchObject({ status: "removed", productAssetSets: uncut });
    });

    it("is left alone beside another picture, and so is a picture Catalog did not make this way", async () => {
      const several = await arrangeUncut();
      const [uncut] = several.item().productAssetSets;
      several.recordItem(
        decideCatalogItem(several.item(), {
          type: "SetCatalogItemProductAssetSets",
          productAssetSets: [uncut!, { ...uncut!, sourceHash: "synthetic-other" }],
        }),
      );
      await expectUntouched(several);

      const chosen = await arrangeUncut();
      chosen.recordItem(
        decideCatalogItem(chosen.item(), {
          type: "SetCatalogItemProductAssetSets",
          productAssetSets: [
            {
              ...uncut!,
              variants: uncut!.variants.map((variant) => ({ ...variant, storageKey: `operator/${variant.role}.webp` })),
            },
          ],
        }),
      );
      await expectUntouched(chosen);
    });

    it("keeps an address an operator gave the Item", async () => {
      const fixture = await arrangeUncut();
      const chosen = ["https://assets.example/operator.webp"];
      fixture.recordItem(decideCatalogItem(fixture.item(), { type: "SetCatalogItemImageUrls", imageUrls: chosen }));
      await expect(fixture.apply("job_synthetic_corners")).resolves.toMatchObject({ status: "promoted" });
      expect(versions(fixture.item())).toEqual(["card-shape"]);
      expect(fixture.item().imageUrls).toEqual(chosen);
    });

    describe("refreshed by another candidate", () => {
      const games = ["Pokemon", "Lorcana", "Magic", "One Piece", "Yu-Gi-Oh!"] as const;

      /** The same card in a new candidate, whose provider now has another picture of it. */
      async function refreshed(game: (typeof games)[number], change: (item: CatalogItemState) => CatalogItemEvent[]) {
        const card = cards[game]();
        const { name, cardNumber } = card.observation.normalized as { name: string; cardNumber: string };
        const first = await arrangeUncut(card);
        first.recordItem(change(first.item()));
        const before = first.item();
        const fixture = await arrange([card], first.itemEvents(), undefined, {
          proposedCatalogItemFacts: { name, collectorNumber: cardNumber },
        });
        const scan = sharp({ create: { width: 63, height: 88, channels: 3, background: "#0044cc" } });
        const body = new Uint8Array(await scan.webp().toBuffer());
        fixture.fetcher.mockResolvedValue(new Response(body, { headers: { "content-type": "image/webp" } }));
        await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted", appliedMode: "refresh" });
        return { before, fixture };
      }

      it.each(games)("keeps the picture when an operator set or removed its address (%s)", async (game) => {
        for (const imageUrls of [["https://assets.example/operator.webp"], []]) {
          const { before, fixture } = await refreshed(game, (item) => [
            ...decideCatalogItem(item, {
              type: "SetCatalogItemImageUrls",
              imageUrls: ["https://assets.example/a.webp"],
            }),
            ...decideCatalogItem(item, { type: "SetCatalogItemImageUrls", imageUrls }),
          ]);
          expect(fixture.item().imageUrls).toEqual(imageUrls);
          expect(fixture.item().productAssetSets).toEqual(before.productAssetSets);
          expect(fixture.fetcher).not.toHaveBeenCalled();
        }
      });

      it.each(games)("takes the provider's new picture when the provider's is there (%s)", async (game) => {
        const { before, fixture } = await refreshed(game, () => []);
        const [picture] = fixture.item().productAssetSets;
        expect(picture!.sourceHash).not.toBe(before.productAssetSets[0]!.sourceHash);
        if (before.imageUrls.length > 0) expect(fixture.item().imageUrls).not.toEqual(before.imageUrls);
      });
    });

    it("does not change a sealed product's picture", async () => {
      const fixture = await arrangeUncut(member("scrydex", "one-piece-sealed-product"));
      await expectUntouched(fixture);
      expect(versions(fixture.item())).toEqual(["trim-alpha"]);
    });

    it.each([
      ["is missing", async () => null],
      ["is not the one it was made from", async () => ({ body: await sharp(onePixel).webp().toBuffer() })],
      ["cannot be read", () => Promise.reject(new Error("synthetic storage failure"))],
    ])("is kept and reported when its stored source %s", async (_case, stored) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fixture = await arrangeUncut();
      const before = fixture.itemEvents();
      fixture.getObject.mockImplementation(stored);
      await expect(fixture.apply("job_synthetic_corners")).resolves.toMatchObject({
        status: "skipped-not-eligible",
        diagnosticCode: "asset-processing-failed",
      });
      expect(fixture.itemEvents()).toEqual(before);
      expect(fixture.putObject).not.toHaveBeenCalled();
      expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        {
          operation: "catalog.promotion-picture.failed",
          catalogItemId: fixture.item().id,
          providerKey: "scryfall",
          errorName: "Error",
        },
      ]);
    });
  });

  // Items promoted before card backs were part of promotion hold a complete plan without one.
  // Such a plan does not record its Blueprint key either.
  async function arrangeAppliedWithoutCardBack(...members: ReturnType<typeof member>[]) {
    const fallback = vi.spyOn(promotionImageFallback, "promotionImageFallbackCommand").mockReturnValue(null);
    const fixture = await arrange(members);
    fixture.fetcher.mockRejectedValueOnce(new Error("synthetic transport failure"));
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    fallback.mockRestore();
    fixture.forgetPlannedBlueprintKey();
    expect(fixture.item()).toMatchObject({ imageFallback: null, productAssetSets: [] });
    return fixture;
  }

  it("sets an already-applied candidate's missing card back when its source has no picture", async () => {
    const fixture = await arrangeAppliedWithoutCardBack(member("scryfall", "magic-card-print", ""));
    const plan = fixture.plan();
    const before = fixture.itemEvents().length;

    const outcome = await fixture.apply("job_synthetic_card_back");
    expect(outcome).toMatchObject({ status: "promoted" });
    expect(outcome).not.toHaveProperty("diagnosticCode");
    expect(
      fixture
        .itemEvents()
        .slice(before)
        .map(({ type }) => type),
    ).toEqual(["catalog.catalog-item.image-fallback-set"]);
    expect(fixture.item().imageFallback).toMatchObject({ alt: "Magic: The Gathering card back", usage: "permanent" });
    expect(fixture.plan()).toEqual(plan);
    expect(fixture.putObject).not.toHaveBeenCalled();

    await expect(fixture.apply("job_synthetic_card_back_later")).resolves.toMatchObject({
      status: "skipped-not-eligible",
    });
    expect(fixture.itemEvents()).toHaveLength(before + 1);
  });

  it("sets a missing card back for a game whose pictures promotion does not backfill", async () => {
    const fixture = await arrangeAppliedWithoutCardBack(member("scrydex", "lorcana-card-print", ""));
    await expect(fixture.apply("job_synthetic_card_back")).resolves.toMatchObject({ status: "promoted" });
    expect(fixture.item().imageFallback).toMatchObject({ alt: "Disney Lorcana card back" });
  });

  it("fills a missing picture and card back together", async () => {
    const fixture = await arrangeAppliedWithoutCardBack(member("scryfall", "magic-card-print"));
    const before = fixture.itemEvents().length;
    await expect(fixture.apply("job_synthetic_both")).resolves.toMatchObject({ status: "promoted" });
    expect(
      fixture
        .itemEvents()
        .slice(before)
        .map(({ type }) => type),
    ).toEqual([
      "catalog.catalog-item.image-urls-set",
      "catalog.catalog-item.product-asset-sets-set",
      "catalog.catalog-item.image-fallback-set",
    ]);
  });

  it("sets the card back and reports the picture that still could not be downloaded", async () => {
    const fixture = await arrangeAppliedWithoutCardBack(member("scryfall", "magic-card-print"));
    fixture.fetcher.mockRejectedValueOnce(new Error("synthetic transport failure"));
    await expect(fixture.apply("job_synthetic_card_back")).resolves.toMatchObject({
      status: "promoted",
      diagnosticCode: "asset-processing-failed",
    });
    expect(fixture.item()).toMatchObject({ productAssetSets: [], imageFallback: { usage: "permanent" } });
  });

  it("does not restore a card back an operator cleared", async () => {
    const fixture = await arrange([member("scryfall", "magic-card-print", "")]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    fixture.recordItem(decideCatalogItem(fixture.item(), { type: "ClearCatalogItemImageFallback" }));
    const before = fixture.itemEvents().length;

    await expect(fixture.apply("job_synthetic_card_back")).resolves.toMatchObject({ status: "skipped-not-eligible" });
    expect(fixture.item().imageFallback).toBeNull();
    expect(fixture.itemEvents()).toHaveLength(before);
  });

  const holofoil = () =>
    member("tcgdex", "pokemon-card", "", { cardVariantKey: "holofoil", cardVariantLabel: "Standard Set Foil" });
  const variantValues = (item: CatalogItemState) =>
    item.fieldValues.filter(({ fieldId }) => String(fieldId) === "card-variant").map(({ value }) => value);

  it("records which printing a promoted Pokemon card is", async () => {
    const fixture = await arrange([holofoil()]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(variantValues(fixture.item())).toEqual(["Standard Set Foil"]);
  });

  it("leaves the card variant of other games alone", async () => {
    const fixture = await arrange([
      member("ygoprodeck", "yugioh-card-print", "", { cardVariantKey: "foil", cardVariantLabel: "Foil" }),
    ]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(variantValues(fixture.item())).toEqual([]);
  });

  const onePiecePrint = (cardVariantLabel?: string) =>
    member("scrydex", "one-piece-card-print", "", {
      cardType: "Character",
      cardVariantLabel: cardVariantLabel ?? null,
    });

  it("records which printing a promoted One Piece card is", async () => {
    const fixture = await arrange([onePiecePrint("Alternate Art")]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(variantValues(fixture.item())).toEqual(["Alternate Art"]);
  });

  it("names a One Piece card's printing once a later import states it", async () => {
    const unnamed = onePiecePrint();
    const fixture = await arrange([unnamed]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(variantValues(fixture.item())).toEqual([]);

    fixture.recordObservation({
      ...onePiecePrint("Nonfoil").observation,
      sourceRecordHash: `${unnamed.observation.sourceRecordHash}-2`,
    });
    const before = fixture.itemEvents().length;
    await expect(fixture.apply("job_synthetic_one_piece_printing")).resolves.toMatchObject({ status: "promoted" });
    expect(fixture.itemEvents().slice(before)).toEqual([
      expect.objectContaining({ data: { fieldId: "card-variant", value: "Nonfoil" } }),
    ]);
  });

  const magicPrint = (sourcePayload: JsonObject, normalized: JsonObject) => {
    const printed = member("scryfall", "magic-card-print", "", normalized);
    return { ...printed, observation: { ...printed.observation, sourcePayload } };
  };
  it.each([
    ["a nonfoil", { card: { finishes: ["nonfoil", "foil"] } }, "Nonfoil"],
    ["a foil", { card: { finishes: ["nonfoil", "foil"] }, finish: { key: "foil", variant: "Foil" } }, "Foil"],
    [
      "an etched foil",
      { card: { finishes: ["etched"] }, finish: { key: "etched", variant: "Etched Foil" } },
      "Etched Foil",
    ],
    ["a foil-only card recorded before finishes were split", { card: { finishes: ["foil"] } }, "Foil"],
    ["a card whose finishes are not listed", {}, "Nonfoil"],
  ])("records which finish a promoted Magic card is: %s", async (_case, sourcePayload, label) => {
    const fixture = await arrange([magicPrint(sourcePayload, { cardVariantLabel: "Standard" })]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(variantValues(fixture.item())).toEqual([label]);

    // A Magic candidate promoted before its finish was recorded gets it on the next pass.
    fixture.forgetCardVariant();
    await expect(fixture.apply("job_synthetic_magic_finish")).resolves.toMatchObject({ status: "promoted" });
    expect(variantValues(fixture.item())).toEqual([label]);
  });

  it("reads a Magic card's finish without loading the payloads of its other revisions", async () => {
    const large = { padding: "x".repeat(120_000), card: { finishes: ["nonfoil", "foil"] } };
    const foil = magicPrint({ ...large, finish: { key: "foil", variant: "Foil" } }, { cardVariantLabel: "Standard" });
    const revised = (sourceRecordHash: string) => ({
      ...foil.observation,
      sourcePayload: { ...large, finish: { key: "etched", variant: "Etched Foil" } },
      sourceRecordHash,
    });
    const fixture = await arrange([foil]);
    fixture.recordObservation(revised("synthetic-hash-2"));
    fixture.recordObservation(revised("synthetic-hash-3"));
    const streamId = sourceObservationStreamId(foil.observation.observationId);

    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(variantValues(fixture.item())).toEqual(["Foil"]);

    const reads = fixture.readStream.mock.calls.flatMap(([input], index) =>
      input.streamId === streamId ? [fixture.readStream.mock.settledResults[index]!.value as StoredEvent[]] : [],
    );
    const loadedVersions = new Set(
      reads.flat().flatMap(({ payload, streamVersion }) => ("encodedPayload" in payload ? [streamVersion] : [])),
    );
    const complete = reads[0]!;
    const headers = complete.filter(({ payload }) => "sourcePayloadChunkCount" in payload);
    expect(headers).toHaveLength(3);
    const approvedChunks = Array.from({ length: headers[1]!.streamVersion - 2 }, (_, index) => index + 2);
    expect(approvedChunks.length).toBeGreaterThan(1);
    const currentChunks = complete.slice(headers[2]!.streamVersion).map(({ streamVersion }) => streamVersion);
    expect([...loadedVersions].sort((a, b) => a - b)).toEqual([...approvedChunks, ...currentChunks]);
  });

  it("sets an already-applied Pokemon candidate's missing card variant once", async () => {
    const fixture = await arrange([holofoil()]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    fixture.forgetCardVariant();
    expect(variantValues(fixture.item())).toEqual([]);
    const plan = fixture.plan();
    const before = fixture.itemEvents().length;

    await expect(fixture.apply("job_synthetic_card_variant")).resolves.toMatchObject({ status: "promoted" });
    expect(fixture.itemEvents().slice(before)).toEqual([
      expect.objectContaining({
        type: "catalog.catalog-item.field-value-set",
        data: { fieldId: "card-variant", value: "Standard Set Foil" },
      }),
    ]);
    expect(fixture.plan()).toEqual(plan);

    await expect(fixture.apply("job_synthetic_card_variant_later")).resolves.toMatchObject({
      status: "skipped-not-eligible",
    });
    expect(fixture.itemEvents()).toHaveLength(before + 1);
  });

  describe("a Pokemon card whose finish TCGdex corrects after promotion", () => {
    const facts = { name: "Fury Sliver", rarity: "Rare" };
    const marks = { normal: true, holo: false, reverse: false };
    const card = (normalized: JsonObject = {}, revision = "1") => {
      const { observation, version } = member("tcgdex", "pokemon-card", "", {
        ...facts,
        cardVariantKey: "standard",
        cardVariantLabel: "Standard Set",
        cardVariantSourceKey: "normal",
        variants: marks,
        ...normalized,
      });
      return {
        version,
        observation: { ...observation, sourceRecordHash: `${observation.sourceRecordHash}-${revision}` },
      };
    };
    const foil = {
      cardVariantKey: "holofoil",
      cardVariantLabel: "Standard Set Foil",
      cardVariantSourceKey: "holo",
      variants: { ...marks, normal: false, holo: true },
    };
    const rarityOf = (item: CatalogItemState) =>
      item.fieldValues.find(({ fieldId }) => String(fieldId) === "rarity")?.value;
    async function arrangeApplied(overrides: Partial<CatalogMergeCandidateReviewSnapshot> = {}) {
      const fixture = await arrange([card()], null, undefined, { proposedCatalogItemFacts: facts, ...overrides });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(variantValues(fixture.item())).toEqual(["Standard Set"]);
      return fixture;
    }

    it("gets the printed finish and a corrected rarity on the same Item when it is promoted again, once", async () => {
      const fixture = await arrangeApplied();
      const plan = fixture.plan();
      const before = fixture.itemEvents().length;
      fixture.recordObservation(card({ ...foil, rarity: "Ultra Rare" }, "2").observation);

      await expect(fixture.apply("job_synthetic_finish")).resolves.toMatchObject({ status: "promoted" });
      expect(variantValues(fixture.item())).toEqual(["Standard Set Foil"]);
      expect(rarityOf(fixture.item())).toBe("Ultra Rare");
      expect(fixture.itemEvents()).toHaveLength(before + 2);
      expect(fixture.plan()).toEqual(plan);

      await expect(fixture.apply("job_synthetic_finish_again")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.itemEvents()).toHaveLength(before + 2);
    });

    describe("and that had no rarity when it was approved", () => {
      const japanese = (normalized: JsonObject, revision: string) => {
        const { observation, version } = card({ languageCode: "ja", expansionId: "SV7", ...normalized }, revision);
        return { version, observation: { ...observation, externalKey: "SV7-094", languageCode: "ja" } };
      };
      const rated = { ...foil, rarity: "ACE SPEC Rare" };
      async function arrangeUnrated() {
        const fixture = await arrange([japanese({ rarity: null }, "1")], null, undefined, {
          identity: { ...reviewSnapshot().identity, languageCode: "ja" },
          proposedCatalogItemFacts: { name: "Fury Sliver" },
        });
        await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
        expect(rarityOf(fixture.item())).toBeUndefined();
        return fixture;
      }

      it("gets both from one import, and nothing the second time", async () => {
        const fixture = await arrangeUnrated();
        fixture.recordObservation(japanese(rated, "2").observation);
        await expect(fixture.apply("job_synthetic_rated")).resolves.toMatchObject({ status: "promoted" });
        expect(variantValues(fixture.item())).toEqual(["Standard Set Foil"]);
        expect(rarityOf(fixture.item())).toBe("ACE SPEC Rare");
        const before = fixture.itemEvents().length;
        await expect(fixture.apply("job_synthetic_rated_again")).resolves.toMatchObject({
          status: "skipped-not-eligible",
        });
        expect(fixture.itemEvents()).toHaveLength(before);
      });

      it("gets the rarity when an earlier promotion already corrected the finish", async () => {
        const fixture = await arrangeUnrated();
        fixture.recordObservation(japanese({ ...foil, rarity: null }, "2").observation);
        await expect(fixture.apply("job_synthetic_foil")).resolves.toMatchObject({ status: "promoted" });
        expect(rarityOf(fixture.item())).toBeUndefined();
        fixture.recordObservation(japanese(rated, "3").observation);
        await expect(fixture.apply("job_synthetic_rated")).resolves.toMatchObject({ status: "promoted" });
        expect(rarityOf(fixture.item())).toBe("ACE SPEC Rare");
      });
    });

    it("gets a corrected name together with its printed finish", async () => {
      const fixture = await arrangeApplied();
      fixture.recordObservation(card({ ...foil, name: "Fury Sliver LV.X" }, "2").observation);
      await expect(fixture.apply("job_synthetic_both")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().title).toEqual({ defaultLocale: "en", values: { en: "Fury Sliver LV.X" } });
      expect(variantValues(fixture.item())).toEqual(["Standard Set Foil"]);
    });

    it("goes back to the approved finish when the provider corrects it again, and out once more", async () => {
      const fixture = await arrangeApplied();
      const stated = [
        [foil, "Standard Set Foil"],
        [{}, "Standard Set"],
        [foil, "Standard Set Foil"],
      ] as const;
      for (const [index, [normalized, label]] of stated.entries()) {
        fixture.recordObservation(card(normalized, `${index + 2}`).observation);
        await expect(fixture.apply(`job_synthetic_turn_${index}`)).resolves.toMatchObject({ status: "promoted" });
        expect(variantValues(fixture.item())).toEqual([label]);
        await expect(fixture.apply(`job_synthetic_turn_${index}_again`)).resolves.toMatchObject({
          status: "skipped-not-eligible",
        });
      }
    });

    it("keeps a finish an operator set after a correction", async () => {
      const fixture = await arrangeApplied();
      fixture.recordObservation(card(foil, "2").observation);
      await expect(fixture.apply("job_synthetic_finish")).resolves.toMatchObject({ status: "promoted" });
      fixture.recordItem(
        decideCatalogItem(fixture.item(), {
          type: "SetCatalogItemFieldValue",
          fieldId: "card-variant" as FieldId,
          value: "Cosmos Foil",
        }),
      );
      fixture.recordObservation(card({}, "3").observation);
      await expect(fixture.apply("job_synthetic_back")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(variantValues(fixture.item())).toEqual(["Cosmos Foil"]);
    });

    it("gives up the marketplace products of the finish it had, and links none itself", async () => {
      const product = (externalKey: string) => ({ providerKey: "tcgplayer", externalKey });
      const products = (...keys: string[]) => ({ externalCatalogItemReferences: keys.map(product) });
      const standard = card(products("product:1", "product:9"));
      const fixture = await arrange([standard], null, undefined, {
        proposedCatalogItemFacts: facts,
        proposedExternalCatalogItemReferences: [product("product:1"), product("product:9")] as never,
      });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      const linked = () =>
        fixture
          .item()
          .externalCatalogItemReferences.map(({ externalKey }) => externalKey)
          .sort();
      expect(linked()).toEqual(["product:1", "product:9"]);

      fixture.recordObservation(card({ ...foil, ...products("product:2", "product:9") }, "2").observation);
      await expect(fixture.apply("job_synthetic_foil")).resolves.toMatchObject({ status: "promoted" });
      expect(linked()).toEqual(["product:9"]);

      // The next import links the product of the finish the Item has now.
      fixture.recordItem(
        decideCatalogItem(fixture.item(), { type: "LinkExternalCatalogItemReference", ...product("product:2") }),
      );
      fixture.recordObservation(card(products("product:1", "product:9"), "3").observation);
      await expect(fixture.apply("job_synthetic_standard")).resolves.toMatchObject({ status: "promoted" });
      expect(variantValues(fixture.item())).toEqual(["Standard Set"]);
      expect(linked()).toEqual(["product:9"]);
    });

    it("takes a better name for the finish it has, once, and keeps its products", async () => {
      const product = (externalKey: string) => ({ providerKey: "tcgplayer", externalKey });
      const products = (...keys: string[]) => ({ externalCatalogItemReferences: keys.map(product) });
      const fixture = await arrange([card(products("product:1", "product:9"))], null, undefined, {
        proposedCatalogItemFacts: facts,
        proposedExternalCatalogItemReferences: [product("product:1"), product("product:9")] as never,
      });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      const renamed = { cardVariantLabel: "Special Print - Cosmos Foil", ...products("product:1") };
      // Another finish in between that nobody promoted does not take them away either.
      fixture.recordObservation(card({ ...foil, ...products("product:2", "product:9") }, "between").observation);
      fixture.recordItem(
        decideCatalogItem(fixture.item(), { type: "LinkExternalCatalogItemReference", ...product("product:2") }),
      );
      fixture.recordObservation(card(renamed, "2").observation);
      await expect(fixture.apply("job_synthetic_name")).resolves.toMatchObject({ status: "promoted" });
      expect(variantValues(fixture.item())).toEqual(["Special Print - Cosmos Foil"]);
      // Nor the one that someone linked by hand, nor the one its record no longer names.
      const linked = fixture.item().externalCatalogItemReferences.map(({ externalKey }) => externalKey);
      expect(linked.sort()).toEqual(["product:1", "product:2", "product:9"]);

      const before = fixture.itemEvents().length;
      await expect(fixture.apply("job_synthetic_name_again")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.itemEvents()).toHaveLength(before);
    });

    it("takes another name for its finish only when its records agree on it", async () => {
      const first = card();
      const second = (normalized: JsonObject, revision: string) => {
        const { observation } = card(normalized, revision);
        return { ...first, observation: { ...observation, observationId: "obs_second", externalKey: "second" } };
      };
      const fixture = await arrange([first, second({}, "1")], null, undefined, { proposedCatalogItemFacts: facts });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      const renamed = { cardVariantLabel: "Special Print - Cosmos Foil" };
      fixture.recordObservation(card(renamed, "2").observation);
      await expect(fixture.apply("job_synthetic_one")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(variantValues(fixture.item())).toEqual(["Standard Set"]);
      fixture.recordObservation(second(renamed, "2").observation);
      await expect(fixture.apply("job_synthetic_both")).resolves.toMatchObject({ status: "promoted" });
      expect(variantValues(fixture.item())).toEqual(["Special Print - Cosmos Foil"]);
    });

    it("keeps an operator's name for the finish when the provider's changes", async () => {
      const fixture = await arrangeApplied();
      fixture.recordItem(
        decideCatalogItem(fixture.item(), {
          type: "SetCatalogItemFieldValue",
          fieldId: "card-variant" as FieldId,
          value: "My Own Foil",
        }),
      );
      fixture.recordObservation(card({ cardVariantLabel: "Special Print - Cosmos Foil" }, "2").observation);
      await expect(fixture.apply("job_synthetic_name")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(variantValues(fixture.item())).toEqual(["My Own Foil"]);
    });

    it("takes a corrected rarity when its finish stays", async () => {
      const fixture = await arrangeApplied();
      fixture.recordObservation(card({ rarity: "Uncommon" }, "2").observation);
      await expect(fixture.apply("job_synthetic_facts")).resolves.toMatchObject({ status: "promoted" });
      expect(rarityOf(fixture.item())).toBe("Uncommon");
      expect(variantValues(fixture.item())).toEqual(["Standard Set"]);
    });

    it.each([
      [
        "nobody knows the new finish",
        {
          cardVariantKey: "unknown-finish",
          cardVariantLabel: "Unclassified Variant - Unknown Finish",
          cardVariantSourceKey: "unknownFinish",
          variants: { ...marks, normal: false, unknownFinish: true },
        },
      ],
      ["the card is still printed in the approved one", { ...foil, variants: { ...marks, holo: true } }],
      ["the record is now another card's", { ...foil, mergeIdentity: { collectorNumber: "999" } }],
    ] as [string, JsonObject][])("keeps its finish while %s", async (_case, normalized) => {
      const fixture = await arrangeApplied();
      const { observation } = card(normalized, "2");
      fixture.recordObservation({
        ...observation,
        normalized: {
          ...observation.normalized,
          mergeIdentity: {
            ...card().observation.normalized.mergeIdentity,
            ...(normalized.mergeIdentity as JsonObject),
          },
        },
      } as CatalogProviderSourceObservationInput);
      await expect(fixture.apply("job_synthetic_finish")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(variantValues(fixture.item())).toEqual(["Standard Set"]);
    });

    it("still takes a corrected rarity when nobody knows the finish any more", async () => {
      const fixture = await arrangeApplied();
      const unknown = {
        cardVariantKey: "unknown-finish",
        cardVariantLabel: "Unclassified Variant - Unknown Finish",
        cardVariantSourceKey: "unknownFinish",
        variants: { ...marks, normal: false, unknownFinish: true },
      };
      fixture.recordObservation(card({ ...unknown, rarity: "Ultra Rare" }, "2").observation);
      await expect(fixture.apply("job_synthetic_rarity")).resolves.toMatchObject({ status: "promoted" });
      expect(rarityOf(fixture.item())).toBe("Ultra Rare");
      expect(variantValues(fixture.item())).toEqual(["Standard Set"]);
    });

    it("keeps its finish when another candidate already holds the new one", async () => {
      const fixture = await arrangeApplied();
      fixture.recordOtherCandidate(
        catalogMergeCandidateIdForFingerprint(
          catalogMergeCandidateFingerprint({ ...reviewSnapshot().identity, variantKey: "holofoil" }, null),
        ),
      );
      fixture.recordObservation(card(foil, "2").observation);
      await expect(fixture.apply("job_synthetic_finish")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(variantValues(fixture.item())).toEqual(["Standard Set"]);
    });

    it("keeps a finish an operator set", async () => {
      const fixture = await arrangeApplied();
      fixture.recordItem(
        decideCatalogItem(fixture.item(), {
          type: "SetCatalogItemFieldValue",
          fieldId: "card-variant" as FieldId,
          value: "Cosmos Foil",
        }),
      );
      fixture.recordObservation(card(foil, "2").observation);
      await expect(fixture.apply("job_synthetic_finish")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(variantValues(fixture.item())).toEqual(["Cosmos Foil"]);
    });
  });

  describe("a Japanese art rare TCGdex gives no rarity for", () => {
    const gothorita = {
      category: "Pokemon",
      illustrator: "SIE NANAHARA",
      hp: 90,
      retreat: 1,
      attacks: [
        { cost: ["Colorless"], damage: 20 },
        { cost: ["Psychic", "Colorless"], damage: 40 },
      ],
    };
    const japanese = (rarity: string | null = null) => {
      const card = member("tcgdex", "pokemon-card", "", { languageCode: "ja", expansionId: "SV2P", rarity });
      return { ...card, observation: { ...card.observation, externalKey: "SV2P-078", languageCode: "ja" } };
    };
    const english = {
      ...gothorita,
      observationId: "obs_english_gothorita",
      externalKey: "sv02-213",
      sourceRecordHash: "sha256:english",
      cardId: "sv02-213",
      setId: "sv02",
      localId: "213",
      officialCount: 193,
      totalCount: 1,
      rarity: "Illustration rare",
    };
    const stored: { own: JsonObject; english: JsonObject[] } = {
      own: {
        ...gothorita,
        cardId: "SV2P-078",
        setId: "SV2P",
        localId: "078",
        officialCount: 71,
        totalCount: 99,
        rarity: null,
      },
      english: [],
    };
    const promoted = (
      prints: { own: JsonObject; english: JsonObject[] },
      overrides: Partial<CatalogMergeCandidateReviewSnapshot> = {},
      card = japanese(),
    ) =>
      arrange(
        [card],
        null,
        undefined,
        { identity: { ...reviewSnapshot().identity, languageCode: "ja" }, ...overrides },
        prints,
      );
    type Fixture = Awaited<ReturnType<typeof promoted>>;
    const rarity = (fixture: Fixture) =>
      fixture.item().fieldValues.find(({ fieldId }) => String(fieldId) === "rarity")?.value;
    const restated = (value: string | null, hash: string) => ({
      ...japanese(value).observation,
      sourceRecordHash: hash,
    });
    const filled = expect.objectContaining({
      type: "catalog.catalog-item.field-value-set",
      data: { fieldId: "rarity", value: "Illustration rare" },
      metadata: {
        correctedByCandidateId: "cand_synthetic_picture",
        rarityFromEnglishObservationId: "obs_english_gothorita",
        rarityFromEnglishExternalKey: "sv02-213",
        rarityFromEnglishRecordHash: "sha256:english",
      },
    });

    it("takes the rarity of the English print and names it", async () => {
      const fixture = await promoted({ ...stored, english: [english] });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.itemEvents().at(-1)).toEqual(filled);
      const before = fixture.itemEvents().length;

      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      await expect(fixture.apply("job_synthetic_again")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.itemEvents()).toHaveLength(before);
    });

    it("fills an existing draft once the English set is stored", async () => {
      const prints = { ...stored, english: [] as JsonObject[] };
      const fixture = await promoted(prints);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(rarity(fixture)).toBeUndefined();
      await expect(fixture.apply("job_synthetic_early")).resolves.toMatchObject({ status: "skipped-not-eligible" });

      prints.english.push(english);
      const before = fixture.itemEvents().length;
      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.itemEvents().slice(before)).toEqual([filled]);
    });

    it("finishes the fill when the same unit runs again after it stopped", async () => {
      const prints = { ...stored, english: [] as JsonObject[] };
      const fixture = await promoted(prints);
      await fixture.apply();
      prints.english.push(english);
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(rarity(fixture)).toBe("Illustration rare");
    });

    it("keeps the draft without a rarity when English prints disagree", async () => {
      const other = { ...english, cardId: "sv02-250", externalKey: "sv02-250", localId: "250", rarity: "Ultra Rare" };
      const fixture = await promoted({ ...stored, english: [english, other] });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(rarity(fixture)).toBeUndefined();
      expect(fixture.item().status).toBe("draft");
    });

    it("prefers the card's own rarity, also when TCGdex adds or corrects it later", async () => {
      const fixture = await promoted({ ...stored, english: [english] });
      await fixture.apply();
      for (const own of ["Special illustration rare", "Hyper rare"]) {
        fixture.recordObservation(restated(own, `sha256:${own}`));
        const before = fixture.itemEvents().length;
        await expect(fixture.apply(`job_${own}`)).resolves.toMatchObject({ status: "promoted" });
        expect(fixture.itemEvents().slice(before)).toEqual([
          expect.objectContaining({
            data: { fieldId: "rarity", value: own },
            metadata: { correctedByCandidateId: "cand_synthetic_picture" },
          }),
        ]);
      }
      // TCGdex drops it again: the English print does not replace what the card itself said.
      fixture.recordObservation(restated(null, "sha256:withdrawn"));
      await expect(fixture.apply("job_withdrawn")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(rarity(fixture)).toBe("Hyper rare");
    });

    it.each([
      ["set", { type: "SetCatalogItemFieldValue", fieldId: "rarity" as FieldId, value: "Character Rare" }],
      ["cleared", { type: "ClearCatalogItemFieldValue", fieldId: "rarity" as FieldId, requiredFieldIds: [] }],
    ] as const)("leaves a rarity an operator %s", async (_case, command) => {
      const prints = { ...stored, english: [english] };
      const fixture = await promoted(prints);
      await fixture.apply();
      fixture.recordItem(decideCatalogItem(fixture.item(), command));
      prints.english = [{ ...english, rarity: "Ultra Rare" }];
      const before = fixture.itemEvents().length;
      await expect(fixture.apply("job_synthetic_operator")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.itemEvents()).toHaveLength(before);
    });

    it("leaves a rarity a reviewer decided on", async () => {
      const fixture = await promoted(
        { ...stored, english: [english] },
        {
          fieldProvenance: [
            {
              fieldPath: "catalogItem.rarity",
              value: null,
              observationId: japanese().observation.observationId,
              providerKey: "tcgdex",
              sourceProfileKey: japanese().observation.sourceProfileKey,
              sourceProfileVersion: japanese().observation.sourceProfileVersion,
              confidence: "manual",
              evidence: {},
            },
          ],
        },
      );
      await fixture.apply();
      expect(rarity(fixture)).toBeUndefined();
    });
  });

  const lorcanaPrint = (cardVariantLabel?: string) =>
    member("lorcanajson", "lorcana-card-print", "", {
      cardType: "Hero",
      cardVariantKey: null,
      cardVariantLabel: cardVariantLabel ?? null,
    });

  it("records which finish a promoted Lorcana card is beside its card type", async () => {
    const fixture = await arrange([lorcanaPrint("Foil")]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(variantValues(fixture.item())).toEqual(["Foil"]);
    expect(fixture.item().fieldValues.filter(({ value }) => value === "Foil")).toHaveLength(1);
  });

  it("names a Lorcana card's finish once a later import states it", async () => {
    const unnamed = lorcanaPrint();
    const fixture = await arrange([unnamed]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(variantValues(fixture.item())).toEqual([]);
    const plan = fixture.plan();
    await expect(fixture.apply("job_synthetic_lorcana_unnamed")).resolves.toMatchObject({
      status: "skipped-not-eligible",
    });

    fixture.recordObservation({
      ...lorcanaPrint("Nonfoil").observation,
      sourceRecordHash: `${unnamed.observation.sourceRecordHash}-2`,
    });
    const before = fixture.itemEvents().length;
    await expect(fixture.apply("job_synthetic_lorcana_finish")).resolves.toMatchObject({ status: "promoted" });
    expect(fixture.itemEvents().slice(before)).toEqual([
      expect.objectContaining({ data: { fieldId: "card-variant", value: "Nonfoil" } }),
    ]);
    expect(fixture.plan()).toEqual(plan);
  });

  it("does not name a Lorcana card after a record that is now another finish", async () => {
    const unnamed = lorcanaPrint();
    const fixture = await arrange([unnamed]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    const { observation } = lorcanaPrint("Foil");
    fixture.recordObservation({
      ...observation,
      sourceRecordHash: `${unnamed.observation.sourceRecordHash}-2`,
      normalized: { ...observation.normalized, cardVariantKey: "foil" },
    } as CatalogProviderSourceObservationInput);
    await expect(fixture.apply("job_synthetic_lorcana_other")).resolves.toMatchObject({
      status: "skipped-not-eligible",
    });
    expect(variantValues(fixture.item())).toEqual([]);
  });

  it("does not restore a card variant an operator cleared", async () => {
    const fixture = await arrange([holofoil()]);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    fixture.forgetCardVariant();
    await expect(fixture.apply("job_synthetic_card_variant")).resolves.toMatchObject({ status: "promoted" });
    fixture.recordItem(
      decideCatalogItem(fixture.item(), {
        type: "ClearCatalogItemFieldValue",
        fieldId: "card-variant" as FieldId,
        requiredFieldIds: [],
      }),
    );
    const before = fixture.itemEvents().length;

    await expect(fixture.apply("job_synthetic_card_variant_later")).resolves.toMatchObject({
      status: "skipped-not-eligible",
    });
    expect(fixture.itemEvents()).toHaveLength(before);
  });

  it("skips an applied Lorcana candidate with no Item picture without reading its member", async () => {
    const lorcana = lorcanaPrint("Nonfoil");
    const fixture = await arrange([lorcana]);
    vi.mocked(referenceHierarchy.resolvePromotionReferenceHierarchy).mockResolvedValue(scopeSet);
    vi.mocked(referenceHierarchy.resolvePromotionReferenceHierarchyReadOnly).mockResolvedValue(scopeSet);
    await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
    expect(fixture.item().productAssetSets).toEqual([]);
    fixture.readStream.mockClear();

    await expect(fixture.apply("job_synthetic_lorcana_reapply")).resolves.toMatchObject({
      status: "skipped-not-eligible",
    });
    expect(fixture.readStream).not.toHaveBeenCalledWith(
      expect.objectContaining({ streamId: sourceObservationStreamId(lorcana.observation.observationId) }),
    );
  });

  describe("facts a provider corrects after promotion", () => {
    const swamp = (providerKey = "scryfall") =>
      member(providerKey, "magic-card-print", "", { name: "Fury Sliver", rarity: "common" });
    const reviewed = { proposedCatalogItemFacts: { name: "Fury Sliver", rarity: "common" } };
    const restated = ({ observation }: ReturnType<typeof member>, rarity: string, revision = "2") =>
      ({
        ...observation,
        sourceRecordHash: `${observation.sourceRecordHash}-${revision}`,
        normalized: { ...observation.normalized, rarity },
      }) as CatalogProviderSourceObservationInput;
    const rarityOf = (item: CatalogItemState) =>
      item.fieldValues.find(({ fieldId }) => String(fieldId) === "rarity")?.value;
    const setRarity = (item: CatalogItemState, value: string) =>
      decideCatalogItem(item, { type: "SetCatalogItemFieldValue", fieldId: "rarity" as FieldId, value });

    async function arrangeApplied(
      members: readonly ReturnType<typeof member>[],
      overrides: Partial<CatalogMergeCandidateReviewSnapshot> = {},
    ) {
      const fixture = await arrange(members, null, undefined, { ...reviewed, ...overrides });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(rarityOf(fixture.item())).toBe("common");
      return fixture;
    }

    it("carries each correction to the applied Item once and keeps its approval and plan", async () => {
      const card = swamp();
      const fixture = await arrangeApplied([card]);
      const plan = fixture.plan();
      const before = fixture.itemEvents().length;
      fixture.recordObservation(restated(card, "land"));

      await expect(fixture.apply("job_synthetic_correction")).resolves.toMatchObject({
        status: "promoted",
        planFingerprint: plan.planFingerprint,
      });
      expect(fixture.itemEvents().slice(before)).toEqual([
        {
          type: "catalog.catalog-item.field-value-set",
          data: { fieldId: "rarity", value: "land" },
          metadata: { correctedByCandidateId: "cand_synthetic_picture" },
        },
      ]);
      expect(fixture.plan()).toEqual(plan);

      await expect(fixture.apply("job_synthetic_correction_again")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.itemEvents()).toHaveLength(before + 1);

      fixture.recordObservation(restated(card, "special", "3"));
      await expect(fixture.apply("job_synthetic_second_correction")).resolves.toMatchObject({ status: "promoted" });
      expect(rarityOf(fixture.item())).toBe("special");
      expect(fixture.itemEvents()).toHaveLength(before + 2);
    });

    it.each(["before", "after"])("keeps an operator's own value set %s the first correction", async (when) => {
      const card = swamp();
      const fixture = await arrangeApplied([card]);
      if (when === "after") {
        fixture.recordObservation(restated(card, "land"));
        await expect(fixture.apply("job_synthetic_correction")).resolves.toMatchObject({ status: "promoted" });
      }
      fixture.recordItem(setRarity(fixture.item(), "token"));
      const before = fixture.itemEvents().length;
      fixture.recordObservation(restated(card, "special", "3"));

      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(rarityOf(fixture.item())).toBe("token");
      expect(fixture.itemEvents()).toHaveLength(before);
    });

    it("does not restore a value an operator cleared", async () => {
      const card = swamp();
      const fixture = await arrangeApplied([card]);
      fixture.recordItem(
        decideCatalogItem(fixture.item(), {
          type: "ClearCatalogItemFieldValue",
          fieldId: "rarity" as FieldId,
          requiredFieldIds: [],
        }),
      );
      fixture.recordObservation(restated(card, "land"));

      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(rarityOf(fixture.item())).toBeUndefined();
    });

    it("keeps a value the reviewer chose", async () => {
      const card = swamp();
      const fixture = await arrangeApplied([card], {
        fieldProvenance: [
          {
            fieldPath: "catalogItem.rarity",
            value: "common",
            observationId: card.observation.observationId,
            providerKey: "scryfall",
            sourceProfileKey: card.observation.sourceProfileKey,
            sourceProfileVersion: card.observation.sourceProfileVersion,
            confidence: "manual",
            evidence: {},
          },
        ],
      });
      fixture.recordObservation(restated(card, "land"));

      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(rarityOf(fixture.item())).toBe("common");
    });

    it("takes nothing from a record its provider has since given to another product", async () => {
      const card = swamp();
      const fixture = await arrangeApplied([card]);
      const renumbered = restated(card, "land");
      fixture.recordObservation({
        ...renumbered,
        normalized: {
          ...renumbered.normalized,
          cardNumber: "999",
          mergeIdentity: { ...renumbered.normalized.mergeIdentity, collectorNumber: "999" },
        },
      } as CatalogProviderSourceObservationInput);

      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(rarityOf(fixture.item())).toBe("common");
    });

    it("waits until every provider that authors the Item states the same correction", async () => {
      const [first, second] = [swamp(), swamp("scrydex")];
      const fixture = await arrangeApplied([first, second]);
      fixture.recordObservation(restated(first, "land"));
      await expect(fixture.apply("job_synthetic_partial")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(rarityOf(fixture.item())).toBe("common");

      fixture.recordObservation(restated(second, "land"));
      await expect(fixture.apply("job_synthetic_agreed")).resolves.toMatchObject({ status: "promoted" });
      expect(rarityOf(fixture.item())).toBe("land");
    });
  });

  describe("a name nobody can read", () => {
    const printedName = "|DEACc.";
    const localized = (en: string) => ({ defaultLocale: "en" as const, values: { en } });
    const named = (name: string, card: JsonObject, revision: string) => {
      const base = member("scryfall", "magic-card-print", "", { name, rarity: "common" });
      const observation = {
        ...base.observation,
        sourceRecordHash: `${base.observation.sourceRecordHash}-${revision}`,
        sourcePayload: { card },
      } as CatalogProviderSourceObservationInput;
      return { ...base, observation };
    };
    const corrected = (rarity = "common") => {
      const { observation } = named("Fury Sliver", { unreadable_printed_name: printedName }, "2");
      return { ...observation, normalized: { ...observation.normalized, rarity } } as typeof observation;
    };

    async function arrangeNamed(
      overrides: Partial<CatalogMergeCandidateReviewSnapshot> = {},
      templates?: SyntheticDisplayIdentityFixture["templates"],
    ) {
      const card = named(printedName, { printed_name: printedName }, "1");
      const fixture = await arrange([card], null, templates, {
        proposedCatalogItemFacts: { name: printedName, rarity: "common" },
        ...overrides,
      });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().title).toEqual(localized(printedName));
      return { card, fixture };
    }

    it("is replaced on a draft together with the other facts its provider corrected", async () => {
      const { fixture } = await arrangeNamed();
      fixture.recordObservation(corrected("land"));

      await expect(fixture.apply("job_synthetic_correction")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item()).toMatchObject({ status: "draft", title: localized("Fury Sliver") });
      expect(fixture.item().fieldValues.map(({ value }) => value)).toEqual(
        expect.arrayContaining([localized("Fury Sliver"), "land"]),
      );
    });

    it("stays when the provider only spells the card differently now", async () => {
      const { fixture } = await arrangeNamed();
      fixture.recordObservation(named("Fury Sliver", {}, "2").observation);

      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.item().title).toEqual(localized(printedName));
    });

    it("stays when the reviewer chose it", async () => {
      const { observation } = named(printedName, {}, "1");
      const { fixture } = await arrangeNamed({
        fieldProvenance: [
          {
            fieldPath: "catalogItem.name",
            value: printedName,
            observationId: observation.observationId,
            providerKey: "scryfall",
            sourceProfileKey: observation.sourceProfileKey,
            sourceProfileVersion: observation.sourceProfileVersion,
            confidence: "manual",
            evidence: {},
          },
        ],
      });
      fixture.recordObservation(corrected());

      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.item().title).toEqual(localized(printedName));
    });

    it("stays while an Item shown by a template has no complete title, and its other corrections still apply", async () => {
      const templates: SyntheticDisplayTemplate[] = [syntheticResolvedDisplayTemplate];
      const { fixture } = await arrangeNamed({}, templates);
      fixture.recordItem(
        decideCatalogItem(fixture.item(), {
          type: "RecordCatalogItemDisplayIdentity",
          catalogItemId: fixture.item().id!,
          title: `${printedName} 1`,
          displayIdentityHash: "synthetic",
          resolverVersion: 3,
          resolvedAt: at,
        }),
      );
      templates.length = 0;
      fixture.recordObservation(corrected("land"));

      await expect(fixture.apply("job_synthetic_later")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().title).toEqual(localized(printedName));
      expect(fixture.item().fieldValues.map(({ value }) => value)).toEqual(
        expect.arrayContaining([localized(printedName), "land"]),
      );
    });
  });

  describe("a Pokemon card whose name TCGdex corrects after promotion", () => {
    const localized = (en: string) => ({ defaultLocale: "en" as const, values: { en } });
    const card = (name: string, revision = "1") => {
      const base = member("tcgdex", "pokemon-card", "", {
        name,
        rarity: "Rare Holo LV.X",
        cardVariantKey: "holofoil",
        cardVariantLabel: "Standard Set Foil",
        cardVariantSourceKey: "holo",
        variants: { holo: true },
      });
      return {
        ...base,
        observation: { ...base.observation, sourceRecordHash: `${base.observation.sourceRecordHash}-${revision}` },
      };
    };
    const nameOf = (item: CatalogItemState) =>
      item.fieldValues.find(({ value }) => JSON.stringify(value).includes("Empoleon"))?.value;
    async function arrangeNamed(overrides: Partial<CatalogMergeCandidateReviewSnapshot> = {}) {
      const fixture = await arrange([card("Empoleon")], null, undefined, {
        proposedCatalogItemFacts: { name: "Empoleon", rarity: "Rare Holo LV.X" },
        ...overrides,
      });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().title).toEqual(localized("Empoleon"));
      return fixture;
    }

    it("gets the corrected name as its title, its card name and the words it is shown by, once", async () => {
      const fixture = await arrangeNamed();
      const plan = fixture.plan();
      const before = fixture.itemEvents().length;
      fixture.recordObservation(card("Empoleon LV.X", "2").observation);

      await expect(fixture.apply("job_synthetic_name")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().title).toEqual(localized("Empoleon LV.X"));
      expect(nameOf(fixture.item())).toEqual(localized("Empoleon LV.X"));
      const written = fixture.itemEvents().slice(before);
      expect(written.map(({ type }) => type)).toEqual(
        ["metadata-revised", "field-value-set", "display-identity-resolved"].map(
          (name) => `catalog.catalog-item.${name}`,
        ),
      );
      expect(written.at(-1)!.data).toMatchObject({ title: "Empoleon LV.X" });
      expect(fixture.plan()).toEqual(plan);

      await expect(fixture.apply("job_synthetic_name_again")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(fixture.itemEvents()).toHaveLength(before + 3);

      fixture.recordObservation(card("Empoleon LV. X", "3").observation);
      await expect(fixture.apply("job_synthetic_second_name")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().title).toEqual(localized("Empoleon LV. X"));

      // The provider goes back to the approved name.
      fixture.recordObservation(card("Empoleon", "4").observation);
      await expect(fixture.apply("job_synthetic_first_name")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().title).toEqual(localized("Empoleon"));
      expect(nameOf(fixture.item())).toEqual(localized("Empoleon"));
      await expect(fixture.apply("job_synthetic_first_name_again")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
    });

    it("gets it from an import of the unchanged TCGdex record, once the correction is released", async () => {
      const source = {
        id: "dp1-120",
        localId: "120",
        name: "Empoleon",
        category: "Pokemon",
        rarity: "Rare Holo LV.X",
        set: { id: "dp1", name: "Diamond & Pearl" },
        variants: { holo: true },
      };
      const imported = async () => {
        const { fetchTcgdexSetObservationPayloads } = await import("../providers/tcgdex-client");
        const [payload] = await fetchTcgdexSetObservationPayloads({
          profile: tcgdexPokemonTcgProviderProfile,
          languageCode: "en",
          setId: "dp1",
          fetch: async (url) =>
            Response.json(String(url).includes("/cards/") ? source : { ...source.set, cards: [source] }),
        });
        return requireCatalogProviderSourceObservation({
          contract: requireCatalogProviderSourceObservationMappingContract("tcgdex"),
          payload: payload!.payload,
          observedAt: payload!.observedAt,
        });
      };
      vi.resetModules();
      vi.doMock("../providers/tcgdex/card-corrections", async (original) => ({
        ...(await original<Record<string, unknown>>()),
        correctTcgdexCard: (uncorrected: unknown) => uncorrected,
      }));
      const before = await imported();
      vi.doUnmock("../providers/tcgdex/card-corrections");
      vi.resetModules();
      const after = await imported();
      expect(after.sourcePayload).toEqual(before.sourcePayload);

      const recorded = (observation: typeof before) => {
        const base = card(String(observation.normalized.name));
        return {
          ...base,
          observation: { ...base.observation, sourceRecordHash: observation.sourceRecordHash },
        };
      };
      const fixture = await arrange([recorded(before)], null, undefined, {
        proposedCatalogItemFacts: { name: "Empoleon", rarity: "Rare Holo LV.X" },
      });
      await expect(fixture.apply()).resolves.toMatchObject({ status: "promoted" });
      fixture.recordObservation(recorded(after).observation);
      await expect(fixture.apply("job_synthetic_release")).resolves.toMatchObject({ status: "promoted" });
      expect(fixture.item().title).toEqual(localized("Empoleon LV.X"));
    });

    it.each(["title", "card name"])("keeps a %s an operator set", async (edited) => {
      const fixture = await arrangeNamed();
      const own = localized("Empoleon Level X");
      const { fieldId } = fixture.item().fieldValues.find(({ value }) => JSON.stringify(value).includes("Empoleon"))!;
      fixture.recordItem(
        decideCatalogItem(
          fixture.item(),
          edited === "title"
            ? { type: "ReviseCatalogItemMetadata", title: own }
            : { type: "SetCatalogItemFieldValue", fieldId, value: own },
        ),
      );
      const before = fixture.item();
      fixture.recordObservation(card("Empoleon LV.X", "2").observation);
      await expect(fixture.apply("job_synthetic_name")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.item()).toEqual(before);
    });

    it.each(["title", "card name"])("keeps a %s an operator set after a correction", async (edited) => {
      const fixture = await arrangeNamed();
      fixture.recordObservation(card("Empoleon LV.X", "2").observation);
      await expect(fixture.apply("job_synthetic_name")).resolves.toMatchObject({ status: "promoted" });
      const own = localized("Empoleon Level X");
      const { fieldId } = fixture.item().fieldValues.find(({ value }) => JSON.stringify(value).includes("Empoleon"))!;
      fixture.recordItem(
        decideCatalogItem(
          fixture.item(),
          edited === "title"
            ? { type: "ReviseCatalogItemMetadata", title: own }
            : { type: "SetCatalogItemFieldValue", fieldId, value: own },
        ),
      );
      const before = fixture.item();
      fixture.recordObservation(card("Empoleon", "3").observation);
      await expect(fixture.apply("job_synthetic_back")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.item()).toEqual(before);
    });

    it("keeps a name the reviewer chose, which the record never had", async () => {
      const { observation } = card("Empoleon");
      const fixture = await arrangeNamed({
        fieldProvenance: [
          {
            fieldPath: "catalogItem.name",
            value: "Empoleon",
            observationId: observation.observationId,
            providerKey: "tcgdex",
            sourceProfileKey: observation.sourceProfileKey,
            sourceProfileVersion: observation.sourceProfileVersion,
            confidence: "manual",
            evidence: {},
          },
        ],
      });
      fixture.recordObservation(card("Empoleon LV.X", "2").observation);
      await expect(fixture.apply("job_synthetic_name")).resolves.toMatchObject({ status: "skipped-not-eligible" });
      expect(fixture.item().title).toEqual(localized("Empoleon"));
    });
  });

  it("skips an applied Magic candidate's picture replay when its profile is inactive", async () => {
    const scryfall = member("scryfall", "magic-card-print");
    const fixture = await arrange([scryfall]);
    fixture.fetcher.mockRejectedValueOnce(new Error("synthetic transport failure"));
    await expect(fixture.apply()).resolves.toMatchObject({
      status: "promoted",
      diagnosticCode: "asset-processing-failed",
    });
    const before = fixture.itemEvents().length;
    fixture.listProfileVersions.mockClear();
    fixture.listProfileVersions.mockResolvedValue([{ ...scryfall.version, lifecycle: "retired", active: false }]);

    await expect(fixture.apply("job_synthetic_inactive_profile_reapply")).resolves.toMatchObject({
      status: "skipped-not-eligible",
      reason: "Catalog Merge Candidate application is already complete.",
    });
    expect(fixture.listProfileVersions).toHaveBeenCalledWith("scryfall");
    expect(fixture.itemEvents()).toHaveLength(before);
    expect(fixture.fetcher).toHaveBeenCalledTimes(1);
  });
});

describeDb("Catalog Merge Candidate application with registered Magic profiles (db)", () => {
  const scopeRecordId = "scope_time_spiral";
  let snapshot: TestDatabaseSnapshot | undefined;
  let pool: PgTransactionalPool;
  let services: CatalogServices;
  let store: ReturnType<typeof createPostgresEventStore>;

  beforeAll(async () => {
    snapshot = await createTestDatabaseSnapshot(
      databaseBaseUrl!,
      "catalog",
      "magic_candidate_application",
      async (fresh) => {
        await bootstrapContextDatabase(catalogModule, fresh);
        await seedCatalogDatabase(fresh, undefined, { enabledDataProfiles: ["catalog-integration-bootstrap"] });
      },
    );
  });
  beforeEach(async () => {
    pool = await snapshot!.restore();
    services = createCatalogServices(createProjectionAwarePool(pool));
    store = createPostgresEventStore({ pool });
  });
  afterAll(async () => snapshot?.close());
  afterEach(() => vi.unstubAllGlobals());

  function candidateCommands() {
    return createAggregateCommandHandler({
      eventStore: store,
      codec: createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>(),
      initialState: () => initialCatalogMergeCandidateState,
      evolve: evolveCatalogMergeCandidate,
      decide: decideCatalogMergeCandidate,
    }).commandHandler;
  }

  // Observations are recorded through the Source Observation service; the real
  // matcher builds the candidate from their projected rows.
  async function candidateFrom(observations: readonly CatalogProviderSourceObservationInput[]) {
    const rows = [];
    for (const observation of observations) {
      await services.sourceObservations.commandHandler({
        streamId: sourceObservationStreamId(observation.observationId),
        command: { type: "RecordSourceObservation", ...observation },
        context,
      });
      await drainLocalProjectionHandlerSets("catalog", pool, services.sourceObservations.projectors);
      rows.push((await getSourceObservationDetail(pool, observation.observationId))!);
    }
    const { candidateId, snapshot } = magicCandidate(rows, scopeRecordId);
    await candidateCommands()({
      streamId: catalogMergeCandidateStreamId(candidateId),
      command: { type: "CreateCatalogMergeCandidate", candidateId, snapshot, createdAt: new Date().toISOString() },
      context,
    });
    return { candidateId, snapshot };
  }

  function ports(assetStorage?: CatalogAssetStorage): CatalogMergeCandidateApplicationPorts {
    const commandHandler = candidateCommands();
    return {
      deps: {
        db: pool,
        eventStore: store,
        checkpointStore: createPostgresProjectionStore({ db: pool }),
        promotionTargetExclusion: createPostgresPromotionTargetExclusion({ pool, eventStore: store }),
        assetStorage,
      } as CatalogRuntimeDeps,
      referenceData: services.referenceData,
      profileVersions: services.providerIntegrationProfiles,
      rolloutControlPolicy: createCatalogIntegrationRolloutControlPolicyFromEnv({}),
      applyCandidateCommandAtVersion: async ({ candidateId, command, expectedVersion, context: commandContext }) =>
        (
          await commandHandler({
            streamId: catalogMergeCandidateStreamId(candidateId),
            command,
            expectedVersion,
            context: commandContext,
          })
        ).state,
    };
  }

  const apply = (candidateId: string, jobId = "job_time_spiral", assetStorage?: CatalogAssetStorage) =>
    applyCatalogMergeCandidatePromotion(ports(assetStorage), {
      candidateId,
      jobId,
      unitId: candidateId,
      approvalReason: "Apply the reviewed Time Spiral candidate.",
      context,
    });

  async function eventCount(): Promise<number> {
    const result = await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM event_store_events");
    return Number(result.rows[0]!.count);
  }

  async function itemCreations(): Promise<number> {
    const result = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM event_store_events WHERE event_type = 'catalog.catalog-item.created'",
    );
    return Number(result.rows[0]!.count);
  }

  it("AC1: applies exactly one Item from the Scryfall member's facts with truthful id, mode and provenance", async () => {
    const { candidateId, snapshot } = await candidateFrom([
      magicObservation("mtgjson-card"),
      magicObservation("scryfall-card-print"),
    ]);
    expect(snapshot.membership.map((member) => member.providerKey)).toEqual(["mtgjson", "scryfall"]);
    const target = catalogMergeCandidateTargetId(candidateId);
    const { fetcher, putObject, getObject } = await stubCatalogPictureIO();
    const applyWithPicture = (jobId?: string) => apply(candidateId, jobId, { putObject, getObject });

    const result = await applyWithPicture();

    expect(result).toStrictEqual({
      candidateId,
      status: "promoted",
      catalogItemId: null,
      reason: null,
      appliedCatalogItemId: target,
      appliedMode: "create",
      approvalVersion: 2,
      planFingerprint: expect.any(String),
    });
    expect(await itemCreations()).toBe(1);

    // The bound plan pins only the Scryfall card-print profile and keeps the reviewed membership intact.
    const candidateEvents = await readCompleteStream(store, { streamId: catalogMergeCandidateStreamId(candidateId) });
    const planned = candidateEvents.find((event) => event.eventType === "catalog.merge-candidate.promotion-planned");
    const plan = (planned?.payload as { plan: CatalogMergeCandidatePromotionPlan }).plan;
    const scryfallCardPrint = registeredMagicProfile("scryfall-card-print");
    expect(plan.profiles).toEqual([
      {
        providerKey: "scryfall",
        profileKey: scryfallCardPrint.profileKey,
        profileVersion: scryfallCardPrint.profileVersion,
      },
    ]);
    expect(plan.membership).toEqual(snapshot.membership);
    expect(plan).toMatchObject({ catalogItemId: target, mode: "create", planFingerprint: result.planFingerprint });

    // The Item carries the Scryfall member's facts and the reviewed external references.
    const itemHistory = await readCompleteStream(store, { streamId: `catalog.item-${target}` });
    const item = itemHistory
      .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
      .reduce(evolveCatalogItem, initialCatalogItemState);
    const mapping = await loadCatalogItemPromotionProfile(
      {
        db: pool,
        eventStore: store,
        checkpointStore: createPostgresProjectionStore({ db: pool }),
      } as CatalogRuntimeDeps,
      scryfallCardPrint.profile,
    );
    expect(item).toMatchObject({ id: target, blueprintId: mapping.blueprintId, status: "draft" });
    expect(item.fieldValues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldId: mapping.fieldIds.cardNumber, value: "157" }),
        expect.objectContaining({ fieldId: mapping.fieldIds.rarity, value: "uncommon" }),
      ]),
    );
    expect(item.externalCatalogItemReferences).toEqual(
      expect.arrayContaining(
        snapshot.proposedExternalCatalogItemReferences.map((reference) => expect.objectContaining(reference)),
      ),
    );
    expect(item.productAssetSets).toMatchObject([
      { sourcePolicy: { sourceProviderKey: "scryfall", approval: "catalog-owned-rehost-approved" } },
    ]);
    const detail = item.productAssetSets[0]!.variants.find(
      (variant) => variant.role === "catalog-detail" && variant.density === 1,
    );
    expect(detail?.publicUrl).toMatch(/^https:\/\/assets\.example\//);
    expect(item.imageUrls).toEqual([detail?.publicUrl]);
    const writes = putObject.mock.calls.length;
    expect(writes).toBeGreaterThan(0);

    // Recovering the applied candidate writes nothing; another unit skips it.
    const events = await eventCount();
    await expect(applyWithPicture()).resolves.toStrictEqual(result);
    await expect(applyWithPicture("job_time_spiral_later")).resolves.toMatchObject({
      status: "skipped-not-eligible",
      reason: "Catalog Merge Candidate application is already complete.",
    });
    expect(await eventCount()).toBe(events);
    expect(await itemCreations()).toBe(1);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^https:\/\/cards\.scryfall\.io\//),
      expect.anything(),
    );
    expect(putObject).toHaveBeenCalledTimes(writes);
  });

  describe("a published Item named by a printed name nobody can read", () => {
    const printedName = "|DEACc.";
    const printedInPhyrexian = (scryfallCard: JsonObject) =>
      magicObservation("scryfall-card-print", { scryfallCard: { lang: "ph", ...scryfallCard } });
    const itemStream = (itemId: string) => `catalog.item-${itemId}`;
    const localized = (en: string) => ({ defaultLocale: "en" as const, values: { en } });

    async function record(observation: CatalogProviderSourceObservationInput) {
      await services.sourceObservations.commandHandler({
        streamId: sourceObservationStreamId(observation.observationId),
        command: { type: "RecordSourceObservation", ...observation },
        context,
      });
    }

    async function arrangePublished() {
      const { putObject, getObject } = await stubCatalogPictureIO();
      const promote = (jobId?: string) => apply(candidateId, jobId, { putObject, getObject });
      const { candidateId } = await candidateFrom([printedInPhyrexian({ printed_name: printedName })]);
      await promote();
      const itemId = catalogMergeCandidateTargetId(candidateId);
      await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
      await services.items.commandHandler({
        streamId: itemStream(itemId),
        command: { type: "PublishCatalogItem" },
        context,
      });
      const { fieldIds } = await loadCatalogItemPromotionProfile(
        ports().deps,
        registeredMagicProfile("scryfall-card-print").profile,
      );
      const history = () => readCompleteStream(store, { streamId: itemStream(itemId) });
      const item = async () =>
        (await history())
          .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
          .reduce(evolveCatalogItem, initialCatalogItemState);
      expect(await item()).toMatchObject({ status: "active", title: localized(printedName) });
      return { candidateId, itemId, nameFieldId: fieldIds.cardName, promote, history, item };
    }

    it("gets the English name everywhere it is shown when its candidate is promoted again, once", async () => {
      const { candidateId, itemId, nameFieldId, promote, history, item } = await arrangePublished();
      const before = await item();
      const { length } = await history();
      await record(printedInPhyrexian({ unreadable_printed_name: printedName }));

      await expect(promote("job_corrected_name")).resolves.toMatchObject({ status: "promoted" });

      const after = await item();
      expect(after).toMatchObject({
        status: "active",
        languageCode: before.languageCode,
        title: localized("Fury Sliver"),
        subtitle: before.subtitle,
        description: before.description,
      });
      expect(after.fieldValues).toContainEqual(
        expect.objectContaining({ fieldId: nameFieldId, value: localized("Fury Sliver") }),
      );
      const written = (await history()).slice(length);
      expect(written.map(({ eventType, metadata }) => ({ eventType, metadata }))).toEqual(
        ["metadata-revised", "field-value-set", "display-identity-resolved"].map((name) => ({
          eventType: `catalog.catalog-item.${name}`,
          metadata: { correctedByCandidateId: candidateId },
        })),
      );
      // Search, the item page and listings take the title and subtitle they show from this fact. It holds
      // the Item's own words, as its neighbours are shown by theirs, and claims no Display Template.
      expect(written.at(-1)!.payload).toMatchObject({
        catalogItemId: itemId,
        languageCode: before.languageCode,
        title: "Fury Sliver",
        subtitle: before.subtitle!.values.en,
        displayTemplateKey: null,
        displayTemplateTargetKind: null,
        displayTemplateTargetId: null,
        resolutionStatus: "degraded",
        missingTokens: [],
      });
      expect(JSON.stringify(written)).not.toContain(printedName);
      await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
      const shown = await pool.query("SELECT title, status FROM catalog_items WHERE catalog_item_id = $1", [itemId]);
      expect(shown.rows).toEqual([{ title: "Fury Sliver", status: "active" }]);

      const events = await eventCount();
      await expect(promote("job_corrected_name_again")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(await eventCount()).toBe(events);

      // The display identity job, once it runs, still gives the Item its template's words.
      await pool.query("UPDATE catalog_item_display_identity_recompute_work SET available_at = now()");
      await expect(services.items.processDisplayIdentityRecomputeBatch(context, { limit: 50 })).resolves.toMatchObject({
        changed: 1,
        failed: 0,
      });
      expect((await history()).at(-1)!.payload).toMatchObject({
        title: "Fury Sliver 157",
        displayTemplateKey: expect.any(String),
        resolutionStatus: "resolved",
      });
    });

    it("gets its template's words when it was already shown by them", async () => {
      const { itemId, promote, history } = await arrangePublished();
      await pool.query("UPDATE catalog_item_display_identity_recompute_work SET available_at = now()");
      await services.items.processDisplayIdentityRecomputeBatch(context, { limit: 50 });
      const shown = (await history()).at(-1)!.payload;
      expect(shown).toMatchObject({ title: `${printedName} 157`, resolutionStatus: "resolved" });
      await record(printedInPhyrexian({ unreadable_printed_name: printedName }));

      await expect(promote("job_corrected_name")).resolves.toMatchObject({ status: "promoted" });
      expect((await history()).at(-1)!.payload).toMatchObject({
        catalogItemId: itemId,
        title: "Fury Sliver 157",
        subtitle: shown.subtitle,
        displayTemplateKey: shown.displayTemplateKey,
        resolutionStatus: "resolved",
      });
    });

    it.each(["title", "name field"])("keeps a %s an operator edited, and everything else with it", async (edited) => {
      const { itemId, nameFieldId, promote, item } = await arrangePublished();
      const own = localized("Phyrexian Fury Sliver");
      await services.items.commandHandler({
        streamId: itemStream(itemId),
        command:
          edited === "title"
            ? { type: "ReviseCatalogItemMetadata", title: own }
            : { type: "SetCatalogItemFieldValue", fieldId: nameFieldId, value: own },
        context,
      });
      const before = await item();
      await record(printedInPhyrexian({ unreadable_printed_name: printedName }));
      const events = await eventCount();

      await expect(promote("job_corrected_name")).resolves.toMatchObject({
        status: "skipped-not-eligible",
      });
      expect(await eventCount()).toBe(events);
      expect(await item()).toEqual(before);
    });
  });

  it("gives a card another set's candidate cannot see its own Item when the provider reuses an id", async () => {
    const itemReferences = async (itemId: string) =>
      (await readCompleteStream(store, { streamId: `catalog.item-${itemId}` }))
        .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
        .reduce(evolveCatalogItem, initialCatalogItemState).externalCatalogItemReferences;
    const shared = expect.objectContaining({ providerKey: "tcgplayer" });
    // Each candidate is matched alone, so both still propose the id when they are applied.
    const first = await candidateFrom([magicObservation("scryfall-card-print")]);
    await apply(first.candidateId);
    await drainLocalProjectionHandlerSets("catalog", pool, services.items.projectors);
    const second = await candidateFrom([magicObservation("scryfall-card-print", { collectorNumber: "158" })]);
    expect(second.snapshot.proposedExternalCatalogItemReferences).toEqual(
      first.snapshot.proposedExternalCatalogItemReferences,
    );
    expect(second.snapshot.proposedExternalCatalogItemReferences).toContainEqual(shared);

    await expect(apply(second.candidateId)).resolves.toMatchObject({
      status: "promoted",
      appliedMode: "create",
      appliedCatalogItemId: catalogMergeCandidateTargetId(second.candidateId),
    });

    expect(await itemCreations()).toBe(2);
    expect(await itemReferences(catalogMergeCandidateTargetId(first.candidateId))).toContainEqual(shared);
    expect(await itemReferences(catalogMergeCandidateTargetId(second.candidateId))).not.toContainEqual(shared);
  });

  it("leaves an id its provider moved to another card on the first Item until an operator detaches it", async () => {
    const firstCard = magicObservation("scryfall-card-print");
    const first = await candidateFrom([firstCard]);
    await apply(first.candidateId);
    const second = await candidateFrom([magicObservation("scryfall-card-print", { collectorNumber: "158" })]);
    await services.sourceObservations.commandHandler({
      streamId: sourceObservationStreamId(firstCard.observationId),
      command: {
        type: "RecordSourceObservation",
        ...firstCard,
        sourceRecordHash: "synthetic-corrected-first-card",
        normalized: { ...firstCard.normalized, externalCatalogItemReferences: [] },
      },
      context,
    });
    await drainLocalProjectionHandlerSets("catalog", pool, [
      ...services.items.projectors,
      ...services.sourceObservations.projectors,
    ]);
    const firstTarget = catalogMergeCandidateTargetId(first.candidateId);
    const secondTarget = catalogMergeCandidateTargetId(second.candidateId);

    await expect(apply(second.candidateId)).rejects.toMatchObject({
      code: "promotion-plan-blocked:ambiguous-target",
      message: expect.stringContaining(firstTarget),
    });
    expect(await itemCreations()).toBe(1);

    const references = second.snapshot.proposedExternalCatalogItemReferences;
    await createPostgresPromotionTargetExclusion({ pool, eventStore: store }).detach({
      itemId: firstTarget,
      references: references.map(({ providerKey, externalKey }) => ({ level: "item", providerKey, externalKey })),
      context,
    });
    await expect(apply(second.candidateId)).resolves.toMatchObject({ appliedCatalogItemId: secondTarget });
    const item = (await readCompleteStream(store, { streamId: `catalog.item-${secondTarget}` }))
      .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
      .reduce(evolveCatalogItem, initialCatalogItemState);
    expect(item.externalCatalogItemReferences).toEqual(
      expect.arrayContaining(references.map((reference) => expect.objectContaining(reference))),
    );
  });

  it("AC3: an optional rarity carried only by MTGJSON is omitted before the display-identity gate", async () => {
    const { candidateId } = await candidateFrom([
      magicObservation("mtgjson-card"),
      magicObservation("scryfall-card-print", { scryfallRarity: null }),
    ]);

    await expect(apply(candidateId)).rejects.toMatchObject({
      code: "promotion-plan-blocked:display-identity-unresolvable",
    });
    expect(await itemCreations()).toBe(0);
  });

  it.each(["uncommon", "rare", ["uncommon"], ["uncommon", "mythic"]].map((chosenValue) => ({ chosenValue })))(
    "applies or refuses a retained approval's chosen rarity $chosenValue before writing the existing Item",
    async ({ chosenValue }) => {
      const original = await candidateFrom([magicObservation("scryfall-card-print")]);
      const first = await apply(original.candidateId);
      const target = first.appliedCatalogItemId!;
      const candidateId = `${original.candidateId}_resolved`;
      const resolution = {
        conflictCode: "rarity-mismatch",
        fieldPath: "catalogItem.rarity",
        chosenValue,
        reason: "Use the operator's choice.",
        observationIds: original.snapshot.membership.map((member) => member.observationId),
      };
      const commandHandler = candidateCommands();
      await commandHandler({
        streamId: catalogMergeCandidateStreamId(candidateId),
        command: {
          type: "CreateCatalogMergeCandidate",
          candidateId,
          createdAt: new Date().toISOString(),
          snapshot: {
            ...original.snapshot,
            matches: { catalogItemId: target, productIds: [] },
            promotionIntent: "update-catalog-item",
            proposedCatalogItemFacts: { ...original.snapshot.proposedCatalogItemFacts, rarity: "rare" },
            conflicts: [
              {
                code: resolution.conflictCode,
                fieldPath: resolution.fieldPath,
                severity: "blocking",
                message: "Rarity differs.",
                observationIds: resolution.observationIds,
                existingValue: Array.isArray(chosenValue) ? chosenValue : ["uncommon"],
                proposedValue: "rare",
              },
            ],
          },
        },
        context,
      });
      await commandHandler({
        streamId: catalogMergeCandidateStreamId(candidateId),
        command: {
          type: "PromoteCatalogMergeCandidate",
          reason: resolution.reason,
          actor: { userId: null, accountId: null },
          promotedAt: new Date().toISOString(),
          conflictResolutions: [resolution],
        },
        context,
      });

      if (Array.isArray(chosenValue) && chosenValue.length > 1) {
        const events = await eventCount();
        await expect(apply(candidateId)).rejects.toMatchObject({
          code: "promotion-plan-blocked:ambiguous-conflict-resolution",
        });
        expect(await eventCount()).toBe(events);
        expect((await loadCandidateApplication(store, candidateId)).state.promotionPlan).toBeNull();
        return;
      }
      const expectedValue = Array.isArray(chosenValue) ? chosenValue[0] : chosenValue;
      const result = await apply(candidateId);

      expect(result).toMatchObject({ status: "promoted", appliedCatalogItemId: target, appliedMode: "refresh" });
      const itemHistory = await readCompleteStream(store, { streamId: `catalog.item-${target}` });
      const item = itemHistory
        .map(createPassthroughDomainEventCodec<CatalogItemEvent>().decode)
        .reduce(evolveCatalogItem, initialCatalogItemState);
      const mapping = await loadCatalogItemPromotionProfile(
        ports().deps,
        registeredMagicProfile("scryfall-card-print").profile,
      );
      expect(item.fieldValues).toContainEqual(
        expect.objectContaining({ fieldId: mapping.fieldIds.rarity, value: expectedValue }),
      );
      const { state } = await loadCandidateApplication(store, candidateId);
      expect(state.promotionPlan?.commands).toContainEqual({
        type: "SetCatalogItemFieldValue",
        fieldId: mapping.fieldIds.rarity,
        value: expectedValue,
      });
      await expect(apply(candidateId)).resolves.toEqual(result);
    },
  );

  it("AC2: an MTGJSON-only candidate with a Scryfall reference is reference-only with zero Item, Reference Record or candidate writes", async () => {
    const { candidateId, snapshot } = await candidateFrom([magicObservation("mtgjson-card")]);
    expect(snapshot.proposedExternalCatalogItemReferences.some((entry) => entry.providerKey === "scryfall")).toBe(true);
    const events = await eventCount();

    const result = await apply(candidateId);

    expect(result).toMatchObject({
      candidateId,
      status: "skipped-not-eligible",
      disposition: "reference-only",
      appliedCatalogItemId: null,
      appliedMode: null,
      approvalVersion: null,
      planFingerprint: null,
    });
    expect(result).not.toHaveProperty("diagnosticCode");
    expect(await eventCount()).toBe(events);
    expect(await itemCreations()).toBe(0);
  });
});

function reviewSnapshot(): CatalogMergeCandidateReviewSnapshot {
  return {
    identityFingerprint: "sha256:synthetic-identity",
    syncRunIds: [],
    identity: {
      scopeRecordId: "scope_synthetic",
      collectorNumber: "1",
      languageCode: "en",
      productForm: "single-card",
      variantKey: "standard",
      barcode: null,
    },
    membership: [
      {
        observationId: "obs_synthetic",
        syncRunId: null,
        providerKey: "tcgdex",
        externalKey: "synthetic-1",
        sourceRecordHash: "sha256:synthetic-record",
        sourceProfileKey: "pokemon-tcg",
        sourceProfileVersion: "2026.06.24",
        sourceMappingFingerprint: "sha256:synthetic-mapping",
        observedAt: "2026-10-11T00:00:00.000Z",
        addedAt: "2026-10-11T00:00:00.000Z",
      },
    ],
    matches: { catalogItemId: null, productIds: [] },
    proposedCatalogItemFacts: { name: "Synthetic review card" },
    proposedExternalCatalogItemReferences: [],
    proposedExternalProductReferences: [],
    conflicts: [],
    warnings: [],
    fieldProvenance: [],
    promotionIntent: "create-catalog-item",
  };
}
