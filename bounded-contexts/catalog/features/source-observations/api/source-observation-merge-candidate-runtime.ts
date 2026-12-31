import { isDeepStrictEqual } from "node:util";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { readCompleteStream, type CompleteStreamReader } from "@chase-sets/event-core/complete-stream";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import { applyEvents } from "@chase-sets/event-core/domain";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { evolveCatalogItem, initialCatalogItemState, type CatalogItemEvent } from "../../catalog-items/domain/domain";
import {
  catalogMergeCandidateEditableFactKeys,
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  type CatalogMergeCandidateCommand,
  type CatalogMergeCandidateEvent,
  type CatalogMergeCandidateFieldProvenance,
  type CatalogMergeCandidateReviewSnapshot,
  type CatalogMergeCandidateState,
  type CatalogMergeCandidateStatus,
} from "../domain/catalog-merge-candidate";
import { SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES, type SourceObservationState } from "../domain/domain";
import {
  listSourceObservationsForCandidateMatching,
  listSourceObservationsByIds,
  listCatalogMergeCandidateIdsForScopeRecords,
  CATALOG_MERGE_CANDIDATE_MATCHING_STATUSES,
  type SourceObservationFilterScope,
  type SourceObservationListRow,
} from "../read-model/queries";
import {
  buildCatalogMergeCandidatesFromObservations,
  catalogMergeCandidateFingerprint,
  catalogMergeCandidateIdForFingerprint,
  type CatalogMergeCandidateMatchBatch,
  restatesFinish,
  type HeldFinish,
} from "./promotion/catalog-merge-candidate-matcher";
import { listPlacingProviderScopeMappings } from "./providers/tcgplayer/placing-scope-mappings";
import { mapBounded } from "./bounded-concurrency";
import { correctionMetadataKey } from "./promotion/catalog-merge-candidate-application";
import { planCatalogMergeCandidatePromotionCommands } from "./promotion/catalog-merge-candidate-promotion-planner";
import { foldPromotionTargetSource } from "./promotion/promotion-target-discovery";
import { unitKeyForCatalogProviderProfileVersion } from "./governance/catalog-integration-impact-analysis";
import { catalogProviderProfileVersionLookupKey } from "./source-observation-runtime-contracts";
import type {
  CatalogProviderIntegrationProfileVersionReader,
  SourceObservationRecordInput,
  CatalogMergeCandidateGenerationResult,
  CatalogMergeCandidateActionResult,
  CatalogMergeCandidateServices,
} from "./source-observation-runtime-contracts";
import { normalizeOptionalKey, normalizeCandidateGenerationScope } from "./source-observation-job-serialization";
import {
  catalogMergeCandidateReviewActor,
  catalogMergeCandidateStreamId,
  sourceObservationStreamId,
} from "./source-observation-stream-identity";
import { CatalogMergeCandidateReviewCommandError } from "./source-observation-runtime-contracts";
import type {
  CatalogMergeCandidateEditInput,
  CatalogMergeCandidateEditRequest,
} from "./promotion/catalog-merge-candidate-edit";
import {
  planCatalogMergeCandidateSplit,
  type CatalogMergeCandidateSplitBlocker,
} from "./promotion/catalog-merge-candidate-review-command-payloads";

/**
 * The reconciled batch, plus the reviewed candidates an import kept although their members' newer
 * provider evidence differs from what the reviewer saw.
 */
export type CatalogMergeCandidatePersistResult = CatalogMergeCandidateMatchBatch &
  Readonly<{
    reviewedEvidenceChangedCandidateIds: readonly string[];
    reviewedCatalogItemReferenceRefreshes: readonly ReviewedCatalogItemReferenceRefresh[];
    reviewedCatalogItemReferenceRefreshesPendingApplication: number;
  }>;

/** The two parts of a refresh that read or write a stream per candidate, so a large set can report how far it is. */
export type CatalogMergeCandidatePersistProgress = Readonly<{
  stage: "comparing-reviewed-candidates" | "linking-catalog-items";
  completed: number;
  total: number;
}>;

/** Additive provider references that may be linked without changing a reviewed candidate's decision. */
export type ReviewedCatalogItemReferenceRefresh = Readonly<{
  candidateId: string;
  catalogItemId: string;
  references: readonly Readonly<{ providerKey: string; externalKey: string }>[];
  /** The Item version the references were checked at, when they depend on what the Item states. */
  expectedVersion?: number;
}>;

export type SourceObservationMergeCandidateRuntimeDeps = Readonly<{
  deps: CatalogRuntimeDeps;
  profileVersions: CatalogProviderIntegrationProfileVersionReader;
  loadObservationRows?: (ids: readonly string[]) => Promise<readonly SourceObservationListRow[]>;
  loadAcceptedScopeMappings?: typeof listPlacingProviderScopeMappings;
}>;

/**
 * Catalog Merge Candidate facet: generation from observations plus the review
 * commands (promote/split/update/ignore/defer) over the merge-candidate
 * aggregate. Owns its own aggregate command handler because no other facet
 * writes that stream; the import facet reuses the exported generation helpers.
 */
export function createSourceObservationMergeCandidateRuntime({
  deps,
  profileVersions,
  loadObservationRows,
  loadAcceptedScopeMappings = listPlacingProviderScopeMappings,
}: SourceObservationMergeCandidateRuntimeDeps) {
  const codec = createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>();
  const { commandHandler: catalogMergeCandidateCommandHandler, repository: catalogMergeCandidateRepository } =
    createAggregateCommandHandler({
      eventStore: deps.eventStore,
      codec,
      initialState: () => initialCatalogMergeCandidateState,
      evolve: evolveCatalogMergeCandidate,
      decide: decideCatalogMergeCandidate,
    });

  async function generateCatalogMergeCandidates(input: {
    syncRunId?: string | null;
    scope?: SourceObservationFilterScope;
    context: EventStoreContext;
  }): Promise<CatalogMergeCandidateGenerationResult> {
    const syncRunId = normalizeOptionalKey(input.syncRunId);
    const scope = normalizeCandidateGenerationScope(input.scope ?? {}, syncRunId);
    const observations = await listSourceObservationsForCandidateMatching(deps.db, scope);
    const generated = await persistCatalogMergeCandidatesFromObservations(observations, input.context);

    return {
      syncRunId,
      scope,
      observationCount: observations.length,
      matchedObservationCount: observations.length - generated.exclusions.length,
      excludedObservationCount: generated.exclusions.length,
      candidateCount: generated.candidates.length,
      candidates: generated.candidates,
      exclusions: generated.exclusions,
    };
  }

  async function persistCatalogMergeCandidatesFromObservations(
    observations: readonly SourceObservationListRow[],
    context: EventStoreContext,
    options: Readonly<{
      preserveUnchangedTerminalCandidates?: boolean;
      preserveTerminalProviderReplays?: boolean;
      onReviewedCatalogItemReferenceRefresh?: (refresh: ReviewedCatalogItemReferenceRefresh) => Promise<void>;
      onProgress?: (progress: CatalogMergeCandidatePersistProgress) => void | Promise<void>;
      signal?: AbortSignal;
    }> = {},
  ): Promise<CatalogMergeCandidatePersistResult> {
    const { signal } = options;
    signal?.throwIfAborted();
    const addedAt = new Date().toISOString();
    const providerKeys = [
      ...new Set(observations.map((observation) => observation.provider_key.trim().toLowerCase())),
    ].sort();
    const providerProfileVersions = (
      await Promise.all(providerKeys.map((providerKey) => profileVersions.listProfileVersions(providerKey)))
    ).flat();
    const unitKeyByProfileVersion = new Map(
      providerProfileVersions.map((version) => [
        catalogProviderProfileVersionLookupKey(version.providerKey, version.profileKey, version.profileVersion),
        unitKeyForCatalogProviderProfileVersion(version),
      ]),
    );
    const providerUnitKeyByObservationId = Object.fromEntries(
      observations.flatMap((observation) => {
        const unitKey = unitKeyByProfileVersion.get(
          catalogProviderProfileVersionLookupKey(
            observation.provider_key,
            observation.source_profile_key,
            observation.source_profile_version,
          ),
        );
        return unitKey ? [[observation.observation_id, unitKey]] : [];
      }),
    );
    const acceptedScopeMappings = await loadAcceptedScopeMappings(deps.db, providerKeys);
    const generated = buildCatalogMergeCandidatesFromObservations(observations, {
      addedAt,
      acceptedScopeMappings,
      providerUnitKeyByObservationId,
    });
    const incomingScopeIds = new Set(
      generated.candidates.map((candidate) => candidate.snapshot.identity.scopeRecordId),
    );
    if (incomingScopeIds.size === 0) {
      return {
        ...generated,
        reviewedEvidenceChangedCandidateIds: [],
        reviewedCatalogItemReferenceRefreshes: [],
        reviewedCatalogItemReferenceRefreshesPendingApplication: 0,
      };
    }
    const discoveredCandidateIds = await listCatalogMergeCandidateIdsForScopeRecords(deps.db, [...incomingScopeIds]);
    const generatedCandidateIds = generated.candidates.map((candidate) => candidate.candidateId);
    const loaded = new Map<string, Awaited<ReturnType<typeof catalogMergeCandidateRepository.load>>>();
    const loadCandidates = async (candidateIds: readonly string[]) => {
      const candidates = await mapBounded(
        candidateIds,
        (candidateId) => catalogMergeCandidateRepository.load(catalogMergeCandidateStreamId(candidateId)),
        signal,
      );
      candidateIds.forEach((candidateId, index) => loaded.set(candidateId, candidates[index]!));
    };
    await loadCandidates([...new Set([...discoveredCandidateIds, ...generatedCandidateIds])].sort());

    let completeGenerated: CatalogMergeCandidateMatchBatch = generated;
    let existing: Array<Awaited<ReturnType<typeof catalogMergeCandidateRepository.load>>> = [];
    let allRows: Map<string, SourceObservationListRow>;
    let heldFinishes: ReadonlyMap<string, HeldFinish> = new Map();
    const readCandidateHistory = (candidateId: string) =>
      readCompleteStream(deps.eventStore, { streamId: catalogMergeCandidateStreamId(candidateId) });
    for (;;) {
      signal?.throwIfAborted();
      existing = [...loaded.values()].filter(
        ({ state }) =>
          state.snapshot !== null &&
          incomingScopeIds.has(state.snapshot.identity.scopeRecordId) &&
          state.status !== "promoted" &&
          state.status !== "rejected",
      );
      const existingMembers = existing.flatMap(({ state }) =>
        (state.snapshot?.membership ?? []).map((member) => member.observationId),
      );
      const requestedIds = new Set(existingMembers);
      const priorRows = loadObservationRows
        ? await loadObservationRows([...requestedIds])
        : await listMemberRows([...requestedIds], signal);
      const priorIds = new Set(priorRows.map((row) => row.observation_id));
      if (
        priorRows.length !== requestedIds.size ||
        priorIds.size !== requestedIds.size ||
        [...requestedIds].some((id) => !priorIds.has(id))
      ) {
        throw new Error(
          "Catalog Merge Candidate refresh could not prove every existing member row; import failed closed.",
        );
      }

      const eligiblePriorRows = priorRows.filter((row) =>
        (CATALOG_MERGE_CANDIDATE_MATCHING_STATUSES as readonly string[]).includes(row.status),
      );
      allRows = new Map(eligiblePriorRows.map((row) => [row.observation_id, row]));
      for (const observation of observations) {
        allRows.set(observation.observation_id, observation);
      }
      const allProviderKeys = [
        ...new Set([...allRows.values()].map((row) => row.provider_key.trim().toLowerCase())),
      ].sort();
      const allAcceptedScopeMappings = await loadAcceptedScopeMappings(deps.db, allProviderKeys);
      const allProviderVersions = (
        await Promise.all(allProviderKeys.map((providerKey) => profileVersions.listProfileVersions(providerKey)))
      ).flat();
      const allUnitKeys = new Map(
        allProviderVersions.map((version) => [
          catalogProviderProfileVersionLookupKey(version.providerKey, version.profileKey, version.profileVersion),
          unitKeyForCatalogProviderProfileVersion(version),
        ]),
      );
      const allUnitByObservationId = Object.fromEntries(
        [...allRows.values()].flatMap((observation) => {
          const unitKey = allUnitKeys.get(
            catalogProviderProfileVersionLookupKey(
              observation.provider_key,
              observation.source_profile_key,
              observation.source_profile_version,
            ),
          );
          return unitKey ? [[observation.observation_id, unitKey]] : [];
        }),
      );
      heldFinishes = options.preserveTerminalProviderReplays
        ? await heldReviewedFinishes(loaded, incomingScopeIds, allRows, readCandidateHistory, signal)
        : new Map();
      completeGenerated = buildCatalogMergeCandidatesFromObservations([...allRows.values()], {
        addedAt,
        heldFinishByObservationId: heldFinishes,
        acceptedScopeMappings: allAcceptedScopeMappings,
        providerUnitKeyByObservationId: allUnitByObservationId,
      });

      if (
        completeGenerated.candidates.some(
          (candidate) => !incomingScopeIds.has(candidate.snapshot.identity.scopeRecordId),
        )
      ) {
        throw new Error("Catalog Merge Candidate refresh crossed outside the touched scopes; import failed closed.");
      }
      const candidateIdsToLoad = completeGenerated.candidates
        .map((candidate) => candidate.candidateId)
        .filter((candidateId) => !loaded.has(candidateId));
      if (candidateIdsToLoad.length === 0) {
        break;
      }
      await loadCandidates(candidateIdsToLoad.sort());
    }

    // A stream that already continues a re-keyed identity keeps it, before any terminal replay check.
    completeGenerated = continueEstablishedCandidateStreams(
      continueUnnamedCandidates(completeGenerated, loaded),
      loaded,
      incomingScopeIds,
    );

    const preservedIds = new Set<string>();
    const reviewedEvidenceChangedCandidateIds: string[] = [];
    const reviewedCatalogItemReferenceRefreshes: ReviewedCatalogItemReferenceRefresh[] = [];
    const recheckReferences = new Map<string, () => Promise<ItemReferences>>();
    let reviewedCatalogItemReferenceRefreshesPendingApplication = 0;
    if (options.preserveTerminalProviderReplays) {
      const holdsFinish = new Set([...heldFinishes.values()].map((held) => held.candidateId));
      const reviewedState = (candidateId: string) => {
        const state = loaded.get(candidateId)?.state;
        return state?.snapshot &&
          (state.status === "promoted" || state.status === "rejected" || holdsFinish.has(candidateId))
          ? state
          : null;
      };
      // Only reviewed candidates are compared, so only they count toward the progress.
      const total = completeGenerated.candidates.filter((candidate) => reviewedState(candidate.candidateId)).length;
      let compared = 0;
      const replays = await mapBounded(
        completeGenerated.candidates,
        async (candidate) => {
          const state = reviewedState(candidate.candidateId);
          if (!state?.snapshot) return null;
          const readEvidence = reviewedEvidenceReader(deps.eventStore);
          const replay = await terminalProviderReplay(readEvidence, state.snapshot, candidate.snapshot, allRows);
          const reviewed = { snapshot: state.snapshot, changed: replay === "changed-evidence" };
          const readReferences = async (): Promise<ItemReferences> =>
            replay === null
              ? { references: [] }
              : referencesInItemFinish({
                  eventStore: deps.eventStore,
                  state,
                  incoming: candidate.snapshot,
                  rows: allRows,
                  holdsFinish: holdsFinish.has(candidate.candidateId),
                  additive: reviewed.changed
                    ? await additiveExternalCatalogItemReferences(readEvidence, reviewed.snapshot, candidate.snapshot)
                    : [],
                });
          const { references } = await readReferences();
          if (references.length > 0) recheckReferences.set(candidate.candidateId, readReferences);
          compared += 1;
          await options.onProgress?.({ stage: "comparing-reviewed-candidates", completed: compared, total });
          return { replay, references };
        },
        signal,
      );
      const candidates = [];
      for (const [index, candidate] of completeGenerated.candidates.entries()) {
        const state = loaded.get(candidate.candidateId)?.state;
        const { replay, references } = replays[index] ?? { replay: null, references: [] };
        if (state?.snapshot && replay !== null) {
          // Keep all reviewed members in the ownership check, including children this turn did not replay.
          // Newer evidence for the same members does not rewrite a review decision or block the rest of the
          // scope; additive external references may reach an applied Catalog Item without changing reviewed
          // identity or facts.
          // Issue: https://github.com/chase-sets/chase-sets/issues/12756
          preservedIds.add(candidate.candidateId);
          if (replay === "changed-evidence") {
            reviewedEvidenceChangedCandidateIds.push(candidate.candidateId);
          }
          const catalogItemId = state.promotionApplication?.catalogItemId ?? null;
          if (catalogItemId && references.length > 0) {
            reviewedCatalogItemReferenceRefreshes.push({
              candidateId: candidate.candidateId,
              catalogItemId,
              references,
            });
          } else if (references.length > 0) {
            reviewedCatalogItemReferenceRefreshesPendingApplication += references.length;
          }
          candidates.push({ ...candidate, snapshot: state.snapshot });
        } else {
          candidates.push(candidate);
        }
      }
      completeGenerated = { ...completeGenerated, candidates };
    }

    const rekeyed = await resolveRekeyedPredecessors({
      batch: completeGenerated,
      loaded,
      scopeIds: incomingScopeIds,
      eligibleRows: allRows,
      preservedIds,
      readHistory: readCandidateHistory,
      keepsReviewedEvidence: (reviewed) => keepsReviewedProviderEvidence(deps.eventStore, reviewed, allRows),
      signal,
    });
    completeGenerated = rekeyed.batch;
    for (const candidateId of rekeyed.preservedIds) {
      preservedIds.add(candidateId);
    }
    await refuseTransfersIntoReviewedCandidates({
      batch: completeGenerated,
      loaded,
      preservedIds,
      readHistory: readCandidateHistory,
      signal,
    });
    const completeIds = new Set(completeGenerated.candidates.map((candidate) => candidate.candidateId));
    for (const { state } of existing) {
      if (
        state.id !== null &&
        !completeIds.has(state.id) &&
        !rekeyed.superseded.has(state.id) &&
        (state.snapshot?.membership.length ?? 0) > 0
      ) {
        throw new CatalogMergeCandidateRekeyRefusal(
          "stale-after-rekeying",
          state.id,
          state.status,
          `Catalog Merge Candidate refresh would leave an existing candidate stale after re-keying: ${state.id} (${state.status}) keeps Source Observations this import no longer places in it; import failed closed.`,
        );
      }
    }
    const memberOwners = new Map<string, string>();
    const reconciledAndUntouched = [
      ...completeGenerated.candidates,
      ...[...loaded.entries()].flatMap(([candidateId, { state }]) =>
        // A superseded predecessor releases its members to its successors.
        !completeIds.has(candidateId) && !rekeyed.superseded.has(candidateId) && state.snapshot
          ? [{ candidateId, snapshot: state.snapshot }]
          : [],
      ),
    ];
    for (const candidate of reconciledAndUntouched) {
      for (const member of candidate.snapshot.membership) {
        const owner = memberOwners.get(member.observationId);
        if (owner !== undefined && owner !== candidate.candidateId) {
          const ownerState = loaded.get(owner)?.state;
          const holder = ownerState?.id ? ownerState.status : "new";
          throw new CatalogMergeCandidateRekeyRefusal(
            "observation-in-multiple-candidates",
            owner,
            ownerState?.id ? ownerState.status : null,
            `Catalog Merge Candidate refresh would place an observation in multiple candidates: ${member.observationId} is held by ${owner} (${holder}) and ${candidate.candidateId}. A supported review transition is needed; import failed closed.`,
          );
        }
        memberOwners.set(member.observationId, candidate.candidateId);
      }
    }

    // Every write is decided on the state this import read and appended only at that version.
    const writes: Array<
      Readonly<{
        candidateId: string;
        read: LoadedCatalogMergeCandidate;
        events: readonly CatalogMergeCandidateEvent[];
      }>
    > = [];
    for (const candidate of completeGenerated.candidates) {
      signal?.throwIfAborted();
      const loadedCandidate = loaded.get(candidate.candidateId);
      if (!loadedCandidate) {
        throw new Error(
          "Catalog Merge Candidate refresh could not load its authoritative stream; import failed closed.",
        );
      }
      if (preservedIds.has(candidate.candidateId)) {
        continue;
      }
      // Extension reposts preserve a review decision only when the canonical source membership is unchanged.
      // Issue: https://github.com/chase-sets/chase-sets/issues/10040
      if (
        options.preserveUnchangedTerminalCandidates &&
        (loadedCandidate.state.status === "promoted" || loadedCandidate.state.status === "rejected") &&
        loadedCandidate.state.snapshot &&
        sameCandidateSourceMembership(loadedCandidate.state.snapshot, candidate.snapshot)
      ) {
        continue;
      }
      const now = new Date().toISOString();
      const events = decideCatalogMergeCandidate(
        loadedCandidate.state,
        loadedCandidate.state.id !== null
          ? { type: "RefreshCatalogMergeCandidate", snapshot: candidate.snapshot, refreshedAt: now }
          : {
              type: "CreateCatalogMergeCandidate",
              candidateId: candidate.candidateId,
              snapshot: candidate.snapshot,
              createdAt: now,
            },
      );
      // An unchanged replay writes nothing: a refresh that would change only import timestamps is skipped.
      if (loadedCandidate.state.id !== null && isUnchangedRefresh(loadedCandidate.state, events)) {
        continue;
      }
      writes.push({ candidateId: candidate.candidateId, read: loadedCandidate, events });
    }
    for (const [candidateId, successorCandidateIds] of rekeyed.superseded) {
      const predecessor = loaded.get(candidateId);
      if (!predecessor) {
        throw new Error(
          "Catalog Merge Candidate refresh could not load its authoritative stream; import failed closed.",
        );
      }
      writes.push({
        candidateId,
        read: predecessor,
        events: decideCatalogMergeCandidate(predecessor.state, {
          type: "SupersedeCatalogMergeCandidate",
          successorCandidateIds,
          supersededAt: new Date().toISOString(),
        }),
      });
    }

    // A candidate that releases Source Observations and every candidate receiving them commit together,
    // at the versions read, or none does: a concurrent review leaves no observation in two candidates.
    const transferIds = membershipTransferCandidateIds(completeGenerated, loaded);
    const transfer = writes.filter((write) => transferIds.has(write.candidateId));
    if (transfer.length > 0) {
      signal?.throwIfAborted();
      await commitAtReadVersions(transfer, context);
    }
    await mapBounded(
      writes.filter((write) => !transferIds.has(write.candidateId)),
      (write) => commitAtReadVersions([write], context),
      signal,
    );

    // Several candidates can refresh one Catalog Item, whose stream takes one command at a time.
    const refreshesByCatalogItem = new Map<string, ReviewedCatalogItemReferenceRefresh[]>();
    for (const refresh of reviewedCatalogItemReferenceRefreshes) {
      refreshesByCatalogItem.set(refresh.catalogItemId, [
        ...(refreshesByCatalogItem.get(refresh.catalogItemId) ?? []),
        refresh,
      ]);
    }
    // The Item can change after its candidate was compared, so its finish is read again right before each
    // write, and the write is refused if it changes in between.
    const linkAtCheckedVersion = async (refresh: ReviewedCatalogItemReferenceRefresh) => {
      for (let attempt = 1; ; attempt += 1) {
        const checked = (await recheckReferences.get(refresh.candidateId)?.()) ?? { references: refresh.references };
        if (checked.references.length === 0) return;
        try {
          await options.onReviewedCatalogItemReferenceRefresh?.({ ...refresh, ...checked });
          return;
        } catch (error) {
          if (attempt === 5 || checked.expectedVersion === undefined || !isConcurrencyConflict(error)) throw error;
        }
      }
    };
    let refreshed = 0;
    await mapBounded(
      [...refreshesByCatalogItem.values()],
      async (refreshes) => {
        for (const refresh of refreshes) {
          signal?.throwIfAborted();
          await linkAtCheckedVersion(refresh);
          refreshed += 1;
          await options.onProgress?.({
            stage: "linking-catalog-items",
            completed: refreshed,
            total: reviewedCatalogItemReferenceRefreshes.length,
          });
        }
      },
      signal,
    );

    return {
      ...completeGenerated,
      reviewedEvidenceChangedCandidateIds: reviewedEvidenceChangedCandidateIds.sort(),
      reviewedCatalogItemReferenceRefreshes,
      reviewedCatalogItemReferenceRefreshesPendingApplication,
    };
  }

  // An import names its observations in candidates as soon as it has recorded them, so the next
  // import of the set can meet a member the projection has not written yet. That member is read
  // from its own stream; one with no stream stays out, and the caller refuses the refresh.
  // Issue: https://github.com/chase-sets/chase-sets/issues/14193
  async function listMemberRows(
    observationIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly SourceObservationListRow[]> {
    const rows = await listSourceObservationsByIds(deps.db, observationIds);
    const projectedIds = new Set(rows.map((row) => row.observation_id));
    const recordedRows = await mapBounded(
      observationIds.filter((observationId) => !projectedIds.has(observationId)),
      async (observationId) => {
        const history = await readCompleteStream(deps.eventStore, {
          streamId: sourceObservationStreamId(observationId),
          omitPayloadOf: SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
        });
        return history.length === 0
          ? null
          : recordedSourceObservationRow(foldPromotionTargetSource(observationId, history).state);
      },
      signal,
    );
    return [...rows, ...recordedRows.filter((row) => row !== null)];
  }

  async function dispatchCatalogMergeCandidateCommand(input: {
    candidateId: string;
    action: CatalogMergeCandidateActionResult["action"];
    command: CatalogMergeCandidateCommand;
    context: EventStoreContext;
  }): Promise<CatalogMergeCandidateActionResult> {
    const result = await catalogMergeCandidateCommandHandler({
      streamId: catalogMergeCandidateStreamId(input.candidateId),
      command: input.command,
      context: input.context,
    });
    return actionResult(input.candidateId, input.action, result);
  }

  // The candidate as the operator read it: a candidate that has moved on since (a sync refreshed
  // it, an observation joined, another review acted) is refused as stale.
  async function loadCatalogMergeCandidateAtVersion(
    candidateId: string,
    expectedVersion: number,
  ): Promise<LoadedCatalogMergeCandidate & Readonly<{ snapshot: CatalogMergeCandidateReviewSnapshot }>> {
    const loaded = await catalogMergeCandidateRepository.load(catalogMergeCandidateStreamId(candidateId));
    if (loaded.state.snapshot === null) {
      throw new Error("Catalog Merge Candidate must be created first.");
    }
    if (loaded.version !== expectedVersion) {
      throw staleCandidateError();
    }
    return { state: loaded.state, version: loaded.version, snapshot: loaded.state.snapshot };
  }

  // Appends each candidate's decided events only at the version its state was read at, every
  // candidate in one transaction. The events were decided on that state, so a write in between,
  // before the decision or before the append, refuses the whole commit with a concurrency conflict
  // and nothing is saved.
  async function commitAtReadVersions(
    commits: readonly Readonly<{
      candidateId: string;
      read: LoadedCatalogMergeCandidate;
      events: readonly CatalogMergeCandidateEvent[];
    }>[],
    context: EventStoreContext,
  ): Promise<readonly LoadedCatalogMergeCandidate[]> {
    const inputs = commits.map(({ candidateId, read, events }) => ({
      streamId: catalogMergeCandidateStreamId(candidateId),
      expectedVersion: read.version === 0 ? ("no_stream" as const) : read.version,
      context,
      events: events.map(codec.encode),
    }));
    let stored: readonly (readonly StoredEvent[])[];
    if (inputs.length === 1) {
      stored = [await deps.eventStore.appendToStream(inputs[0]!)];
    } else {
      if (!deps.eventStore.appendToStreams) {
        throw new Error("Catalog Merge Candidate split requires atomic multi-stream appends.");
      }
      stored = (await deps.eventStore.appendToStreams(inputs)).map((result) => result.storedEvents);
    }
    recordCommittedEvents(stored.flat());
    return commits.map(({ read, events }, index) => ({
      state: applyEvents(read.state, evolveCatalogMergeCandidate, events),
      version: stored[index]!.at(-1)?.streamVersion ?? read.version,
    }));
  }

  // Scope bulk review jobs re-check one candidate's aggregate state, then apply
  // the review command only at the version they checked: a candidate that
  // changes in between fails with a concurrency conflict instead of being acted on stale.
  async function loadCatalogMergeCandidateForReview(candidateId: string): Promise<LoadedCatalogMergeCandidate> {
    const loaded = await catalogMergeCandidateRepository.load(catalogMergeCandidateStreamId(candidateId));
    return { state: loaded.state, version: loaded.version };
  }

  async function applyCatalogMergeCandidateReviewAtVersion(input: {
    candidateId: string;
    command: CatalogMergeCandidateCommand;
    expectedVersion: number;
    context: EventStoreContext;
  }): Promise<CatalogMergeCandidateState> {
    const streamId = catalogMergeCandidateStreamId(input.candidateId);
    const loaded = await catalogMergeCandidateRepository.load(streamId);
    if (loaded.version !== input.expectedVersion) {
      throw createEventStoreError("concurrency_conflict", "Catalog Merge Candidate changed after it was read.", {
        streamId,
        expectedVersion: input.expectedVersion,
        actualVersion: loaded.version,
      });
    }
    const read = { state: loaded.state, version: loaded.version };
    const [applied] = await commitAtReadVersions(
      [{ candidateId: input.candidateId, read, events: decideCatalogMergeCandidate(read.state, input.command) }],
      input.context,
    );
    return applied!.state;
  }

  const services: CatalogMergeCandidateServices = {
    generateCatalogMergeCandidates,
    promoteCatalogMergeCandidate: async (input) => {
      const read = await loadCatalogMergeCandidateAtVersion(input.candidateId, input.expectedVersion);
      const events = decideCatalogMergeCandidate(read.state, {
        type: "PromoteCatalogMergeCandidate",
        reason: input.reason,
        actor: catalogMergeCandidateReviewActor(input.context),
        promotedAt: new Date().toISOString(),
        conflictResolutions: input.conflictResolutions,
      });
      const [promoted] = await commitAtReadVersions(
        [{ candidateId: input.candidateId, read, events }],
        input.context,
      ).catch(staleOnConcurrencyConflict);
      return actionResult(input.candidateId, "promote", promoted!);
    },
    splitCatalogMergeCandidate: async (input) => {
      const splitAt = new Date().toISOString();
      const original = await loadCatalogMergeCandidateAtVersion(input.candidateId, input.expectedVersion);
      const planned = planCatalogMergeCandidateSplit(input.candidateId, original.snapshot, input.splitObservationIds);
      if (!planned.ok) {
        throw splitRefusal(planned.blocker);
      }
      const { remainingSnapshot, splitCandidateId, splitSnapshot } = planned.plan;
      const splitEvents = decideCatalogMergeCandidate(original.state, {
        type: "SplitCatalogMergeCandidate",
        remainingSnapshot,
        splitCandidateId,
        splitSnapshot,
        reason: input.reason,
        actor: catalogMergeCandidateReviewActor(input.context),
        splitAt,
        conflictResolutions: input.conflictResolutions,
      });
      // @stream-read-contract bounded-contexts/catalog/features/source-observations/api/source-observation-merge-candidate-runtime.test.ts
      const existingSplitEvents = await deps.eventStore.readStream({
        streamId: catalogMergeCandidateStreamId(splitCandidateId),
        limit: 1,
      });
      if (existingSplitEvents.length > 0) {
        // A split that read the candidate before another split committed finds that split's
        // candidate: the candidate has moved on, so this read is stale. Only at the version read
        // does an existing split candidate refuse the split.
        await loadCatalogMergeCandidateAtVersion(input.candidateId, input.expectedVersion);
        throw new Error("Split Catalog Merge Candidate already exists.");
      }
      const unsplit = { state: initialCatalogMergeCandidateState, version: 0 };
      const createEvents = decideCatalogMergeCandidate(unsplit.state, {
        type: "CreateCatalogMergeCandidate",
        candidateId: splitCandidateId,
        snapshot: splitSnapshot,
        createdAt: splitAt,
      });

      // The split and the split candidate it creates commit together, at the version the operator
      // read, or neither does.
      const [split, created] = await commitAtReadVersions(
        [
          { candidateId: input.candidateId, read: original, events: splitEvents },
          { candidateId: splitCandidateId, read: unsplit, events: createEvents },
        ],
        input.context,
      ).catch(staleOnConcurrencyConflict);
      const { action: _action, ...splitCandidate } = actionResult(splitCandidateId, "split", created!);

      return { ...actionResult(input.candidateId, "split", split!), splitCandidate };
    },
    updateCatalogMergeCandidate: async (input) => {
      const read = await loadCatalogMergeCandidateAtVersion(input.candidateId, input.expectedVersion);
      const events = decideCatalogMergeCandidate(read.state, {
        type: "UpdateCatalogMergeCandidate",
        snapshot: editedCatalogMergeCandidateSnapshot(read.snapshot, input.edit),
        reason: input.reason,
        actor: catalogMergeCandidateReviewActor(input.context),
        updatedAt: new Date().toISOString(),
        conflictResolutions: input.conflictResolutions,
      });
      const [updated] = await commitAtReadVersions(
        [{ candidateId: input.candidateId, read, events }],
        input.context,
      ).catch(staleOnConcurrencyConflict);

      return actionResult(input.candidateId, "update", updated!);
    },
    ignoreCatalogMergeCandidate: (input) =>
      dispatchCatalogMergeCandidateCommand({
        candidateId: input.candidateId,
        action: "ignore",
        command: {
          type: "IgnoreCatalogMergeCandidate",
          reason: input.reason,
          actor: catalogMergeCandidateReviewActor(input.context),
          ignoredAt: new Date().toISOString(),
          conflictResolutions: input.conflictResolutions,
        },
        context: input.context,
      }),
    deferCatalogMergeCandidate: (input) =>
      dispatchCatalogMergeCandidateCommand({
        candidateId: input.candidateId,
        action: "defer",
        command: {
          type: "DeferCatalogMergeCandidate",
          reason: input.reason,
          actor: catalogMergeCandidateReviewActor(input.context),
          deferredAt: new Date().toISOString(),
          conflictResolutions: input.conflictResolutions,
        },
        context: input.context,
      }),
    // Read-only validated planning: awaits the display identity resolver over
    // the shared db before exposing commands; executes nothing.
    previewCatalogMergeCandidatePromotionPlan: (input) =>
      planCatalogMergeCandidatePromotionCommands({ ...input, db: deps.db }),
  };

  return {
    services,
    persistCatalogMergeCandidatesFromObservations,
    sourceObservationRecordToCandidateRow,
    loadCatalogMergeCandidateForReview,
    applyCatalogMergeCandidateReviewAtVersion,
  };
}

export type SourceObservationMergeCandidateRuntime = ReturnType<typeof createSourceObservationMergeCandidateRuntime>;

function sourceObservationRecordToCandidateRow(observation: SourceObservationRecordInput): SourceObservationListRow {
  return {
    observation_id: observation.observationId,
    sync_run_id: observation.syncRunId?.trim() || null,
    provider_key: observation.providerKey,
    external_key: observation.externalKey,
    source_url: observation.sourceUrl,
    language_code: observation.languageCode,
    source_record_hash: observation.sourceRecordHash,
    source_updated_at: observation.sourceUpdatedAt ?? null,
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

/** The row the projection writes for an observation, from the observation's own stream. */
export function recordedSourceObservationRow(state: SourceObservationState): SourceObservationListRow | null {
  if (!state.id || !state.normalized || !state.observedAt) return null;
  return {
    ...sourceObservationRecordToCandidateRow({
      ...state,
      observationId: state.id,
      normalized: state.normalized,
      observedAt: state.observedAt,
    }),
    status: state.status,
    status_reason: state.statusReason,
    promoted_catalog_item_id: state.promotedCatalogItemId,
    promoted_reference_record_id: state.promotedReferenceRecordId,
    promoted_at: state.promotedAt,
    promotion_profile_key: state.promotionProfileKey,
    promotion_profile_version: state.promotionProfileVersion,
    promotion_plan_fingerprint: state.promotionPlanFingerprint,
  };
}

type LoadedCatalogMergeCandidate = Readonly<{ state: CatalogMergeCandidateState; version: number }>;

function actionResult(
  candidateId: string,
  action: CatalogMergeCandidateActionResult["action"],
  result: LoadedCatalogMergeCandidate,
): CatalogMergeCandidateActionResult {
  return {
    candidateId,
    action,
    version: result.version,
    status: result.state.status,
    statusReason: result.state.statusReason,
    snapshot: result.state.snapshot,
  };
}

// An update or split names the version the operator read: losing the race to another write is a
// stale read, which the page can say so for.
function staleOnConcurrencyConflict(error: unknown): never {
  throw isConcurrencyConflict(error) ? staleCandidateError() : error;
}

// The candidate's stored snapshot with the operator's edit applied. A field the edit leaves out
// keeps its stored value, and only the candidate's text facts can be corrected.
function editedCatalogMergeCandidateSnapshot(
  stored: CatalogMergeCandidateReviewSnapshot,
  request: CatalogMergeCandidateEditRequest,
): CatalogMergeCandidateReviewSnapshot {
  const edit: CatalogMergeCandidateEditInput = {
    promotionIntent: request.promotionIntent ?? stored.promotionIntent,
    catalogItemId: request.catalogItemId === undefined ? stored.matches.catalogItemId : request.catalogItemId,
    productIds: request.productIds ?? stored.matches.productIds,
    factOverrides: request.factOverrides ?? [],
    droppedExternalCatalogItemReferenceIndexes: request.droppedExternalCatalogItemReferenceIndexes ?? [],
    droppedExternalProductReferenceIndexes: request.droppedExternalProductReferenceIndexes ?? [],
  };
  const editable = new Set(catalogMergeCandidateEditableFactKeys(stored.proposedCatalogItemFacts));
  if (edit.factOverrides.some((override) => !editable.has(override.key.trim()))) {
    throw new CatalogMergeCandidateReviewCommandError(
      "edit_fact_not_editable",
      "A Catalog Merge Candidate edit can correct only the candidate's text facts.",
    );
  }
  return applyCatalogMergeCandidateEdit(stored, edit);
}

// A fact correction is recorded as `manual` provenance anchored to the first member, so the
// domain's provenance invariant (every entry names a concrete source) holds, promotion carries
// the corrected value, and the trail shows an operator correction.
function applyCatalogMergeCandidateEdit(
  base: CatalogMergeCandidateReviewSnapshot,
  edit: CatalogMergeCandidateEditInput,
): CatalogMergeCandidateReviewSnapshot {
  const anchor = base.membership[0];
  if (!anchor) {
    throw new Error("Catalog Merge Candidate edit requires at least one Source Observation.");
  }

  const droppedCatalogItemRefs = new Set(edit.droppedExternalCatalogItemReferenceIndexes);
  const droppedProductRefs = new Set(edit.droppedExternalProductReferenceIndexes);

  let proposedCatalogItemFacts: JsonObject = { ...base.proposedCatalogItemFacts };
  let fieldProvenance: readonly CatalogMergeCandidateFieldProvenance[] = base.fieldProvenance;

  for (const override of edit.factOverrides) {
    const key = override.key.trim();
    if (!key) {
      continue;
    }
    const fieldPath = `catalogItem.${key}`;
    proposedCatalogItemFacts = { ...proposedCatalogItemFacts, [key]: override.value };
    fieldProvenance = [
      ...fieldProvenance.filter((entry) => entry.fieldPath !== fieldPath),
      {
        fieldPath,
        value: override.value,
        observationId: anchor.observationId,
        providerKey: anchor.providerKey,
        sourceProfileKey: anchor.sourceProfileKey,
        sourceProfileVersion: anchor.sourceProfileVersion,
        confidence: "manual",
        evidence: { operatorCorrection: true },
      },
    ];
  }

  return {
    ...base,
    matches: {
      catalogItemId: edit.catalogItemId?.trim() || null,
      productIds: uniqueTrimmedIds(edit.productIds),
    },
    proposedCatalogItemFacts,
    proposedExternalCatalogItemReferences: base.proposedExternalCatalogItemReferences.filter(
      (_reference, index) => !droppedCatalogItemRefs.has(index),
    ),
    proposedExternalProductReferences: base.proposedExternalProductReferences.filter(
      (_reference, index) => !droppedProductRefs.has(index),
    ),
    fieldProvenance,
    promotionIntent: edit.promotionIntent,
  };
}

const MATCHER_IDENTITY_FINGERPRINT = /^sha256:[0-9a-f]{64}$/;

// Candidate events a repeat import writes on its own; anything else is a review decision.
const IMPORT_CANDIDATE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "catalog.merge-candidate.created",
  "catalog.merge-candidate.refreshed",
  "catalog.merge-candidate.superseded",
]);

export type CatalogMergeCandidateRekeyRefusalCode =
  | "reviewed-candidate-rekeyed"
  | "rekeyed-identity-collision"
  | "rekeyed-into-terminal-candidate"
  | "rekeyed-into-reviewed-candidate"
  | "stale-after-rekeying"
  | "observation-in-multiple-candidates";

/**
 * A repeat import that cannot reconcile re-keyed candidates without overwriting review work or
 * moving Source Observations silently. It names the candidate that needs a supported transition.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12660
 */
export class CatalogMergeCandidateRekeyRefusal extends Error {
  public readonly code: CatalogMergeCandidateRekeyRefusalCode;
  public readonly candidateId: string;
  public readonly candidateStatus: CatalogMergeCandidateStatus | null;

  public constructor(
    code: CatalogMergeCandidateRekeyRefusalCode,
    candidateId: string,
    candidateStatus: CatalogMergeCandidateStatus | null,
    message: string,
  ) {
    super(message);
    this.name = "CatalogMergeCandidateRekeyRefusal";
    this.code = code;
    this.candidateId = candidateId;
    this.candidateStatus = candidateStatus;
  }
}

type LoadedCandidateStates = ReadonlyMap<string, Readonly<{ state: CatalogMergeCandidateState; version: number }>>;

/**
 * A sealed product recorded before its name was part of its identity keeps that identity while its
 * candidate still holds one product. Later imports then refresh it or replay its decision as before,
 * whatever its review status, and are not a re-key that could refuse the whole scope. An import that
 * brings none of its members still finds it by name, so a second provider's record of a promoted
 * product does not start another candidate. A candidate whose members now belong to several products
 * is left to the re-key rules, and two products that would continue one candidate refuse before any write.
 */
function continueUnnamedCandidates(
  batch: CatalogMergeCandidateMatchBatch,
  loaded: LoadedCandidateStates,
): CatalogMergeCandidateMatchBatch {
  const ownerByMember = new Map(
    batch.candidates.flatMap((candidate) =>
      candidate.snapshot.membership.map((member) => [member.observationId, candidate.candidateId] as const),
    ),
  );
  const heldByFingerprint = new Map<string, CatalogMergeCandidateReviewSnapshot[]>();
  for (const { state } of loaded.values()) {
    if (state.snapshot && state.snapshot.membership.length > 0) {
      const { identityFingerprint } = state.snapshot;
      heldByFingerprint.set(identityFingerprint, [
        ...(heldByFingerprint.get(identityFingerprint) ?? []),
        state.snapshot,
      ]);
    }
  }
  const candidates = batch.candidates.map((candidate) => {
    const identityFingerprint = catalogMergeCandidateFingerprint(candidate.snapshot.identity, null);
    if (candidate.snapshot.identityFingerprint === identityFingerprint) {
      return candidate;
    }
    const held = heldByFingerprint.get(identityFingerprint) ?? [];
    const owners = new Set(
      held.flatMap(({ membership }) => membership.flatMap((member) => ownerByMember.get(member.observationId) ?? [])),
    );
    const sameProduct =
      owners.size === 0
        ? held.some(
            ({ identity, proposedCatalogItemFacts: { name } }) =>
              typeof name === "string" &&
              catalogMergeCandidateFingerprint(identity, name) === candidate.snapshot.identityFingerprint,
          )
        : owners.size === 1 && owners.has(candidate.candidateId);
    return sameProduct
      ? {
          candidateId: catalogMergeCandidateIdForFingerprint(identityFingerprint),
          snapshot: { ...candidate.snapshot, identityFingerprint },
        }
      : candidate;
  });
  assertUniqueCandidateIds(candidates);
  return { ...batch, candidates: candidates.sort((left, right) => left.candidateId.localeCompare(right.candidateId)) };
}

/**
 * A candidate refreshed in place after a re-key keeps its original stream while its snapshot
 * carries the new identity. Every later import routes that identity back to the same stream, so
 * a terminal replay, a deferral or a refresh all see the candidate the reviewer saw. A new
 * identity whose own key is such a stream would take over another identity's candidate, and two
 * streams holding one identity cannot both continue it; both refuse before any write.
 */
function continueEstablishedCandidateStreams(
  batch: CatalogMergeCandidateMatchBatch,
  loaded: LoadedCandidateStates,
  scopeIds: ReadonlySet<string>,
): CatalogMergeCandidateMatchBatch {
  const streamByFingerprint = new Map<string, string>();
  const fingerprintByContinuedStream = new Map<string, string>();
  for (const { state } of loaded.values()) {
    const snapshot = state.snapshot;
    if (
      state.id === null ||
      snapshot === null ||
      snapshot.membership.length === 0 ||
      !scopeIds.has(snapshot.identity.scopeRecordId) ||
      !MATCHER_IDENTITY_FINGERPRINT.test(snapshot.identityFingerprint) ||
      catalogMergeCandidateIdForFingerprint(snapshot.identityFingerprint) === state.id
    ) {
      continue;
    }
    const other = streamByFingerprint.get(snapshot.identityFingerprint);
    if (other !== undefined) {
      throw new CatalogMergeCandidateRekeyRefusal(
        "rekeyed-identity-collision",
        state.id,
        state.status,
        `Catalog Merge Candidates ${other} and ${state.id} both continue one re-keyed identity; a supported review transition is needed before this import can continue; import failed closed.`,
      );
    }
    streamByFingerprint.set(snapshot.identityFingerprint, state.id);
    fingerprintByContinuedStream.set(state.id, snapshot.identityFingerprint);
  }
  if (streamByFingerprint.size === 0) {
    return batch;
  }

  const candidates = batch.candidates.map((candidate) => {
    const fingerprint = candidate.snapshot.identityFingerprint;
    const established = streamByFingerprint.get(fingerprint);
    if (established !== undefined) {
      const own = loaded.get(candidate.candidateId)?.state;
      if (own?.id && (own.snapshot?.membership.length ?? 0) > 0) {
        throw new CatalogMergeCandidateRekeyRefusal(
          "rekeyed-identity-collision",
          own.id,
          own.status,
          `Catalog Merge Candidates ${established} and ${own.id} both hold one identity; a supported review transition is needed before this import can continue; import failed closed.`,
        );
      }
      return { ...candidate, candidateId: established };
    }
    const heldFingerprint = fingerprintByContinuedStream.get(candidate.candidateId);
    if (heldFingerprint !== undefined && heldFingerprint !== fingerprint) {
      const holder = loaded.get(candidate.candidateId)!.state;
      throw new CatalogMergeCandidateRekeyRefusal(
        "rekeyed-identity-collision",
        candidate.candidateId,
        holder.status,
        `Catalog Merge Candidate ${candidate.candidateId} (${holder.status}) continues a re-keyed identity, so this import cannot give its stream to another identity's Source Observations; a supported review transition is needed; import failed closed.`,
      );
    }
    return candidate;
  });
  assertUniqueCandidateIds(candidates);
  return { ...batch, candidates: candidates.sort((left, right) => left.candidateId.localeCompare(right.candidateId)) };
}

/**
 * A repeat import can re-key a candidate when newer provider facts change a member's merge identity
 * (TCGdex adding a variant, a new member sorting ahead of the old representative, or a provider
 * giving each card print its own collector number). For an in-scope predecessor that this import
 * no longer regenerates:
 * - unreviewed (only import-written events, ready or has-conflicts, no plan) whose members all
 *   move to one new candidate: that candidate keeps the predecessor's stream and refreshes it;
 * - unreviewed whose members move to several candidates, or to an existing one: the successors
 *   are written and the predecessor is superseded, releasing its members;
 * - reviewed (deferred, edited, split, promoted, rejected, stale or planned) whose one member set
 *   moves to one new candidate with the same provider records and no mapped value changed (only
 *   values added): the reviewed candidate keeps its stream and snapshot, so a reviewed singleton
 *   replays without a write;
 * - any other reviewed candidate that would lose a member, including one whose own key survives,
 *   refuses, naming the candidate, before any write.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12660
 */
async function resolveRekeyedPredecessors(
  input: Readonly<{
    batch: CatalogMergeCandidateMatchBatch;
    loaded: LoadedCandidateStates;
    scopeIds: ReadonlySet<string>;
    eligibleRows: ReadonlyMap<string, SourceObservationListRow>;
    preservedIds: ReadonlySet<string>;
    readHistory: (candidateId: string) => Promise<readonly StoredEvent[]>;
    keepsReviewedEvidence: (reviewed: CatalogMergeCandidateReviewSnapshot) => Promise<boolean>;
    signal?: AbortSignal | undefined;
  }>,
): Promise<
  Readonly<{
    batch: CatalogMergeCandidateMatchBatch;
    preservedIds: ReadonlySet<string>;
    superseded: ReadonlyMap<string, readonly string[]>;
  }>
> {
  const { batch, loaded } = input;
  const generatedById = new Map(batch.candidates.map((candidate) => [candidate.candidateId, candidate]));
  const ownerByMember = new Map(
    batch.candidates.flatMap((candidate) =>
      candidate.snapshot.membership.map((member) => [member.observationId, candidate.candidateId] as const),
    ),
  );
  const predecessors: Array<Readonly<{ state: CatalogMergeCandidateState & { id: string }; successors: string[] }>> =
    [];
  for (const candidateId of [...loaded.keys()].sort()) {
    const { state } = loaded.get(candidateId)!;
    const snapshot = state.snapshot;
    if (
      state.id === null ||
      snapshot === null ||
      snapshot.membership.length === 0 ||
      !input.scopeIds.has(snapshot.identity.scopeRecordId) ||
      !MATCHER_IDENTITY_FINGERPRINT.test(snapshot.identityFingerprint)
    ) {
      continue;
    }
    if (generatedById.has(state.id)) {
      // A candidate whose own key survives still loses review work when any member moves elsewhere.
      const receivers = [
        ...new Set(
          snapshot.membership.flatMap((member) => {
            const owner = ownerByMember.get(member.observationId);
            return owner !== undefined && owner !== state.id ? [owner] : [];
          }),
        ),
      ].sort();
      if (receivers.length > 0 && (await carriesReviewState({ ...state, id: state.id }, input.readHistory))) {
        throw reviewedCandidateRekeyed(state.id, state.status, receivers);
      }
      continue;
    }
    const successors = new Set<string>();
    let stranded = false;
    for (const member of snapshot.membership) {
      const owner = ownerByMember.get(member.observationId);
      if (owner) {
        successors.add(owner);
      } else if (input.eligibleRows.has(member.observationId)) {
        stranded = true;
      }
    }
    // A member this import no longer places anywhere keeps the existing stale and ownership refusals.
    if (!stranded && successors.size > 0) {
      predecessors.push({ state: { ...state, id: state.id }, successors: [...successors].sort() });
    }
  }
  if (predecessors.length === 0) {
    return { batch, preservedIds: new Set(), superseded: new Map() };
  }

  const soleClaims = new Map<string, number>();
  for (const { successors } of predecessors) {
    if (successors.length === 1) {
      soleClaims.set(successors[0]!, (soleClaims.get(successors[0]!) ?? 0) + 1);
    }
  }
  const streamBySuccessor = new Map<string, string>();
  const preservedIds = new Set<string>();
  const pendingSupersede = new Map<string, readonly string[]>();
  for (const { state, successors } of predecessors) {
    input.signal?.throwIfAborted();
    const [sole] = successors;
    const takesStream = successors.length === 1 && soleClaims.get(sole!) === 1 && loaded.get(sole!)?.state.id === null;
    if (!(await carriesReviewState(state, input.readHistory))) {
      if (takesStream) {
        streamBySuccessor.set(sole!, state.id);
        continue;
      }
      const terminal = successors.find((successor) => {
        const successorState = loaded.get(successor)?.state;
        return (
          (successorState?.status === "promoted" || successorState?.status === "rejected") &&
          !input.preservedIds.has(successor)
        );
      });
      if (terminal !== undefined) {
        throw new CatalogMergeCandidateRekeyRefusal(
          "rekeyed-into-terminal-candidate",
          terminal,
          loaded.get(terminal)!.state.status,
          `Catalog Merge Candidate ${state.id} re-keys into reviewed candidate ${terminal} (${loaded.get(terminal)!.state.status}) with changed facts; a supported review transition is needed; import failed closed.`,
        );
      }
      pendingSupersede.set(state.id, successors);
      continue;
    }
    // Only the merge identity may have moved: the same provider records, and every mapped value the
    // reviewer saw unchanged. Anything else is a changed fact that must surface for review.
    if (
      takesStream &&
      sameSourceObservations(state.snapshot!, generatedById.get(sole!)!.snapshot) &&
      (await input.keepsReviewedEvidence(state.snapshot!))
    ) {
      streamBySuccessor.set(sole!, state.id);
      preservedIds.add(state.id);
      continue;
    }
    throw reviewedCandidateRekeyed(state.id, state.status, successors);
  }

  const candidates = batch.candidates.map((candidate) => {
    const streamId = streamBySuccessor.get(candidate.candidateId);
    if (streamId === undefined) {
      return candidate;
    }
    const reviewed = preservedIds.has(streamId) ? loaded.get(streamId)!.state.snapshot! : candidate.snapshot;
    return { candidateId: streamId, snapshot: reviewed };
  });
  assertUniqueCandidateIds(candidates);
  const superseded = new Map(
    [...pendingSupersede].map(([candidateId, successors]) => [
      candidateId,
      [...new Set(successors.map((successor) => streamBySuccessor.get(successor) ?? successor))].sort(),
    ]),
  );
  return {
    batch: {
      ...batch,
      candidates: candidates.sort((left, right) => left.candidateId.localeCompare(right.candidateId)),
    },
    preservedIds,
    superseded,
  };
}

function reviewedCandidateRekeyed(
  candidateId: string,
  status: CatalogMergeCandidateStatus,
  receivers: readonly string[],
): CatalogMergeCandidateRekeyRefusal {
  return new CatalogMergeCandidateRekeyRefusal(
    "reviewed-candidate-rekeyed",
    candidateId,
    status,
    `Catalog Merge Candidate ${candidateId} (${status}) carries review state, and this import re-keys its Source Observations into ${receivers.join(", ")}, which would leave it stale after re-keying. A supported review transition is needed before this import can continue; import failed closed.`,
  );
}

/**
 * A candidate that would gain Source Observations another candidate holds (from a split, a
 * supersede or a shrinking candidate) must not carry review work: a refresh would silently replace
 * a deferral or a reviewer's edit. Review state is read from the stream history, so a later
 * refresh that cleared the status reason cannot hide it. Refuses, naming the receiver, before any write.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12660
 */
async function refuseTransfersIntoReviewedCandidates(
  input: Readonly<{
    batch: CatalogMergeCandidateMatchBatch;
    loaded: LoadedCandidateStates;
    preservedIds: ReadonlySet<string>;
    readHistory: (candidateId: string) => Promise<readonly StoredEvent[]>;
    signal?: AbortSignal | undefined;
  }>,
): Promise<void> {
  const holderByMember = new Map<string, string>();
  for (const { state } of input.loaded.values()) {
    for (const member of state.id === null ? [] : (state.snapshot?.membership ?? [])) {
      holderByMember.set(member.observationId, state.id!);
    }
  }
  for (const candidate of input.batch.candidates) {
    input.signal?.throwIfAborted();
    const receiver = input.loaded.get(candidate.candidateId)?.state;
    if (!receiver?.id || receiver.snapshot === null || input.preservedIds.has(receiver.id)) {
      continue;
    }
    const held = new Set(receiver.snapshot.membership.map((member) => member.observationId));
    const received = candidate.snapshot.membership.filter((member) => {
      const holder = holderByMember.get(member.observationId);
      return !held.has(member.observationId) && holder !== undefined && holder !== receiver.id;
    });
    if (
      received.length === 0 ||
      !(await receiverCarriesReviewState({ ...receiver, id: receiver.id }, input.readHistory))
    ) {
      continue;
    }
    const observationIds = received.map((member) => member.observationId).sort();
    const sources = [...new Set(observationIds.map((id) => holderByMember.get(id)!))].sort();
    throw new CatalogMergeCandidateRekeyRefusal(
      "rekeyed-into-reviewed-candidate",
      receiver.id,
      receiver.status,
      `Catalog Merge Candidate ${receiver.id} (${receiver.status}) carries review state, and this import would move Source Observations ${observationIds.join(", ")} into it from ${sources.join(", ")}. A supported review transition is needed before this import can continue; import failed closed.`,
    );
  }
}

/**
 * Candidates that release a Source Observation to another candidate, and the candidates receiving
 * it. Their writes must commit together so no observation is ever held by two candidates.
 */
function membershipTransferCandidateIds(
  batch: CatalogMergeCandidateMatchBatch,
  loaded: LoadedCandidateStates,
): ReadonlySet<string> {
  const ownerByMember = new Map(
    batch.candidates.flatMap((candidate) =>
      candidate.snapshot.membership.map((member) => [member.observationId, candidate.candidateId] as const),
    ),
  );
  const ids = new Set<string>();
  for (const { state } of loaded.values()) {
    for (const member of state.id === null ? [] : (state.snapshot?.membership ?? [])) {
      const owner = ownerByMember.get(member.observationId);
      if (owner !== undefined && owner !== state.id) {
        ids.add(state.id!);
        ids.add(owner);
      }
    }
  }
  return ids;
}

// A refresh whose only effect would be new import timestamps.
function isUnchangedRefresh(state: CatalogMergeCandidateState, events: readonly CatalogMergeCandidateEvent[]): boolean {
  const next = applyEvents(state, evolveCatalogMergeCandidate, events);
  return isDeepStrictEqual(withoutImportTimestamps(next), withoutImportTimestamps(state));
}

function withoutImportTimestamps(state: CatalogMergeCandidateState): unknown {
  return JSON.parse(
    JSON.stringify({
      ...state,
      updatedAt: null,
      snapshot: state.snapshot && {
        ...state.snapshot,
        membership: state.snapshot.membership.map(({ addedAt: _addedAt, ...member }) => member),
      },
    }),
  );
}

/**
 * Review state of a candidate about to receive Source Observations. An empty stale candidate whose
 * history is only import events and ends in a supersede was released by an earlier split, not by a
 * reviewer, so a later import that regenerates its identity may revive it. Any reviewer event in its
 * history still counts as review state.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12660
 */
async function receiverCarriesReviewState(
  state: CatalogMergeCandidateState & { id: string },
  readHistory: (candidateId: string) => Promise<readonly StoredEvent[]>,
): Promise<boolean> {
  if (state.status !== "stale" || state.promotionPlan !== null || (state.snapshot?.membership.length ?? 0) > 0) {
    return carriesReviewState(state, readHistory);
  }
  const history = await readHistory(state.id);
  return !(
    history.length > 0 &&
    history.every((event) => IMPORT_CANDIDATE_EVENT_TYPES.has(event.eventType)) &&
    history.at(-1)!.eventType === "catalog.merge-candidate.superseded"
  );
}

/**
 * TCGdex can state another finish for a card it already described: the printed one, once it is known.
 * Its candidate would then get a new identity, which a reviewed one cannot take. The reviewed candidate
 * keeps its decision, the import reports it like any other changed record, and promoting it again
 * corrects the Catalog Item. The rest of the set goes on.
 */
async function heldReviewedFinishes(
  loaded: LoadedCandidateStates,
  scopeIds: ReadonlySet<string>,
  rows: ReadonlyMap<string, SourceObservationListRow>,
  readHistory: (candidateId: string) => Promise<readonly StoredEvent[]>,
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, HeldFinish>> {
  const held = new Map<string, HeldFinish>();
  for (const { state } of loaded.values()) {
    const { id, snapshot } = state;
    if (id === null || !snapshot || !scopeIds.has(snapshot.identity.scopeRecordId)) continue;
    const restated = snapshot.membership.filter(({ observationId, providerKey }) => {
      const row = rows.get(observationId);
      return providerKey === "tcgdex" && row !== undefined && restatesFinish(snapshot.identity, row.normalized);
    });
    if (restated.length === 0) continue;
    signal?.throwIfAborted();
    if (!(await carriesReviewState({ ...state, id }, readHistory))) continue;
    const memberIds = new Set(snapshot.membership.map(({ observationId }) => observationId));
    for (const { observationId } of restated)
      held.set(observationId, { candidateId: id, variantKey: snapshot.identity.variantKey, memberIds });
  }
  return held;
}

async function carriesReviewState(
  state: CatalogMergeCandidateState & { id: string },
  readHistory: (candidateId: string) => Promise<readonly StoredEvent[]>,
): Promise<boolean> {
  if ((state.status !== "ready" && state.status !== "has-conflicts") || state.promotionPlan !== null) {
    return true;
  }
  // A refresh clears the status reason an edit or split left, so only the history can show review work.
  const history = await readHistory(state.id);
  return history.length === 0 || history.some((event) => !IMPORT_CANDIDATE_EVENT_TYPES.has(event.eventType));
}

// The same provider records, so a reviewed decision still describes them.
function sameSourceObservations(
  reviewed: CatalogMergeCandidateReviewSnapshot,
  incoming: CatalogMergeCandidateReviewSnapshot,
): boolean {
  if (reviewed.membership.length !== incoming.membership.length) {
    return false;
  }
  const priorMembers = new Map(reviewed.membership.map((member) => [member.observationId, member]));
  return incoming.membership.every((member) => {
    const prior = priorMembers.get(member.observationId);
    return (
      prior !== undefined &&
      prior.providerKey === member.providerKey &&
      prior.externalKey === member.externalKey &&
      prior.sourceRecordHash === member.sourceRecordHash
    );
  });
}

function assertUniqueCandidateIds(candidates: readonly Readonly<{ candidateId: string }>[]): void {
  const seen = new Set<string>();
  for (const { candidateId } of candidates) {
    if (seen.has(candidateId)) {
      throw new CatalogMergeCandidateRekeyRefusal(
        "rekeyed-identity-collision",
        candidateId,
        null,
        `Catalog Merge Candidate ${candidateId} would receive two identities in one import; a supported review transition is needed; import failed closed.`,
      );
    }
    seen.add(candidateId);
  }
}

function sameCandidateSourceMembership(
  existing: CatalogMergeCandidateReviewSnapshot,
  incoming: CatalogMergeCandidateReviewSnapshot,
): boolean {
  if (
    !isDeepStrictEqual(existing.identity, incoming.identity) ||
    existing.membership.length !== incoming.membership.length
  ) {
    return false;
  }
  const priorMembers = new Map(existing.membership.map((member) => [member.observationId, member]));
  return incoming.membership.every((member) => {
    const prior = priorMembers.get(member.observationId);
    return (
      prior !== undefined &&
      prior.syncRunId === member.syncRunId &&
      prior.providerKey === member.providerKey &&
      prior.externalKey === member.externalKey &&
      prior.sourceRecordHash === member.sourceRecordHash &&
      prior.sourceProfileKey === member.sourceProfileKey &&
      prior.sourceProfileVersion === member.sourceProfileVersion &&
      prior.sourceMappingFingerprint === member.sourceMappingFingerprint
    );
  });
}

/**
 * Whether an import replays a reviewed candidate's own members: the same identity, and every incoming
 * member is a reviewed member with the same provider record and profile. "changed-evidence"
 * means a member's mapped evidence differs from the revision the reviewer saw. Null is not a replay.
 */
async function terminalProviderReplay(
  readEvidence: ReviewedEvidenceReader,
  reviewed: CatalogMergeCandidateReviewSnapshot,
  incoming: CatalogMergeCandidateReviewSnapshot,
  rows: ReadonlyMap<string, SourceObservationListRow>,
): Promise<"unchanged" | "changed-evidence" | null> {
  if (reviewed.identityFingerprint !== incoming.identityFingerprint) {
    return null;
  }
  let changed = false;
  const reviewedMembers = new Map(reviewed.membership.map((member) => [member.observationId, member]));
  // A provider's child import replays only its own members, so other providers' reviewed members may be
  // absent. A reviewed member from a provider this import did replay must still be present: dropping it
  // changes membership, which needs a review transition.
  const incomingIds = new Set(incoming.membership.map((member) => member.observationId));
  const incomingProviders = new Set(incoming.membership.map((member) => member.providerKey));
  if (
    reviewed.membership.some(
      (member) => incomingProviders.has(member.providerKey) && !incomingIds.has(member.observationId),
    )
  ) {
    return null;
  }
  for (const member of incoming.membership) {
    const prior = reviewedMembers.get(member.observationId);
    const row = rows.get(member.observationId);
    if (
      !prior ||
      !row ||
      prior.providerKey !== member.providerKey ||
      prior.externalKey !== member.externalKey ||
      prior.sourceProfileKey !== member.sourceProfileKey ||
      prior.sourceProfileVersion !== member.sourceProfileVersion
    ) {
      return null;
    }

    // The hash can include transport metadata and omit mapped evidence, and a corrected mapping
    // changes its fingerprint for every record. Compare the normalized input instead.
    const reviewedEvidence = await readEvidence(prior);
    if (!reviewedEvidence) {
      return null;
    }
    if (reviewedEvidence.some((normalized) => !isDeepStrictEqual(normalized, row.normalized))) {
      changed = true;
    }
  }
  return changed ? "changed-evidence" : "unchanged";
}

type ItemReferences = Pick<ReviewedCatalogItemReferenceRefresh, "references" | "expectedVersion">;

/**
 * A TCGdex card's marketplace products belong to the finish its record states. The Item can have another
 * one: until it is promoted again, or for good when a person chose it. Then the products are not its own.
 *
 * Correcting an Item's finish unlinks the products of the old one, so once the Item was corrected every
 * product of its card counts, not only those the reviewer never saw. One that a person unlinked stays off.
 */
async function referencesInItemFinish(
  input: Readonly<{
    eventStore: CompleteStreamReader;
    state: CatalogMergeCandidateState;
    incoming: CatalogMergeCandidateReviewSnapshot;
    rows: ReadonlyMap<string, SourceObservationListRow>;
    holdsFinish: boolean;
    additive: ItemReferences["references"];
  }>,
): Promise<ItemReferences> {
  const { state, incoming, holdsFinish, additive } = input;
  const cards = incoming.membership.flatMap(({ observationId, providerKey }) => {
    const normalized = input.rows.get(observationId)?.normalized;
    return providerKey === "tcgdex" && normalized?.kind === "pokemon-card" ? [normalized] : [];
  });
  if (cards.length === 0) return { references: additive };
  if (incoming.proposedExternalCatalogItemReferences.length === 0) return { references: [] };
  const catalogItemId = state.promotionApplication?.catalogItemId ?? null;
  if (!catalogItemId) return { references: holdsFinish ? [] : additive };

  const history = await readCompleteStream(input.eventStore, { streamId: `catalog.item-${catalogItemId}` });
  const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
  const item = history.map(codec.decode).reduce(evolveCatalogItem, initialCatalogItemState);
  const planned = state.promotionPlan?.catalogMapping.fields;
  const fieldId = (Array.isArray(planned) ? (planned as readonly JsonObject[]) : []).find(
    ({ fieldPath }) => fieldPath === "catalogItem.cardVariant",
  )?.fieldId;
  // An older plan does not name the field, but no other field holds a finish.
  const agreeing = cards.filter(({ cardVariantLabel }) =>
    item.fieldValues.some(
      (held) => (fieldId === undefined || held.fieldId === fieldId) && held.value === cardVariantLabel.trim(),
    ),
  );
  const isOurs = ({ metadata }: StoredEvent) => metadata[correctionMetadataKey] === state.id;
  const corrected = history.some(
    (event) =>
      event.eventType === "catalog.catalog-item.field-value-set" &&
      (event.payload as JsonObject).fieldId === fieldId &&
      isOurs(event),
  );
  const key = ({ providerKey, externalKey }: Readonly<{ providerKey: string; externalKey: string }>) =>
    JSON.stringify([providerKey.trim().toLowerCase(), externalKey.trim().toLowerCase()]);
  const settled = new Set(item.externalCatalogItemReferences.map(key));
  for (const event of history) {
    if (event.eventType !== "catalog.catalog-item.external-catalog-item-reference-unlinked") continue;
    const unlinked = key(event.payload as Parameters<typeof key>[0]);
    if (item.externalCatalogItemReferences.some((reference) => key(reference) === unlinked)) continue;
    if (isOurs(event)) settled.delete(unlinked);
    else settled.add(unlinked);
  }
  const candidates =
    holdsFinish || corrected
      ? incoming.proposedExternalCatalogItemReferences.filter((reference) => !settled.has(key(reference)))
      : additive;
  // Another provider's record of a held card is still of the reviewed finish, so only the card's own count.
  const own = new Set(agreeing.flatMap((card) => (card.externalCatalogItemReferences ?? []).map(key)));
  const references = holdsFinish
    ? candidates.filter((reference) => own.has(key(reference)))
    : agreeing.length === cards.length
      ? candidates
      : [];
  return { references, expectedVersion: history.at(-1)?.streamVersion ?? 0 };
}

async function additiveExternalCatalogItemReferences(
  readEvidence: ReviewedEvidenceReader,
  reviewed: CatalogMergeCandidateReviewSnapshot,
  incoming: CatalogMergeCandidateReviewSnapshot,
): Promise<readonly Readonly<{ providerKey: string; externalKey: string }>[]> {
  const key = (reference: Readonly<{ providerKey: string; externalKey: string }>) =>
    `${reference.providerKey.trim().toLowerCase()}:${reference.externalKey.trim().toLowerCase()}`;
  const reviewedEvidence: unknown[] = [];
  for (const member of reviewed.membership) {
    reviewedEvidence.push(...((await readEvidence(member)) ?? []));
  }
  const reviewedEvidenceKeys = new Set(
    reviewedEvidence
      .flatMap((normalized) => {
        if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) return [];
        const references = (normalized as { externalCatalogItemReferences?: unknown }).externalCatalogItemReferences;
        return Array.isArray(references) ? references : [];
      })
      .flatMap((reference) => {
        if (!reference || typeof reference !== "object" || Array.isArray(reference)) return [];
        const providerKey = (reference as { providerKey?: unknown }).providerKey;
        const externalKey = (reference as { externalKey?: unknown }).externalKey;
        return typeof providerKey === "string" && typeof externalKey === "string" ? [{ providerKey, externalKey }] : [];
      })
      .map(key),
  );
  const reviewedKeys = new Set([...reviewed.proposedExternalCatalogItemReferences.map(key), ...reviewedEvidenceKeys]);
  const incomingKeys = new Set(incoming.proposedExternalCatalogItemReferences.map(key));
  if ([...reviewedKeys].some((referenceKey) => !incomingKeys.has(referenceKey))) {
    return [];
  }
  return incoming.proposedExternalCatalogItemReferences.filter((reference) => !reviewedKeys.has(key(reference)));
}

/**
 * Whether newer provider evidence for a reviewed candidate's members only adds mapped values the
 * reviewed revisions lacked (a YGOPRODeck print code becoming the collector number). The source
 * hash cannot show this: it can omit mapped evidence, so every value the reviewer saw is compared.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12660
 */
async function keepsReviewedProviderEvidence(
  eventStore: CompleteStreamReader,
  reviewed: CatalogMergeCandidateReviewSnapshot,
  rows: ReadonlyMap<string, SourceObservationListRow>,
): Promise<boolean> {
  for (const prior of reviewed.membership) {
    const row = rows.get(prior.observationId);
    if (!row || row.source_record_hash !== prior.sourceRecordHash) {
      return false;
    }
    const reviewedEvidence = await reviewedNormalizedEvidence(eventStore, prior);
    if (!reviewedEvidence || reviewedEvidence.some((normalized) => !onlyAddsEvidence(normalized, row.normalized))) {
      return false;
    }
  }
  return true;
}

type ReviewedEvidenceReader = (
  member: CatalogMergeCandidateReviewSnapshot["membership"][number],
) => Promise<readonly unknown[] | null>;

// Reads each member of one candidate once, however many of its checks ask.
function reviewedEvidenceReader(eventStore: CompleteStreamReader): ReviewedEvidenceReader {
  const reads = new Map<string, ReturnType<ReviewedEvidenceReader>>();
  return (member) => {
    const read = reads.get(member.observationId) ?? reviewedNormalizedEvidence(eventStore, member);
    reads.set(member.observationId, read);
    return read;
  };
}

// The normalized evidence of the revisions a reviewed member recorded, or null when unprovable.
async function reviewedNormalizedEvidence(
  eventStore: CompleteStreamReader,
  prior: CatalogMergeCandidateReviewSnapshot["membership"][number],
): Promise<readonly unknown[] | null> {
  try {
    const history = await readCompleteStream(eventStore, {
      streamId: sourceObservationStreamId(prior.observationId),
      omitPayloadOf: SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
    });
    if (history.length === 0) return null;
    const { revisions } = foldPromotionTargetSource(prior.observationId, history);
    const reviewedRevisions = revisions.filter(
      (revision) =>
        revision.providerKey === prior.providerKey &&
        revision.externalKey === prior.externalKey &&
        revision.sourceRecordHash === prior.sourceRecordHash &&
        revision.sourceProfileKey === prior.sourceProfileKey &&
        revision.sourceProfileVersion === prior.sourceProfileVersion &&
        revision.sourceMappingFingerprint === prior.sourceMappingFingerprint &&
        revision.syncRunId === prior.syncRunId &&
        // Projected timestamps can include three trailing zero microsecond digits.
        revision.observedAt?.replace(/(\.\d{3})000Z$/, "$1Z") === prior.observedAt.replace(/(\.\d{3})000Z$/, "$1Z"),
    );
    if (reviewedRevisions.length === 0 || reviewedRevisions.some((revision) => !revision.normalized)) {
      return null;
    }
    return reviewedRevisions.map((revision) => revision.normalized);
  } catch {
    // An unreadable or invalid history cannot authorize skipping a review guard.
    return null;
  }
}

// Every value present in the reviewed evidence is unchanged; the newer evidence may only add keys.
function onlyAddsEvidence(reviewed: unknown, next: unknown): boolean {
  if (reviewed === null || typeof reviewed !== "object" || Array.isArray(reviewed)) {
    return isDeepStrictEqual(reviewed, next);
  }
  if (next === null || typeof next !== "object" || Array.isArray(next)) {
    return false;
  }
  const nextRecord = next as Readonly<Record<string, unknown>>;
  return Object.entries(reviewed).every(
    ([key, value]) =>
      value === undefined || (Object.hasOwn(nextRecord, key) && onlyAddsEvidence(value, nextRecord[key])),
  );
}

function uniqueTrimmedIds(values: readonly string[]): readonly string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

function staleCandidateError(): CatalogMergeCandidateReviewCommandError {
  return new CatalogMergeCandidateReviewCommandError(
    "stale_merge_candidate",
    "The Catalog Merge Candidate changed after it was read; read it again before acting on it.",
  );
}

function splitRefusal(
  blocker: CatalogMergeCandidateSplitBlocker | "split-selection-invalid",
): CatalogMergeCandidateReviewCommandError {
  switch (blocker) {
    case "split-selection-invalid":
      return new CatalogMergeCandidateReviewCommandError(
        "split_selection_invalid",
        "A split names one or more of the candidate's own Source Observations.",
      );
    case "split-requires-two-members":
      return new CatalogMergeCandidateReviewCommandError(
        "split_requires_two_members",
        "A split must leave at least one Source Observation on the candidate.",
      );
    case "split-requires-separable-reference-provenance":
      return new CatalogMergeCandidateReviewCommandError(
        "split_requires_separable_reference_provenance",
        "Each side of a split needs an external reference of its own.",
      );
  }
}

function isConcurrencyConflict(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "concurrency_conflict";
}
