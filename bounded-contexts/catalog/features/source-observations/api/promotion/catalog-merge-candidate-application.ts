import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import type { CatalogRuntimeDeps } from "../../../../support/authoring-support/runtime-support";
import { localizedTextMapFromString, type LocalizedTextMap } from "../../../../support/runtime-support/common";
import type { CatalogItemId, FieldId, ReferenceRecordId } from "../../../../ids";
import {
  productAssetSetCompatibilityImageUrls,
  type ProductAssetSet,
} from "../../../../support/runtime-support/product-assets";
import type { ReferenceDataServices } from "../../../reference-data/api/runtime";
import {
  decideCatalogItem,
  evolveCatalogItem,
  initialCatalogItemState,
  type CatalogItemCommand,
  type CatalogItemEvent,
  type CatalogItemState,
} from "../../../catalog-items/domain/domain";
import {
  catalogItemOwnDisplayIdentity,
  resolveCatalogItemDisplayIdentity,
} from "../../../catalog-items/read-model/display-identity";
import {
  SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
  type SourceObservationPokemonCardNormalized,
  type SourceObservationState,
  type SourceObservationYugiohCardPrintNormalized,
} from "../../domain/domain";
import {
  decideCatalogMergeCandidate,
  evolveCatalogMergeCandidate,
  initialCatalogMergeCandidateState,
  normalizeConflictResolutionValues,
  snapshotWithConflictResolutions,
  type CatalogMergeCandidateCommand,
  type CatalogMergeCandidateConflictResolution,
  type CatalogMergeCandidateEvent,
  type CatalogMergeCandidateFieldProvenance,
  type CatalogMergeCandidatePromotionApplication,
  type CatalogMergeCandidatePromotionAppliedEvent,
  type CatalogMergeCandidatePromotionPlan,
  type CatalogMergeCandidatePromotionPlannedEvent,
  type CatalogMergeCandidateReviewSnapshot,
  type CatalogMergeCandidateState,
} from "../../domain/catalog-merge-candidate";
import {
  CatalogIntegrationRolloutControlError,
  assertCatalogIntegrationProfileUnitAllowed,
  type CatalogIntegrationRolloutControlPolicy,
} from "../governance/catalog-integration-rollout-controls";
import type { CatalogProviderIntegrationProfileVersionRecord } from "../provider-integration-profiles";
import { BoundedHttpObjectError, type BoundedHttpObjectErrorCode } from "../providers/bounded-http-object";
import { unknownFinishVariantKey } from "../providers/tcgdex/card-corrections";
import { englishSetIdsOf } from "../providers/tcgdex/english-print-rarity";
import { magicCardFinishes, magicNonfoilLabel, type MagicCardFinish } from "../providers/magic-finishes";
import { isKnownPictureUrl } from "../providers/picture-hosts";
import { isUnnamedTcgdexPicture, mayBeUnnamedTcgdexPicture } from "../providers/tcgdex/card-corrections";
import { isPrintPicture } from "../providers/tcgdex/print-pictures";
import { createCatalogProviderIntegrationProfileVersionStore } from "../providers/provider-integration-profile-store";
import {
  catalogProviderProfileVersionsCompete,
  getCatalogProviderIntegrationProfileVersion,
} from "../providers/registry";
import {
  CatalogAssetStorageError,
  executeCatalogItemPromotionCommands,
  loadCatalogItemPromotionProfile,
  normalizePromotionProductAssetSet,
  promotionReferenceFieldKey,
  remakePromotedPicture,
  requireCatalogItemPromotionObservation,
} from "../source-observation-promotion-execution";
import {
  approvedPromotionImageUrls,
  canSupplyCatalogOwnedPromotionImage,
  extractApprovedLorcanaImageEvidence,
  isCatalogOwnedPromotionImageKind,
  isMadeFrom,
  predatesCardShape,
  productAssetShape,
  type ProductAssetShape,
} from "../seeding/product-asset-normalization";
import {
  resolvePromotionReferenceHierarchy,
  type CatalogItemPromotableSourceObservationNormalized,
} from "../source-observation-promotion-reference-hierarchy";
import type {
  CatalogMergeCandidateBulkUnitResult,
  CatalogProviderIntegrationProfileVersionReader,
} from "../source-observation-runtime-contracts";
import {
  catalogMergeCandidateReviewActor,
  catalogMergeCandidateStreamId,
  sourceObservationStreamId,
} from "../source-observation-stream-identity";
import {
  candidateIdentityFor,
  extractMergeCandidateFieldValue,
  catalogMergeCandidateFingerprint,
  catalogMergeCandidateIdForFingerprint,
  identifiesSameProduct,
  restatesFinish,
  mergeCandidateFieldValuesEqual,
} from "./catalog-merge-candidate-matcher";
import {
  displayIdentityFailureCode,
  type CatalogMergeCandidateApplicationDiagnosticCode,
  type CatalogMergeCandidatePromotionApplicationRefusal,
  type CatalogMergeCandidatePromotionPlanBlock,
} from "./catalog-merge-candidate-promotion-diagnostics";
import {
  planCatalogMergeCandidatePromotionCommands,
  type CatalogMergeCandidatePromotionAssetPlan,
  type CatalogMergeCandidatePromotionCatalogMapping,
  type CatalogMergeCandidatePromotionFieldMapping,
} from "./catalog-merge-candidate-promotion-planner";
import {
  DISPLAY_IDENTITY_UNRESOLVABLE_CODE,
  composeProposedDisplayIdentityItem,
  type CatalogPromotionDisplayIdentityFailureEvidence,
} from "./promotion-display-identity";
import { operatorRemovedAddress, showsOperatorPicture } from "./operator-picture";
import { pictureNoteCommand, plannedPictureNote } from "./picture-note";
import { publishPokemonEnglishName, statesPokemonSpecies } from "./pokemon-english-name-publication";
import { guardPromotionMaterial, readPromotionMaterial } from "./promotion-material-guards";
import { CatalogPromotionReferenceTargetUnresolvedError } from "./provider-reference-hierarchy-provisioner";
import {
  foldPromotionTargetSource,
  locatedPromotionSourceTargets,
  readPromotionTargetSourcePayload,
  type PromotionTargetDiscovery,
} from "./promotion-target-discovery";
import type {
  PromotionTargetAuthority,
  PromotionTargetPlan,
  PromotionTargetSession,
} from "./promotion-target-exclusion";
import {
  promotionTargetKeyIdentity,
  sourceObservationTargetId,
  type PromotionTargetKey,
} from "./promotion-target-identity";
import type { CatalogProviderPromotionResolvedCatalogMapping } from "./provider-promotion-command-planner";
import {
  resolveCatalogProviderDuplicatePrevention,
  type CatalogProviderDuplicatePreventionResult,
} from "./provider-duplicate-prevention-resolver";
import { promotionImageFallbackCommand } from "./promotion-image-fallback";
import { findEnglishPrintRarity } from "./english-print-rarity-source";
import { unreadableScryfallName } from "./provider-source-observation-normalizer";
import { promotionCurrentItem } from "./source-observation-target-exclusion";

/**
 * A duplicate-prevention review with no concrete Catalog Item is advisory
 * bridge evidence, not an ambiguous target. Concrete candidates remain a
 * fail-closed plan block; empty review-only evidence must not turn a sole
 * item-producing member into a duplicate.
 */
export function shouldBlockDuplicatePrevention(result: CatalogProviderDuplicatePreventionResult): boolean {
  return (
    result.status === "blocked" ||
    (result.status === "review-only" && (result.candidateCatalogItemIds?.length ?? 0) > 0)
  );
}

export type CatalogMergeCandidateApplicationPorts = Readonly<{
  deps: CatalogRuntimeDeps;
  referenceData: ReferenceDataServices;
  profileVersions: CatalogProviderIntegrationProfileVersionReader;
  rolloutControlPolicy: Pick<CatalogIntegrationRolloutControlPolicy, "assertAllowed">;
  applyCandidateCommandAtVersion: (input: {
    candidateId: string;
    command: CatalogMergeCandidateCommand;
    expectedVersion: number;
    context: EventStoreContext;
  }) => Promise<CatalogMergeCandidateState>;
}>;

/**
 * A visible refusal of one candidate's application. `promotion-plan-blocked:*`
 * codes are preflight blocks with no Catalog Item writes; `promotion-application-*`
 * codes refuse a retained plan or target without retargeting or completing it.
 */
export class CatalogMergeCandidateApplicationError extends Error {
  readonly code: CatalogMergeCandidateApplicationDiagnosticCode;
  readonly displayIdentity?: CatalogPromotionDisplayIdentityFailureEvidence;

  constructor(
    code: CatalogMergeCandidateApplicationDiagnosticCode,
    detail?: string,
    displayIdentity?: CatalogPromotionDisplayIdentityFailureEvidence,
    options?: ErrorOptions,
  ) {
    super(detail ? `${code}: ${detail}` : code, options);
    this.name = "CatalogMergeCandidateApplicationError";
    this.code = code;
    if (displayIdentity !== undefined) this.displayIdentity = displayIdentity;
  }
}

const blocked = (code: CatalogMergeCandidatePromotionPlanBlock, detail?: string) =>
  new CatalogMergeCandidateApplicationError(`promotion-plan-blocked:${code}`, detail);
const refused = (code: CatalogMergeCandidatePromotionApplicationRefusal, detail?: string) =>
  new CatalogMergeCandidateApplicationError(`promotion-application-${code}`, detail);

export function catalogMergeCandidateTargetId(candidateId: string): string {
  return `cat_candidate_${createHash("sha256").update(candidateId).digest("hex")}`;
}

type LoadedCandidate = Readonly<{
  state: CatalogMergeCandidateState;
  version: number;
  approvalVersion: number | null;
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[];
}>;

type ApplicationUnit = Readonly<{
  candidateId: string;
  jobId: string;
  unitId: string;
  approvalReason: string;
  context: EventStoreContext;
}>;

/** An approved member whose own reviewed unit promotes Catalog Items, with its active promotion profile. */
type ItemAuthor = Readonly<{
  revision: SourceObservationState;
  normalized: CatalogItemPromotableSourceObservationNormalized | SourceObservationYugiohCardPrintNormalized;
  version: CatalogProviderIntegrationProfileVersionRecord;
}>;

type NormalizedRecord = Readonly<{ normalized: SourceObservationState["normalized"] }>;

type ResolvedMember = ItemAuthor &
  Readonly<{
    mapping: CatalogProviderPromotionResolvedCatalogMapping;
  }>;

/**
 * Apply one approved (or ready-then-approved) candidate inside a version-1
 * scope promotion unit. Every decision folds the complete candidate, member and
 * target streams; projections only ever nominate reuse candidates.
 *
 * - applied: the initiating unit recovers its promoted result; later units may
 *   fill a missing picture, card back or card variant on the bound Item, cut the corners of a
 *   card picture made before Catalog did, carry over a fact its provider has since corrected,
 *   replace a printed name nobody can read, or point it at its scope's Set, without replaying promotion.
 * - every promoting or later unit also fills a Japanese Pokemon card's missing rarity and gives it the English
 *   name its record settles, once. See `completeJapaneseCard`.
 * - planned, not applied: an earlier release stored the plan on its own; resume it under the original target.
 * - no item-producing member: skip as reference-only before any write.
 * - ready: preflight, then approve, bind the plan, write the Item and complete in one append.
 * - approved without a plan: the same without the approval; this unit becomes the initiator.
 *
 * That one append keeps a candidate promotable. A stored plan names the exact Item history it was made for, so if
 * another writer changed the Item before the plan was carried out, the plan could never complete and the candidate
 * admits no second one. Now a changed stream stores nothing, and the next attempt plans on the Item as it is then.
 */
export async function applyCatalogMergeCandidatePromotion(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
): Promise<CatalogMergeCandidateBulkUnitResult> {
  const loaded = await loadCandidateApplication(ports.deps.eventStore, unit.candidateId);
  const { state } = loaded;
  if (state.id === null || state.snapshot === null) {
    return unappliedOutcome(unit.candidateId, "skipped-not-eligible", "Catalog Merge Candidate was not found.");
  }
  const { promotionApplication: application, promotionPlan: plan } = state;
  if (application) {
    if (application.jobId === unit.jobId && application.unitId === unit.unitId) {
      if (plan) await completeJapaneseCard(ports, unit, loaded.resolvedConflicts, state.snapshot, plan);
      return promotedOutcome(unit.candidateId, state.snapshot, application, plan?.assetPlan);
    }
    const backfill = plan
      ? await backfillAppliedCandidateItem(ports, unit, loaded, state.snapshot, plan).catch((error: unknown) => {
          if (isCandidateAssetReplayRefusal(error)) return null;
          throw error;
        })
      : null;
    const completed = plan && (await completeJapaneseCard(ports, unit, loaded.resolvedConflicts, state.snapshot, plan));
    return backfill?.changed || completed
      ? promotedOutcome(unit.candidateId, state.snapshot, application, backfill)
      : unappliedOutcome(
          unit.candidateId,
          "skipped-not-eligible",
          backfill?.diagnosticCode
            ? `Catalog Merge Candidate application is already complete; its picture could not be prepared: ${backfill.pictureFailure}.`
            : "Catalog Merge Candidate application is already complete.",
          backfill?.diagnosticCode,
        );
  }
  if (plan) {
    const resumed = await resumeBoundPlan(ports, unit, loaded, state.snapshot, plan);
    await completeJapaneseCard(ports, unit, loaded.resolvedConflicts, state.snapshot, plan);
    return resumed;
  }
  if (state.status !== "ready" && state.status !== "promoted") {
    return unappliedOutcome(unit.candidateId, "skipped-not-eligible", `Catalog Merge Candidate is ${state.status}.`);
  }

  const members = await resolveMemberRevisions(ports.deps.eventStore, state.snapshot, mayShowUnnamedPicture);
  const authors = await resolveItemAuthors(
    ports,
    members.map(({ approved }) => approved),
  );
  if (authors.length === 0) return referenceOnlyOutcome(unit.candidateId);
  const approvalVersion = state.status === "promoted" ? loaded.approvalVersion! : loaded.version + 1;
  const prepared = await prepareApplicationPlan(
    ports,
    unit,
    state.snapshot,
    authors,
    approvalVersion,
    loaded.resolvedConflicts,
  );
  const now = new Date().toISOString();
  const applied = promotionApplicationOf(prepared.plan);
  const commands: readonly CatalogMergeCandidateCommand[] = [
    ...(state.status === "ready"
      ? [
          {
            type: "PromoteCatalogMergeCandidate" as const,
            reason: unit.approvalReason,
            actor: catalogMergeCandidateReviewActor(unit.context),
            promotedAt: now,
          },
        ]
      : []),
    { type: "PlanCatalogMergeCandidatePromotion", plan: prepared.plan, plannedAt: now },
    { type: "RecordCatalogMergeCandidatePromotionApplied", application: applied, appliedAt: now },
  ];
  let candidate = state;
  const events = commands.flatMap((command) => {
    const decided = decideCatalogMergeCandidate(candidate, command);
    candidate = decided.reduce(evolveCatalogMergeCandidate, candidate);
    return decided;
  });
  await prepared.session.applyPlan(promotionTargetPlan(prepared.plan), unit.context, {
    streamId: catalogMergeCandidateStreamId(unit.candidateId),
    expectedVersion: loaded.version,
    events: events.map(createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>().encode),
    context: unit.context,
  });
  await completeJapaneseCard(ports, unit, loaded.resolvedConflicts, state.snapshot, prepared.plan);
  return promotedOutcome(unit.candidateId, state.snapshot, applied, prepared.plan.assetPlan);
}

function promotionApplicationOf(plan: CatalogMergeCandidatePromotionPlan): CatalogMergeCandidatePromotionApplication {
  const { approvalVersion, catalogItemId, mode, planFingerprint, jobId, unitId } = plan;
  return { approvalVersion, catalogItemId, appliedMode: mode, planFingerprint, jobId, unitId };
}

function promotionTargetPlan(plan: CatalogMergeCandidatePromotionPlan): PromotionTargetPlan {
  return {
    catalogItemId: plan.catalogItemId,
    mode: plan.mode,
    commands: planCommands(plan),
    planFingerprint: portPlanFingerprint(plan.planFingerprint),
  };
}

/**
 * Fold the complete candidate stream, trusting application checkpoints only as
 * the candidate decider admits them: one plan binding the one approval, at most
 * one completion of that plan, and nothing else once a plan is bound. Duplicate,
 * reordered, wrong-candidate or malformed checkpoints refuse before any caller
 * acts on them.
 */
export async function loadCandidateApplication(eventStore: EventStore, candidateId: string): Promise<LoadedCandidate> {
  const history = await readCompleteStream(eventStore, { streamId: catalogMergeCandidateStreamId(candidateId) });
  const codec = createPassthroughDomainEventCodec<CatalogMergeCandidateEvent>();
  let state = initialCatalogMergeCandidateState;
  let approvalVersion: number | null = null;
  let resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[] = [];
  for (const stored of history) {
    const event = codec.decode(stored);
    if (isApplicationCheckpoint(event)) requireAdmittedCheckpoint(state, candidateId, event);
    else if (state.promotionPlan) throw refused("conflicting-history", `${event.type} follows the bound plan`);
    state = evolveCatalogMergeCandidate(state, event);
    if (event.type === "catalog.merge-candidate.promoted") {
      if (approvalVersion !== null) throw refused("conflicting-history", "more than one approval is recorded");
      approvalVersion = stored.streamVersion;
      resolvedConflicts = event.data.audit.conflictResolutions;
    }
  }
  if (state.promotionPlan && state.promotionPlan.approvalVersion !== approvalVersion)
    throw refused("conflicting-history", "the application plan does not bind the recorded approval");
  return { state, version: history.at(-1)?.streamVersion ?? 0, approvalVersion, resolvedConflicts };
}

type ApplicationCheckpoint = CatalogMergeCandidatePromotionPlannedEvent | CatalogMergeCandidatePromotionAppliedEvent;

function isApplicationCheckpoint(event: CatalogMergeCandidateEvent): event is ApplicationCheckpoint {
  return (
    event.type === "catalog.merge-candidate.promotion-planned" ||
    event.type === "catalog.merge-candidate.promotion-applied"
  );
}

/**
 * A retained checkpoint counts only if the decider, given the state before it,
 * emits exactly that event, so replay reuses the same plan-shape, ordering,
 * single-binding and candidate checks as the command that wrote it.
 */
function requireAdmittedCheckpoint(
  state: CatalogMergeCandidateState,
  candidateId: string,
  checkpoint: ApplicationCheckpoint,
): void {
  let admitted: readonly CatalogMergeCandidateEvent[];
  try {
    admitted = decideCatalogMergeCandidate(state, checkpointCommand(checkpoint));
  } catch (error) {
    throw refused("conflicting-history", `${checkpoint.type} is not admitted: ${errorText(error)}`);
  }
  if (
    state.id !== candidateId ||
    admitted.length !== 1 ||
    !isDeepStrictEqual(jsonCopy(admitted[0]), jsonCopy(checkpoint))
  )
    throw refused("conflicting-history", `${checkpoint.type} is not the checkpoint its candidate admits`);
}

function checkpointCommand(checkpoint: ApplicationCheckpoint): CatalogMergeCandidateCommand {
  if (checkpoint.type === "catalog.merge-candidate.promotion-planned")
    return {
      type: "PlanCatalogMergeCandidatePromotion",
      plan: checkpoint.data.plan,
      plannedAt: checkpoint.data.plannedAt,
    };
  const { approvalVersion, catalogItemId, appliedMode, planFingerprint, jobId, unitId, appliedAt } = checkpoint.data;
  return {
    type: "RecordCatalogMergeCandidatePromotionApplied",
    application: { approvalVersion, catalogItemId, appliedMode, planFingerprint, jobId, unitId },
    appliedAt,
  };
}

/**
 * The member revisions that author the Catalog Item. A member is item-producing
 * only when the unit it was reviewed under (its own provider, profile key and
 * version in the membership tuple) promotes Catalog Items; every other member
 * supplies membership, provenance and references only. Candidate-wide
 * presence, another member's profile or an external reference never qualifies
 * a member. Empty means the candidate is reference-only.
 */
async function resolveItemAuthors(
  ports: CatalogMergeCandidateApplicationPorts,
  revisions: readonly SourceObservationState[],
): Promise<readonly ItemAuthor[]> {
  const authors: ItemAuthor[] = [];
  let referenceOnly = false;
  for (const revision of revisions) {
    const normalized = promotableNormalized(revision);
    if (!normalized) {
      if (await isReferenceOnlyMember(ports.profileVersions, revision)) referenceOnly = true;
      continue;
    }
    const version = await resolveMemberPromotionProfile(ports.profileVersions, revision, normalized);
    if (!version) {
      referenceOnly = true;
      continue;
    }
    assertCatalogIntegrationProfileUnitAllowed(ports.rolloutControlPolicy, "promotion", version);
    authors.push({ revision, normalized, version });
  }
  if (authors.length === 0 && !referenceOnly)
    throw blocked("no-promotable-member", "no approved member has a Catalog Item promotion mapping");
  return authors;
}

async function isReferenceOnlyMember(
  profileVersions: CatalogProviderIntegrationProfileVersionReader,
  revision: SourceObservationState,
): Promise<boolean> {
  const versions = await profileVersions.listProfileVersions(revision.providerKey);
  const reviewed = versions.filter(
    (version) =>
      sameKey(version.providerKey, revision.providerKey) &&
      sameKey(version.profileKey, revision.sourceProfileKey) &&
      version.profileVersion === revision.sourceProfileVersion,
  );
  const own = reviewed.length === 1 ? reviewed[0] : undefined;
  if (!own || own.profile.capabilities.includes("catalog-item-promotion")) return false;
  if (
    own.lifecycle === "deprecated" &&
    versions.some((version) => isActivePromotionProfile(version) && catalogProviderProfileVersionsCompete(version, own))
  ) {
    requirePinnedProfileEligible(versions, {
      providerKey: own.providerKey,
      profileKey: own.profileKey,
      profileVersion: own.profileVersion,
    });
  }
  return true;
}

/**
 * The active promotion profile for the member's own reviewed unit, or null when
 * that unit is registered without Catalog Item promotion. An item-producing
 * unit whose profile is unregistered, inactive, ambiguous or maps another kind
 * fails closed with its own code; nothing falls back to another unit.
 */
async function resolveMemberPromotionProfile(
  profileVersions: CatalogProviderIntegrationProfileVersionReader,
  revision: SourceObservationState,
  normalized: ItemAuthor["normalized"],
): Promise<CatalogProviderIntegrationProfileVersionRecord | null> {
  const unit = `${revision.providerKey}/${revision.sourceProfileKey}@${revision.sourceProfileVersion}`;
  const versions = await profileVersions.listProfileVersions(revision.providerKey);
  const reviewed = versions.filter(
    (version) =>
      sameKey(version.providerKey, revision.providerKey) &&
      sameKey(version.profileKey, revision.sourceProfileKey) &&
      version.profileVersion === revision.sourceProfileVersion,
  );
  if (reviewed.length === 0) throw blocked("promotion-profile-unavailable", `${unit} is not registered`);
  if (reviewed.length > 1) throw blocked("promotion-profile-ambiguous", `${unit} is registered more than once`);
  const own = reviewed[0]!;
  if (own.profile.normalizedObservationMapping.kind !== normalized.kind)
    throw blocked("promotion-profile-incompatible", `${unit} does not map '${normalized.kind}' observations`);
  // Authority comes from the reviewed version itself, never from an active successor: a member
  // reviewed under a reference-only version stays reference-only until it is re-observed and reviewed.
  if (!own.profile.capabilities.includes("catalog-item-promotion")) return null;

  const active = versions.filter(
    (version) => isActivePromotionProfile(version) && catalogProviderProfileVersionsCompete(version, own),
  );
  const version = active[0];
  if (!version) throw blocked("promotion-profile-inactive", `${unit} has no active Catalog Item promotion version`);
  if (active.length > 1) throw blocked("promotion-profile-ambiguous", `${unit} has more than one active version`);
  if (version.profile.normalizedObservationMapping.kind !== normalized.kind)
    throw blocked(
      "promotion-profile-incompatible",
      `${unit} is promoted by ${version.profileKey}@${version.profileVersion}, which does not map '${normalized.kind}'`,
    );
  return version;
}

/** The Catalog Item facts a promotion maps, in plan order; only the name is required. */
const promotionFacts = [
  {
    fieldPath: "catalogItem.name",
    fieldIdKey: "cardName",
    valueKind: "localized-text",
    factKey: "name",
    required: true,
  },
  {
    fieldPath: "catalogItem.collectorNumber",
    fieldIdKey: "cardNumber",
    valueKind: "raw",
    factKey: "collectorNumber",
    required: false,
  },
  { fieldPath: "catalogItem.rarity", fieldIdKey: "rarity", valueKind: "raw", factKey: "rarity", required: false },
  {
    fieldPath: "catalogItem.inkColor",
    fieldIdKey: "inkColor",
    valueKind: "raw",
    factKey: "inkColor",
    required: false,
  },
  {
    fieldPath: "catalogItem.productForm",
    fieldIdKey: "cardVariant",
    valueKind: "raw",
    factKey: "productForm",
    required: false,
  },
  {
    fieldPath: "catalogItem.cardVariant",
    fieldIdKey: "cardVariant",
    valueKind: "raw",
    factKey: "cardVariant",
    required: false,
  },
  {
    fieldPath: "catalogItem.releaseYear",
    fieldIdKey: "releaseYear",
    valueKind: "raw",
    factKey: "releaseYear",
    required: false,
  },
] as const;

/**
 * Keep only reviewed facts that an item-producing member (or an explicit
 * reviewer correction) authored. Required facts fail closed; optional facts
 * that exist only on reference members are omitted so they remain unset on the
 * Item rather than becoming reference-to-profile fallbacks.
 */
export function snapshotWithAuthoredFacts(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  authors: readonly ItemAuthor[],
): CatalogMergeCandidateReviewSnapshot {
  const facts = { ...snapshot.proposedCatalogItemFacts };
  let fieldProvenance = [...snapshot.fieldProvenance];
  for (const fact of promotionFacts) {
    const approved = approvedFact(snapshot.proposedCatalogItemFacts, fact.factKey);
    const carried = authors.some((author) => {
      const extracted = extractMergeCandidateFieldValue(fact.factKey, author, snapshot.identity);
      return (
        extracted !== null &&
        !extracted.fromFallback &&
        (approved === null || mergeCandidateFieldValuesEqual(extracted.value, approved))
      );
    });
    const manuallyCorrected = snapshot.fieldProvenance.some(
      (entry) =>
        entry.fieldPath === fact.fieldPath &&
        entry.confidence === "manual" &&
        mergeCandidateFieldValuesEqual(entry.value, approved),
    );
    if (carried || manuallyCorrected || (approved === null && !fact.required)) continue;
    if (fact.required) {
      throw blocked("promotion-facts-missing", `no item-producing member carries the approved ${fact.factKey}`);
    }
    delete facts[fact.factKey];
    fieldProvenance = fieldProvenance.filter((entry) => entry.fieldPath !== fact.fieldPath);
  }
  for (const [factKey, authored] of [
    ["inkColor", authoredInkColor],
    ["cardVariant", authoredCardVariant],
  ] as const) {
    const fact = authored(snapshot, authors, facts, fieldProvenance);
    if (!fact) continue;
    facts[factKey] = fact.value;
    fieldProvenance = [...fieldProvenance, ...fact.provenance];
  }
  return { ...snapshot, proposedCatalogItemFacts: facts, fieldProvenance };
}

/**
 * Ink color is required by the Lorcana display template, but the candidate
 * matcher does not project it, so a reviewed snapshot carries none unless a
 * reviewer set it. Promotion takes it from the item-producing members' own
 * reviewed card-print revisions. Prefer nonblank Scrydex ink, then consider
 * other authors only if no Scrydex author supplied ink. Disagreement within the
 * chosen group supplies nothing.
 */
const authoredInkColor: AuthoredFactReader = (snapshot, authors, facts, fieldProvenance) => {
  const authored = authors.flatMap((author) => {
    const value = author.normalized.kind === "lorcana-card-print" ? author.normalized.inkColor?.trim() : undefined;
    return value ? [{ author, value }] : [];
  });
  const scrydex = authored.filter(({ author }) => sameKey(author.version.providerKey, "scrydex"));
  return authoredFact(snapshot, scrydex.length > 0 ? scrydex : authored, facts, fieldProvenance, "inkColor");
};

/** The kinds whose printings or finishes are each their own Catalog Item. */
const cardVariantKinds: ReadonlySet<string> = new Set([
  "pokemon-card",
  "magic-card-print",
  "lorcana-card-print",
  "one-piece-card-print",
]);

/**
 * Each Pokemon printing (normal, holofoil, reverse foil), each Magic or
 * Lorcana finish and each One Piece printing (nonfoil, foil, alternate art) is
 * its own candidate and Catalog Item, but the matcher projects
 * only the variant's key into the identity. Without its label the Items of one card look
 * the same to buyers, and a seller's SKU cannot be matched to one of them.
 */
const authoredCardVariant: AuthoredFactReader = (snapshot, authors, facts, fieldProvenance) =>
  authoredFact(
    snapshot,
    authors.flatMap((author) => {
      const value = cardVariantLabel(author);
      return value ? [{ author, value }] : [];
    }),
    facts,
    fieldProvenance,
    "cardVariant",
  );

function cardVariantLabel({ normalized, revision }: ItemAuthor): string | undefined {
  if (normalized.kind === "pokemon-card") return normalized.cardVariantLabel.trim();
  if (normalized.kind === "lorcana-card-print" || normalized.kind === "one-piece-card-print")
    return normalized.cardVariantLabel?.trim();
  if (normalized.kind !== "magic-card-print") return undefined;
  // Revisions recorded before each finish had its own observation call every card "Standard", also a
  // foil-only one, so the finish is read from the card itself.
  const payload = revision.sourcePayload as {
    finish?: MagicCardFinish;
    card?: { finishes?: readonly string[] };
  } | null;
  return (payload?.finish ?? magicCardFinishes(payload?.card?.finishes)[0])?.variant ?? magicNonfoilLabel;
}

/** A Lorcana or One Piece profile's own `cardVariant` field is the card type. */
function cardVariantField(fieldIds: CatalogProviderPromotionResolvedCatalogMapping["fieldIds"]): FieldId {
  return fieldIds.finish ?? fieldIds.cardVariant;
}

type AuthoredFact = Readonly<{ value: string; provenance: readonly CatalogMergeCandidateFieldProvenance[] }>;
type AuthoredFactReader = (
  snapshot: CatalogMergeCandidateReviewSnapshot,
  authors: readonly ItemAuthor[],
  facts: JsonObject,
  fieldProvenance: readonly CatalogMergeCandidateFieldProvenance[],
) => AuthoredFact | null;

/**
 * The value the carrying members agree on. A key already in the snapshot
 * (including a reviewer's blank) or any provenance for the field wins.
 */
function authoredFact(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  carried: readonly Readonly<{ author: ItemAuthor; value: string }>[],
  facts: JsonObject,
  fieldProvenance: readonly CatalogMergeCandidateFieldProvenance[],
  factKey: "inkColor" | "cardVariant",
): AuthoredFact | null {
  const fieldPath = `catalogItem.${factKey}`;
  if (Object.hasOwn(facts, factKey)) return null;
  if (fieldProvenance.some((entry) => entry.fieldPath === fieldPath)) return null;
  const first = carried[0];
  if (!first || carried.some((entry) => entry.value !== first.value)) return null;
  return {
    value: first.value,
    provenance: carried.map(({ author, value }) =>
      authorProvenance(snapshot, author, fieldPath, value, carried.length),
    ),
  };
}

function authorProvenance(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  author: ItemAuthor,
  fieldPath: string,
  value: JsonValue,
  carriedCount: number,
): CatalogMergeCandidateFieldProvenance {
  const { revision } = author;
  const member = snapshot.membership.find(
    (entry) =>
      entry.providerKey === revision.providerKey &&
      entry.externalKey === revision.externalKey &&
      entry.sourceRecordHash === revision.sourceRecordHash,
  );
  return {
    fieldPath,
    value,
    observationId: member?.observationId ?? revision.id ?? "",
    providerKey: revision.providerKey,
    sourceProfileKey: revision.sourceProfileKey,
    sourceProfileVersion: revision.sourceProfileVersion,
    confidence: carriedCount === 1 ? "exact" : "high",
    evidence: {
      sourceField: fieldPath.replace(/^catalogItem\./, ""),
      sourceMappingFingerprint: revision.sourceMappingFingerprint,
    },
  };
}

function approvedFact(facts: JsonObject, factKey: string): JsonValue | null {
  const value = facts[factKey];
  if (typeof value === "string") return value.trim().length > 0 ? value : null;
  return value ?? null;
}

async function prepareApplicationPlan(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  authors: readonly ItemAuthor[],
  approvalVersion: number,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
): Promise<Readonly<{ plan: CatalogMergeCandidatePromotionPlan; session: PromotionTargetSession }>> {
  const { deps } = ports;
  const resolutionValues = normalizeConflictResolutionValues(resolvedConflicts);
  if (resolutionValues.status === "ambiguous")
    throw blocked("ambiguous-conflict-resolution", `${resolutionValues.fieldPath}: choose an explicit scalar value`);
  resolvedConflicts = resolutionValues.resolutions;
  const effectiveSnapshot = snapshotWithAuthoredFacts(
    snapshotWithConflictResolutions(snapshot, resolvedConflicts),
    authors,
  );
  const resolved: ResolvedMember[] = [];
  for (const author of authors)
    resolved.push({ ...author, mapping: await loadCatalogItemPromotionProfile(deps, author.version.profile) });
  const primary = resolved[0]!;
  if (
    resolved.some(
      (member) =>
        member.normalized.kind !== primary.normalized.kind || !isDeepStrictEqual(member.mapping, primary.mapping),
    )
  )
    throw blocked(
      "profile-disagreement",
      "approved members resolve different Catalog blueprints, categories or fields",
    );

  // Idempotent Reference Record provisioning may precede a later block; it never writes a Catalog Item.
  const references = [];
  for (const member of resolved) {
    references.push(
      await resolvePromotionReferenceHierarchy({
        deps,
        referenceData: ports.referenceData,
        profile: member.version.profile,
        normalized: member.normalized,
        scopeRecordId: snapshot.identity.scopeRecordId,
        context: unit.context,
      }),
    );
  }
  const reference = references[0]!;
  if (references.some((entry) => entry.targetReferenceRecordId !== reference.targetReferenceRecordId))
    throw blocked("reference-provenance-ambiguous", "approved members resolve different hierarchy Reference Records");
  const catalog = candidateCatalogMapping(primary, reference.targetReferenceRecordId);
  const referenceField = promotionReferenceFieldKey(primary.normalized.kind);

  // Projected duplicate evidence only nominates reuse candidates; discovery folds their streams.
  const reuseCandidates = new Set<string>(snapshot.matches.catalogItemId ? [snapshot.matches.catalogItemId] : []);
  const sharedReferences = await sharedMemberReferences(deps, resolved);
  for (const member of resolved) {
    const duplicate = await resolveCatalogProviderDuplicatePrevention({
      db: deps.db,
      profile: member.version.profile,
      providerKey: member.revision.providerKey,
      externalKey: member.revision.externalKey,
      normalized: withoutReferences(member.normalized, sharedReferences),
      catalog: primary.mapping,
      // The same record the plan writes, not one rebuilt from a display name.
      ...(referenceField
        ? {
            resolvedReference: {
              typeKey: referenceField,
              referenceRecordId: reference.targetReferenceRecordId,
            },
          }
        : {}),
    });
    if (shouldBlockDuplicatePrevention(duplicate)) {
      const candidateCatalogItemIds = "candidateCatalogItemIds" in duplicate ? duplicate.candidateCatalogItemIds : [];
      throw blocked("ambiguous-duplicate-candidates", candidateCatalogItemIds.join(", "));
    }
    if (duplicate.status === "matched") reuseCandidates.add(duplicate.catalogItemId);
  }

  const pinned = uniqueProfiles(resolved.map((member) => member.version));
  const session = await acquireCandidateTarget(ports, {
    candidateId: unit.candidateId,
    snapshot: effectiveSnapshot,
    boundTargetId: null,
    reuseCandidates: [...reuseCandidates],
    blueprintId: primary.mapping.blueprintId,
    validateAuthority: pinnedProfileAuthority(pinned),
    context: unit.context,
  });
  for (const member of resolved) {
    await guardPromotionMaterial({
      deps,
      session,
      profile: member.version.profile,
      mapping: primary.mapping,
      normalized: member.normalized,
      scopeRecordId: snapshot.identity.scopeRecordId,
      chosenReferenceRecordId: reference.targetReferenceRecordId,
    });
  }

  const targetId = session.targetId;
  const target = session.evidence.items.get(targetId)!;
  const baselineVersion = session.evidence.histories.get(`catalog.item-${targetId}`)?.at(-1)?.streamVersion ?? 0;
  const mode =
    target.id === null
      ? "create"
      : snapshot.promotionIntent === "link-existing-catalog-item"
        ? "link-existing"
        : "refresh";
  if (mode === "create" && snapshot.promotionIntent !== "create-catalog-item")
    throw blocked("missing-catalog-item-target", "the reviewed intent requires an existing Catalog Item");

  const isOperatorPicture = showsOperatorPicture(targetId, session.evidence);
  const assetPlan = isOperatorPicture
    ? null
    : await prepareCandidateAssets(deps, resolved, targetId as CatalogItemId, target);
  const planned = await planCatalogMergeCandidatePromotionCommands({
    db: deps.db,
    candidate: {
      candidateId: unit.candidateId,
      status: "promoted",
      snapshot: {
        ...effectiveSnapshot,
        // A candidate matched on its own set cannot see another set's card with the same id.
        proposedExternalCatalogItemReferences: effectiveSnapshot.proposedExternalCatalogItemReferences.filter(
          (reference) =>
            !session.evidence.shared.get(promotionTargetKeyIdentity({ level: "item", ...referenceKey(reference) }))
              ?.current,
        ),
        promotionIntent:
          mode === "create"
            ? "create-catalog-item"
            : mode === "refresh"
              ? "update-catalog-item"
              : "link-existing-catalog-item",
        matches: { ...snapshot.matches, catalogItemId: mode === "create" ? null : targetId },
      },
    },
    catalog,
    createCatalogItemId: mode === "create" ? (targetId as CatalogItemId) : null,
    assetPlan,
    pictureNote: plannedPictureNote(
      resolved.map(({ normalized }) => normalized),
      target,
      session.evidence.histories.get(`catalog.item-${targetId}`) ?? [],
      { planned: assetPlan?.productAssetSets?.[0] ?? null, isOperators: isOperatorPicture },
    ),
    resolvedConflicts,
    promoteAsDraft: false,
    currentItem: mode === "create" ? null : promotionCurrentItem(target),
  });
  if (planned.status === "blocked") {
    const first = planned.diagnostics[0];
    if (!first) throw new Error("Catalog Merge Candidate plan was blocked without a diagnostic.");
    const detail = planned.diagnostics.map((diagnostic) => diagnostic.diagnosticText).join(" ");
    if (first.code === DISPLAY_IDENTITY_UNRESOLVABLE_CODE && first.displayIdentity) {
      const { missingTokens, templateKey, templateReason } = first.displayIdentity;
      throw new CatalogMergeCandidateApplicationError(displayIdentityFailureCode, detail, {
        missingTokens,
        templateKey,
        templateReason,
      });
    }
    throw blocked(first.code, detail);
  }

  const plan: CatalogMergeCandidatePromotionPlan = {
    approvalVersion,
    jobId: unit.jobId,
    unitId: unit.unitId,
    catalogItemId: targetId,
    mode,
    targetBaseline: { streamVersion: baselineVersion, status: target.id === null ? null : target.status },
    identityFingerprint: snapshot.identityFingerprint,
    membership: snapshot.membership,
    profiles: pinned.map((version) => ({
      providerKey: version.providerKey,
      profileKey: version.profileKey,
      profileVersion: version.profileVersion,
    })),
    catalogMapping: toJsonObject(catalog),
    referenceRecordIds: { ...reference.referenceRecordIdsByTypeKey },
    assetPlan: assetPlan ? toJsonObject(assetPlan) : null,
    commands: planned.plan.commands.map(toJsonObject),
    planFingerprint: planned.plan.planFingerprint,
  };
  return { plan, session };
}

/** The members' item ids that one provider gives to different cards. */
async function sharedMemberReferences(
  { promotionTargetExclusion }: CatalogRuntimeDeps,
  members: readonly ItemAuthor[],
): Promise<ReadonlySet<string>> {
  if (!promotionTargetExclusion) throw new Error("promotion-target-exclusion-required");
  return promotionTargetExclusion.sharedReferences(
    members.flatMap(({ normalized }) =>
      (normalized.externalCatalogItemReferences ?? []).map((reference) => ({
        level: "item" as const,
        ...referenceKey(reference),
      })),
    ),
  );
}

function withoutReferences<T extends ItemAuthor["normalized"]>(normalized: T, dropped: ReadonlySet<string>): T {
  return dropped.size === 0
    ? normalized
    : {
        ...normalized,
        externalCatalogItemReferences: (normalized.externalCatalogItemReferences ?? []).filter(
          (reference) => !dropped.has(promotionTargetKeyIdentity({ level: "item", ...referenceKey(reference) })),
        ),
      };
}

/**
 * Resume a retained plan exactly: never re-plan, retarget or adopt current-active
 * content. A newer profile activation alone does not block completion; revoked
 * authority, missing evidence or unrelated target history refuses visibly and
 * leaves the checkpoint for explicit recovery.
 */
async function resumeBoundPlan(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
  loaded: LoadedCandidate,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
): Promise<CatalogMergeCandidateBulkUnitResult> {
  const pinned = [];
  for (const profile of plan.profiles) {
    const version = requirePinnedProfileEligible(
      await ports.profileVersions.listProfileVersions(profile.providerKey),
      profile,
    );
    assertCatalogIntegrationProfileUnitAllowed(ports.rolloutControlPolicy, "promotion", version);
    pinned.push(version);
  }
  await requireBoundTargetHistory(ports.deps.eventStore, plan, "prefix");
  const session = await acquireCandidateTarget(ports, {
    candidateId: unit.candidateId,
    snapshot,
    boundTargetId: plan.catalogItemId,
    reuseCandidates: [],
    blueprintId: String(plan.catalogMapping.blueprintId),
    validateAuthority: pinnedProfileAuthority(pinned),
    context: unit.context,
  });
  for (const referenceRecordId of Object.values(plan.referenceRecordIds)) {
    const streamId = `catalog.reference-record-${String(referenceRecordId)}`;
    const history = await readCompleteStream(ports.deps.eventStore, { streamId });
    if (history.length === 0) throw refused("missing-reference-evidence", streamId);
    session.guard(streamId, history.at(-1)!.streamVersion);
  }
  return executeBoundPlan(ports, unit, snapshot, plan, session, loaded.version);
}

async function executeBoundPlan(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
  session: PromotionTargetSession,
  candidateVersion: number,
): Promise<CatalogMergeCandidateBulkUnitResult> {
  if (session.targetId !== plan.catalogItemId) throw refused("bound-elsewhere", session.targetId);
  await executeCatalogItemPromotionCommands({
    targetSession: session,
    plan: promotionTargetPlan(plan),
    context: unit.context,
  });
  // Completion is proven from the authoritative stream, never from the command loop returning.
  await requireBoundTargetHistory(ports.deps.eventStore, plan, "complete");
  const application = promotionApplicationOf(plan);
  try {
    await ports.applyCandidateCommandAtVersion({
      candidateId: unit.candidateId,
      command: {
        type: "RecordCatalogMergeCandidatePromotionApplied",
        application,
        appliedAt: new Date().toISOString(),
      },
      expectedVersion: candidateVersion,
      context: unit.context,
    });
  } catch (error) {
    // Only a lost version race can mean a concurrent unit recorded this same
    // completion; any other failure (including a lost lease) stays a failure.
    if (!isConcurrencyConflict(error)) throw error;
    const reloaded = await loadCandidateApplication(ports.deps.eventStore, unit.candidateId);
    if (!isDeepStrictEqual(reloaded.state.promotionApplication, application)) throw error;
  }
  return promotedOutcome(unit.candidateId, snapshot, application, plan.assetPlan);
}

/**
 * What a Japanese Pokemon card gets beside its plan. It follows the completed application, so a unit that
 * stops in between finishes it when it is claimed again, and an Item promoted before these rules gets it when
 * its candidate is applied again.
 *
 * Each step decides on the Item as it is and writes nothing the second time, so repeating the unit for one
 * step's conflict does not repeat the other. The rarity comes first: a template can put it in the words the
 * name is published with.
 */
async function completeJapaneseCard(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
): Promise<boolean> {
  const filled = await fillMissingRarity(ports, unit, resolvedConflicts, snapshot, plan);
  const named = await publishEnglishName(ports, unit, snapshot, plan);
  return filled || named;
}

async function publishEnglishName(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
): Promise<boolean> {
  // Promotion leaves a linked Item's own presentation alone, so this does too.
  if (
    plan.mode === "link-existing" ||
    !sameKey(snapshot.identity.languageCode, "ja") ||
    !snapshot.membership.some(({ providerKey }) => sameKey(providerKey, "tcgdex"))
  )
    return false;
  const members = await resolveMemberRevisions(ports.deps.eventStore, snapshot, statesPokemonSpecies).catch(
    (error: unknown): readonly MemberRevisions[] => {
      // The application is complete. A record that can't be read settles no name.
      if (error instanceof CatalogMergeCandidateApplicationError) return [];
      throw error;
    },
  );
  const authors = await resolveCurrentAuthors(
    ports,
    members.filter(
      ({ approved, current }) =>
        statesPokemonSpecies(current) && identifiesSameProduct(approved.normalized, current.normalized),
    ),
  );
  return publishPokemonEnglishName({
    deps: ports.deps,
    catalogItemId: plan.catalogItemId,
    cards: authors.map(({ revision }) => revision),
    context: unit.context,
  });
}

/**
 * Whole-game replay preserves terminal candidates. On an already applied target,
 * fill only a missing picture, card back or card variant, cut the corners of its
 * own card picture, say when that picture shows another print, carry over facts its
 * providers have since corrected, replace a printed name nobody can read, and point
 * it at its scope's Set when promotion chose another record; never change its
 * approval or retained plan.
 */
async function backfillAppliedCandidateItem(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
  loaded: LoadedCandidate,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
): Promise<(Readonly<{ changed: boolean }> & Partial<FailedPicture>) | null> {
  const profiles = plan.profiles.flatMap(({ providerKey, profileKey, profileVersion }) => {
    const pinned = getCatalogProviderIntegrationProfileVersion(providerKey, profileVersion, { profileKey });
    return pinned ? [pinned.profile] : [];
  });
  const canSupplyPicture =
    !plan.assetPlan?.productAssetSets &&
    snapshot.membership.some(
      ({ providerKey }) => canSupplyCatalogOwnedPromotionImage(providerKey) || sameKey(providerKey, "tcgdex"),
    ) &&
    profiles.some((profile) => fillsPictureLater(profile.normalizedObservationMapping.kind));
  const cardShape = profiles
    .map((profile) => productAssetShape(profile.normalizedObservationMapping.kind))
    .find((shape) => shape !== "as-pictured");
  // Plans made before card backs existed did not record the Blueprint key; their profiles had to agree on it.
  const { blueprintKey } = plan.catalogMapping;
  const blueprintKeys = new Set(
    typeof blueprintKey === "string"
      ? [blueprintKey]
      : profiles.map((profile) => profile.catalogFieldMapping.blueprintKey),
  );
  const [cardBackBlueprint] = blueprintKeys;
  // Promotion leaves a linked Item's own presentation alone, so this does too.
  const fallback =
    plan.mode === "link-existing" || !cardBackBlueprint || blueprintKeys.size !== 1
      ? null
      : promotionImageFallbackCommand(cardBackBlueprint, snapshot.identity.languageCode);
  // A plan whose mapping lists the card variant already had its chance to set it.
  const cardVariantProfile =
    plan.mode === "link-existing" || plansCardVariant(plan)
      ? undefined
      : profiles.find((profile) => cardVariantKinds.has(profile.normalizedObservationMapping.kind));
  const correctable = correctableFields(snapshot, plan, loaded.resolvedConflicts);
  const scopeReference = scopeReferenceCorrection(snapshot, plan, loaded.resolvedConflicts);
  const finishFieldId = correctableFinishFieldId(snapshot, plan, loaded.resolvedConflicts);
  if (
    !canSupplyPicture &&
    !cardShape &&
    !fallback &&
    !cardVariantProfile &&
    correctable.length === 0 &&
    !finishFieldId &&
    !scopeReference
  )
    return null;

  const streamId = `catalog.item-${plan.catalogItemId}`;
  const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
  const history = await readCompleteStream(ports.deps.eventStore, { streamId });
  const item = history.map(codec.decode).reduce(evolveCatalogItem, initialCatalogItemState);
  const needsPicture = canSupplyPicture && needsCandidatePicture(item, history);
  const uncutPicture = cardShape ? uncutCardPicture(item) : null;
  const sharedPicture =
    cardShape === "pokemon-card" && snapshot.membership.some(({ providerKey }) => sameKey(providerKey, "tcgdex"))
      ? onlyPicture(item)
      : null;
  const needsCardBack = fallback !== null && needsImageFallback(item, history);
  const cardVariantFieldId = cardVariantProfile
    ? cardVariantField((await loadCatalogItemPromotionProfile(ports.deps, cardVariantProfile)).fieldIds)
    : null;
  const needsCardVariant = cardVariantFieldId !== null && needsFieldValue(item, history, cardVariantFieldId);
  const needsScopeReference =
    scopeReference !== null && acceptsCorrection(item, history, plan, unit.candidateId, scopeReference);
  if (
    !needsPicture &&
    !uncutPicture &&
    !sharedPicture &&
    !needsCardBack &&
    !needsCardVariant &&
    !needsScopeReference &&
    ((correctable.length === 0 && !finishFieldId) || !acceptsBackfill(item))
  )
    return null;

  const members = await resolveMemberRevisions(ports.deps.eventStore, snapshot, mayShowUnnamedPicture);
  const refinished = finishFieldId
    ? await refinishedMembers(ports, unit, snapshot, members, isCorrectedBy(history, finishFieldId, unit.candidateId))
    : [];
  // A record its provider has since given to another product says nothing about this Item.
  const describing = members.filter(
    (member) =>
      refinished.includes(member) || identifiesSameProduct(member.approved.normalized, member.current.normalized),
  );
  const currentAuthors =
    refinished.length > 0 ||
    needsCardVariant ||
    describing.some(({ current }) => differsFromItem(current, correctable, snapshot, item))
      ? await resolveCurrentAuthors(ports, describing)
      : [];
  // Those that name the Item's own picture are asked too, so records that disagree leave it as it is.
  const printMembers = describing.filter(({ current }) => namesPrintPicture(current.normalized));
  const namesAnother = (normalized: SourceObservationState["normalized"]) =>
    sharedPicture !== null && hasOtherPrintPicture(normalized, sharedPicture);
  const namingAuthors = printMembers.some(({ current }) => namesAnother(current.normalized))
    ? await resolveCurrentAuthors(ports, printMembers)
    : [];
  const printAuthors = namingAuthors.some(({ normalized }) => namesAnother(normalized)) ? namingAuthors : [];
  const noteFor = (state: CatalogItemState, stored: readonly StoredEvent[], records: readonly NormalizedRecord[]) =>
    pictureNoteCommand(
      state,
      stored,
      records.map(({ normalized }) => normalized),
      plan.mode !== "link-existing",
    );
  const noteAuthors =
    sharedPicture &&
    noteFor(
      item,
      history,
      describing.map(({ current }) => current),
    )
      ? await resolveCurrentAuthors(ports, describing)
      : [];
  const nameFieldId = correctable.find(({ factKey }) => factKey === "name")?.fieldId;
  const acceptsFact = (state: CatalogItemState, stored: readonly StoredEvent[], correction: FieldCorrection) =>
    acceptsCorrection(state, stored, plan, unit.candidateId, correction) &&
    (correction.fieldId !== nameFieldId ||
      goesByUnreadableName(state, nameFieldId, currentAuthors) ||
      goesByFormerTcgdexName(state, nameFieldId, describing, isCorrectedBy(stored, nameFieldId, unit.candidateId)));
  const refinishedAuthors = currentAuthors.filter(
    ({ revision, normalized }) =>
      refinished.some(({ current }) => current.id === revision.id) &&
      normalized.kind === "pokemon-card" &&
      normalized.cardVariantKey !== unknownFinishVariantKey,
  );
  const factCorrections = [
    ...correctedFields(correctable, snapshot, currentAuthors),
    ...correctedFinish(finishFieldId, refinishedAuthors),
  ].filter((correction) => acceptsFact(item, history, correction));
  if (
    !needsPicture &&
    !uncutPicture &&
    printAuthors.length === 0 &&
    noteAuthors.length === 0 &&
    !needsCardBack &&
    !needsCardVariant &&
    !needsScopeReference &&
    factCorrections.length === 0
  )
    return null;
  const authors = await resolveItemAuthors(
    ports,
    members.map(({ approved }) => approved),
  );
  const scopeMaterial = needsScopeReference
    ? await readScopeMaterial(ports.deps, authors, snapshot.identity.scopeRecordId)
    : null;
  const corrections = scopeReference && scopeMaterial ? [...factCorrections, scopeReference] : factCorrections;
  const approvedPictureAuthors = needsPicture ? authors.filter(authorsFillablePicture) : [];
  // Evidence approved without a picture its provider names takes the one supplied since. An address Catalog worked
  // out gave the Item nothing so far, or the Item would not need one, and is used only when there is no later one.
  const laterPictureAuthors =
    needsPicture && !approvedPictureAuthors.some((author) => imageEvidence(author) && !showsUnnamedPicture(author))
      ? (await resolveCurrentAuthors(ports, describing)).filter(authorsFillablePicture)
      : [];
  const pictureAuthors = laterPictureAuthors.some(imageEvidence) ? laterPictureAuthors : approvedPictureAuthors;
  const cardVariantFrom = (describers: readonly ItemAuthor[]) =>
    needsCardVariant
      ? authoredCardVariant(snapshot, describers, snapshot.proposedCatalogItemFacts, snapshot.fieldProvenance)
      : null;
  const approvedCardVariant = cardVariantFrom(authors);
  // Evidence approved before a provider's finishes were recorded names none; its latest record may.
  const cardVariant = approvedCardVariant ?? cardVariantFrom(currentAuthors);
  if (
    authors.length === 0 ||
    (!uncutPicture &&
      printAuthors.length === 0 &&
      noteAuthors.length === 0 &&
      !needsCardBack &&
      !cardVariant &&
      corrections.length === 0 &&
      !pictureAuthors.some(imageEvidence))
  )
    return null;
  const cut = async () =>
    uncutPicture && cardShape
      ? cutCardPicture(ports.deps, plan.catalogItemId as CatalogItemId, uncutPicture, cardShape)
      : null;
  // Made before the target is held, so nothing else waits for it. One that gets another picture needs no new sizes.
  const earlyCut = printAuthors.length === 0 ? await cut() : null;
  const session = await acquireCandidateTarget(ports, {
    candidateId: unit.candidateId,
    snapshot,
    boundTargetId: plan.catalogItemId,
    reuseCandidates: [],
    blueprintId: String(plan.catalogMapping.blueprintId),
    validateAuthority: pinnedProfileAuthority(
      uniqueProfiles(
        [
          ...authors,
          ...pictureAuthors,
          ...printAuthors,
          ...noteAuthors,
          ...(corrections.length > 0 || (cardVariant && !approvedCardVariant) ? currentAuthors : []),
        ].map(({ version }) => version),
      ),
    ),
    context: unit.context,
  });
  const target = session.evidence.items.get(plan.catalogItemId)!;
  const baseline = session.evidence.histories.get(streamId) ?? [];
  if (
    target.blueprintId !== plan.catalogMapping.blueprintId ||
    !sameLanguage(target.languageCode, snapshot.identity.languageCode)
  )
    return null;
  verifyBoundTargetHistory(baseline, plan, "applied-prefix");
  let pictureFailure = earlyCut?.pictureFailure;
  const noteFailure = (error: unknown) => {
    pictureFailure = pictureFailureWords(error);
  };
  const prepared = (authoring: readonly ItemAuthor[]) =>
    prepareCandidateAssets(ports.deps, authoring, target.id!, target, noteFailure).catch(
      (error: unknown): CandidateAssetPlan | null => {
        // Pictures that disagree or fail add none; the Item's other repairs still apply.
        if (isAmbiguousPicture(error)) return null;
        if (!isFailedPicture(error)) throw error;
        noteFailure(error);
        return { diagnosticCode: "asset-processing-failed" };
      },
    );
  const assets = needsCandidatePicture(target, baseline) ? await prepared(pictureAuthors) : null;
  // An operator's choice stays, and so does a picture that changed meanwhile.
  const isPicturedByOperator = showsOperatorPicture(String(target.id), session.evidence);
  const replacesShared =
    printAuthors.length > 0 && isDeepStrictEqual(onlyPicture(target), sharedPicture) && !isPicturedByOperator;
  const [printPicture] = (replacesShared && (await prepared(printAuthors))?.productAssetSets) || [];
  const recut = printAuthors.length > 0 && !printPicture ? await cut() : earlyCut;
  pictureFailure ??= recut?.pictureFailure;
  const diagnostic: Partial<FailedPicture> = pictureFailure
    ? { diagnosticCode: "asset-processing-failed", pictureFailure }
    : {};
  const cardVariantCommands: CatalogItemCommand[] =
    cardVariant && cardVariantFieldId && needsFieldValue(target, baseline, cardVariantFieldId)
      ? [{ type: "SetCatalogItemFieldValue", fieldId: cardVariantFieldId, value: cardVariant.value }]
      : [];
  const pictureEvents = [
    ...(printPicture && sharedPicture
      ? replacePicture(target, sharedPicture, printPicture)
      : recut?.picture && uncutPicture && isDeepStrictEqual(uncutCardPicture(target), uncutPicture)
        ? replacePicture(target, uncutPicture, recut.picture)
        : []),
    ...(assets?.productAssetSets
      ? [
          ...(assets.imageUrls
            ? decideCatalogItem(target, { type: "SetCatalogItemImageUrls", imageUrls: assets.imageUrls })
            : []),
          ...decideCatalogItem(target, {
            type: "SetCatalogItemProductAssetSets",
            productAssetSets: assets.productAssetSets,
          }),
        ]
      : []),
  ];
  const note = isPicturedByOperator
    ? null
    : noteFor(pictureEvents.reduce(evolveCatalogItem, target), baseline, [
        ...printAuthors,
        ...pictureAuthors,
        ...noteAuthors,
      ]);
  const noteEvents = note ? decideCatalogItem(target, note) : [];
  const events = [
    ...pictureEvents,
    ...noteEvents,
    ...(fallback && needsImageFallback(target, baseline) ? decideCatalogItem(target, fallback) : []),
    ...cardVariantCommands.flatMap((command) => decideCatalogItem(target, command)),
  ];
  const accepted = corrections.filter((correction) => acceptsFact(target, baseline, correction));
  if (scopeMaterial && accepted.some((correction) => correction === scopeReference))
    for (const [material, version] of scopeMaterial) session.guard(material, version);
  const name = accepted.find(({ fieldId }) => fieldId === nameFieldId);
  const correctionCommands: CatalogItemCommand[] = accepted
    .filter((correction) => correction !== name)
    .map(({ fieldId, value }) => ({ type: "SetCatalogItemFieldValue", fieldId: fieldId as FieldId, value }));
  if (name) {
    const others = [...cardVariantCommands, ...correctionCommands];
    const described = noteEvents.reduce(evolveCatalogItem, target);
    correctionCommands.push(...(await renameCommands(ports.deps, described, baseline, name, others)));
  }
  const finish = accepted.find(({ fieldId }) => fieldId === finishFieldId);
  const correctionEvents = [
    ...correctionCommands.flatMap((command) => decideCatalogItem(target, command)),
    ...(finish ? finishReferenceEvents(target, members, finish) : []),
  ];
  if (events.length === 0 && correctionEvents.length === 0) return { changed: false, ...diagnostic };
  // Both projections advance from one fenced Item append. If another writer
  // changes the Item before this append, that version wins and this unit retries.
  await session.append({
    streamId,
    expectedVersion: baseline.at(-1)!.streamVersion,
    events: [
      ...events.map(codec.encode),
      ...correctionEvents.map((event) => ({
        ...codec.encode(event),
        metadata: { [correctionMetadataKey]: unit.candidateId },
      })),
    ],
    context: unit.context,
  });
  return { changed: true, ...diagnostic };
}

/**
 * TCGdex gave no rarity for many Japanese cards. Give the Item the one its record states since, or else the one
 * the English print of the same artwork has, after its bound plan is complete, so the plan stays only what the
 * approved evidence says.
 *
 * Only a rarity nobody has set or cleared is filled. The card's own rarity always wins, and replaces a
 * filled one once TCGdex adds it. The event names the English observation it came from.
 */
async function fillMissingRarity(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
): Promise<boolean> {
  const field = missingRarityField(snapshot, plan, resolvedConflicts);
  if (!field) return false;
  try {
    return await writeMissingRarity(ports, unit, resolvedConflicts, snapshot, plan, field);
  } catch (error) {
    // The promotion itself is complete; a target this may not write now keeps its missing field.
    if (isCandidateAssetReplayRefusal(error)) return false;
    throw error;
  }
}

/** The rarity Field of a Japanese TCGdex card, or null when the plan or a reviewer settled its rarity. */
function missingRarityField(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
): CorrectableField | null {
  const fieldPath = "catalogItem.rarity";
  if (
    plan.mode === "link-existing" ||
    !Array.isArray(plan.catalogMapping.fields) ||
    !sameLanguage("ja", snapshot.identity.languageCode) ||
    !snapshot.membership.some(({ providerKey }) => sameKey(providerKey, "tcgdex")) ||
    approvedFact(snapshot.proposedCatalogItemFacts, "rarity") !== null ||
    isReviewed(fieldPath, snapshot, resolvedConflicts)
  )
    return null;
  const fieldId = plan.catalogMapping.fields.map(toJsonObject).find((entry) => entry.fieldPath === fieldPath)?.fieldId;
  return typeof fieldId === "string" ? { factKey: "rarity", fieldId } : null;
}

function isFilledFromEnglish({ providerKey, externalKey }: Readonly<{ providerKey: string; externalKey: string }>) {
  return sameKey(providerKey, "tcgdex") && englishSetIdsOf(externalKey).length > 0;
}

/** Names the English observation a filled rarity came from, beside `correctionMetadataKey`. */
const englishPrintMetadataKey = "rarityFromEnglishObservationId";

async function writeMissingRarity(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
  field: CorrectableField,
): Promise<boolean> {
  const streamId = `catalog.item-${plan.catalogItemId}`;
  const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
  const history = await readCompleteStream(ports.deps.eventStore, { streamId });
  const item = history.map(codec.decode).reduce(evolveCatalogItem, initialCatalogItemState);
  if (!acceptsRarity(item, history, field.fieldId, unit.candidateId, "own")) return false;

  const members = await resolveMemberRevisions(ports.deps.eventStore, snapshot);
  // A record that states the card's rarity since can also state another finish of the same card.
  const finishFieldId = correctableFinishFieldId(snapshot, plan, resolvedConflicts);
  const refinished = finishFieldId
    ? await refinishedMembers(ports, unit, snapshot, members, isCorrectedBy(history, finishFieldId, unit.candidateId))
    : [];
  const authors = await resolveCurrentAuthors(
    ports,
    members.filter(
      (member) =>
        refinished.includes(member) || identifiesSameProduct(member.approved.normalized, member.current.normalized),
    ),
  );
  if (authors.length === 0) return false;
  const statesRarity = authors.some((author) => statedFact("rarity", author, snapshot) !== null);
  const own = correctedFields([field], snapshot, authors)[0]?.value;
  // Authors that disagree state a rarity too, so nothing is taken from elsewhere.
  const lacking = statesRarity ? undefined : authors.map(({ revision }) => revision).find(isFilledFromEnglish);
  const english = lacking?.id
    ? await findEnglishPrintRarity(ports.deps.db, {
        observationId: lacking.id,
        externalKey: lacking.externalKey,
        sourceRecordHash: lacking.sourceRecordHash,
      })
    : null;
  const value = own ?? english?.rarity;
  if (value === undefined || holdsValue(item, field.fieldId, value)) return false;

  const session = await acquireCandidateTarget(ports, {
    candidateId: unit.candidateId,
    snapshot,
    boundTargetId: plan.catalogItemId,
    reuseCandidates: [],
    blueprintId: String(plan.catalogMapping.blueprintId),
    validateAuthority: pinnedProfileAuthority(uniqueProfiles(authors.map(({ version }) => version))),
    context: unit.context,
  });
  const target = session.evidence.items.get(plan.catalogItemId)!;
  const baseline = session.evidence.histories.get(streamId) ?? [];
  if (
    target.blueprintId !== plan.catalogMapping.blueprintId ||
    !sameLanguage(target.languageCode, snapshot.identity.languageCode) ||
    !acceptsRarity(target, baseline, field.fieldId, unit.candidateId, own === undefined ? "english" : "own") ||
    holdsValue(target, field.fieldId, value)
  )
    return false;
  verifyBoundTargetHistory(baseline, plan, "applied-prefix");
  const metadata: JsonObject = {
    [correctionMetadataKey]: unit.candidateId,
    ...(english
      ? {
          [englishPrintMetadataKey]: english.observationId,
          rarityFromEnglishExternalKey: english.externalKey,
          rarityFromEnglishRecordHash: english.sourceRecordHash,
        }
      : {}),
  };
  await session.append({
    streamId,
    expectedVersion: baseline.at(-1)!.streamVersion,
    events: decideCatalogItem(target, {
      type: "SetCatalogItemFieldValue",
      fieldId: field.fieldId as FieldId,
      value,
    }).map((event) => ({ ...codec.encode(event), metadata })),
    context: unit.context,
  });
  return true;
}

/**
 * A rarity nobody has set or cleared yet, or one this candidate filled in before. An English print's never
 * replaces the card's own.
 */
function acceptsRarity(
  item: CatalogItemState,
  history: readonly StoredEvent[],
  fieldId: string,
  candidateId: string,
  source: "own" | "english",
): boolean {
  if (needsFieldValue(item, history, fieldId)) return true;
  const last = history
    .filter(
      ({ eventType, payload }) =>
        eventType === "catalog.catalog-item.field-value-set" && toJsonObject(payload).fieldId === fieldId,
    )
    .at(-1);
  return (
    acceptsBackfill(item) &&
    item.fieldValues.some((entry) => entry.fieldId === fieldId) &&
    last?.metadata[correctionMetadataKey] === candidateId &&
    (source === "own" || englishPrintMetadataKey in last.metadata)
  );
}

function holdsValue(item: CatalogItemState, fieldId: string, value: JsonValue): boolean {
  return item.fieldValues.some((entry) => entry.fieldId === fieldId && isDeepStrictEqual(entry.value, value));
}

/**
 * Facts a provider can correct after promotion without changing which product the Item is. Its name is
 * among them only while the Item goes by one nobody can read, or by the one TCGdex's record had before.
 * See `goesByUnreadableName` and `goesByFormerTcgdexName`.
 */
const correctableFactKeys = ["name", "rarity", "productForm", "releaseYear"] as const;
type CorrectableField = Readonly<{ factKey: (typeof correctableFactKeys)[number]; fieldId: string }>;
type FieldCorrection = Readonly<{ fieldId: string; value: JsonValue }>;

/** Marks a value this backfill wrote, so a later correction can tell it from an operator's edit. */
export const correctionMetadataKey = "correctedByCandidateId";

/** The correctable facts this plan wrote from provider evidence alone. A reviewer's own value is never replaced. */
function correctableFields(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
): readonly CorrectableField[] {
  // Promotion leaves a linked Item's own facts alone, so this does too.
  if (plan.mode === "link-existing" || !Array.isArray(plan.catalogMapping.fields)) return [];
  const mapped = plan.catalogMapping.fields.map(toJsonObject);
  // Scryfall's adapter sets a printed name aside and TCGdex's names are corrected; no other name is looked at.
  const factKeys = snapshot.membership.some(
    ({ providerKey }) => sameKey(providerKey, "scryfall") || sameKey(providerKey, "tcgdex"),
  )
    ? correctableFactKeys
    : correctableFactKeys.filter((factKey) => factKey !== "name");
  return factKeys.flatMap((factKey) => {
    const fieldPath = `catalogItem.${factKey}`;
    const fieldId = mapped.find((field) => field.fieldPath === fieldPath)?.fieldId;
    const planned = planCommands(plan).some(
      (command) => command.type === "SetCatalogItemFieldValue" && command.fieldId === fieldId,
    );
    return typeof fieldId === "string" && planned && !isReviewed(fieldPath, snapshot, resolvedConflicts)
      ? [{ factKey, fieldId }]
      : [];
  });
}

/** The Field that holds a TCGdex card's finish, or null when a reviewer settled it. */
function correctableFinishFieldId(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
): string | null {
  const fieldPath = "catalogItem.cardVariant";
  // Promotion leaves a linked Item's own facts alone, so this does too.
  if (
    plan.mode === "link-existing" ||
    !Array.isArray(plan.catalogMapping.fields) ||
    !snapshot.membership.some(({ providerKey }) => sameKey(providerKey, "tcgdex")) ||
    isReviewed(fieldPath, snapshot, resolvedConflicts)
  )
    return null;
  const fieldId = plan.catalogMapping.fields.map(toJsonObject).find((field) => field.fieldPath === fieldPath)?.fieldId;
  return typeof fieldId === "string" ? fieldId : null;
}

/**
 * The members whose card TCGdex now records in another finish than the approved one and that still
 * describe this Item: the card has no print in the approved finish any more, and no other candidate
 * holds the new one. A finish nobody knows says nothing of the Item's own, but the card's other facts
 * still count. An Item whose finish was corrected before can also go back to the approved one.
 *
 * So does a card in the approved finish that has another name by now, such as the stamp a set's reverse foils
 * have: the variant key tells products apart, and its label only says what to call it. All of the candidate's
 * TCGdex records that describe the Item have to agree on the name.
 */
async function refinishedMembers(
  ports: CatalogMergeCandidateApplicationPorts,
  unit: ApplicationUnit,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  members: readonly MemberRevisions[],
  correctedBefore: boolean,
): Promise<readonly MemberRevisions[]> {
  const refinished: MemberRevisions[] = [];
  const names = new Set(
    members.flatMap(({ approved: { normalized: approved }, current: { providerKey, normalized: current } }) =>
      sameKey(providerKey, "tcgdex") && identifiesSameProduct(approved, current)
        ? (statedFinishName(current) ?? [])
        : [],
    ),
  );
  for (const member of members) {
    const approved = member.approved.normalized;
    const current = member.current.normalized;
    if (
      !sameKey(member.current.providerKey, "tcgdex") ||
      approved?.kind !== "pokemon-card" ||
      current?.kind !== "pokemon-card"
    )
      continue;
    const isRenamed = names.size === 1 && !names.has(statedFinishName(approved) ?? "");
    if ((correctedBefore || isRenamed) && identifiesSameProduct(approved, current)) {
      refinished.push(member);
      continue;
    }
    if (
      !restatesFinish(candidateIdentityFor(approved, ""), current) ||
      (approved.cardVariantSourceKey !== null && toJsonObject(current.variants)[approved.cardVariantSourceKey] === true)
    )
      continue;
    if (current.cardVariantKey === unknownFinishVariantKey) {
      refinished.push(member);
      continue;
    }
    const holderId = catalogMergeCandidateIdForFingerprint(
      catalogMergeCandidateFingerprint({ ...snapshot.identity, variantKey: current.cardVariantKey }, null),
    );
    if (holderId !== unit.candidateId) {
      const holder = await readCompleteStream(ports.deps.eventStore, {
        streamId: catalogMergeCandidateStreamId(holderId),
      });
      // A superseded candidate gave its records away.
      if (holder.length > 0 && holder.at(-1)!.eventType !== "catalog.merge-candidate.superseded") continue;
    }
    refinished.push(member);
  }
  return refinished;
}

/** What a record calls a Pokemon card's finish, if it says so. */
function statedFinishName(normalized: SourceObservationState["normalized"] | ItemAuthor["normalized"]): string | null {
  return (normalized?.kind === "pokemon-card" && normalized.cardVariantLabel?.trim()) || null;
}

function correctedFinish(fieldId: string | null, authors: readonly ItemAuthor[]): readonly FieldCorrection[] {
  const [value, ...others] = new Set(authors.flatMap(({ normalized }) => statedFinishName(normalized) ?? []));
  return fieldId && value && others.length === 0 ? [{ fieldId, value }] : [];
}

type ItemReference = CatalogItemState["externalCatalogItemReferences"][number];

const itemReferenceKey = ({ providerKey, externalKey }: Readonly<{ providerKey: string; externalKey: string }>) =>
  JSON.stringify([providerKey.trim().toLowerCase(), externalKey.trim().toLowerCase()]);

/**
 * A marketplace product is sold in one finish, so a corrected Item gives up the products TCGdex named for
 * another finish of this card. The next import links those of the finish it has now: only an import can
 * tell a product that several cards share. It keeps those of the finish it has, also ones its record
 * no longer names: someone can have linked them. An Item whose finish only gets another name keeps all.
 */
function finishReferenceEvents(
  item: CatalogItemState,
  members: readonly MemberRevisions[],
  { fieldId, value: finish }: FieldCorrection,
): readonly CatalogItemEvent[] {
  const cards = members.filter(({ current }) => sameKey(current.providerKey, "tcgdex"));
  const variantOf = ({ normalized }: SourceObservationState) =>
    normalized?.kind === "pokemon-card" ? normalized.cardVariantKey : null;
  const named = cards.filter((card) => statedFinishName(card.current.normalized) === finish);
  const ownVariants = new Set(named.map((card) => variantOf(card.current)));
  const keysOf = ({ normalized }: SourceObservationState) =>
    (normalized?.externalCatalogItemReferences ?? []).map(itemReferenceKey);
  const recorded = cards.flatMap((card) => card.recorded);
  const isOwn = (revision: SourceObservationState) => ownVariants.has(variantOf(revision));
  const held = item.fieldValues.find((field) => String(field.fieldId) === fieldId)?.value;
  if (recorded.some((revision) => isOwn(revision) && statedFinishName(revision.normalized) === held)) return [];
  const kept = new Set([...cards.map((card) => card.current), ...recorded.filter(isOwn)].flatMap(keysOf));
  const otherFinish = new Set(recorded.filter((revision) => !isOwn(revision)).flatMap(keysOf));
  const isStale = (reference: ItemReference) =>
    otherFinish.has(itemReferenceKey(reference)) && !kept.has(itemReferenceKey(reference));
  return item.externalCatalogItemReferences
    .filter(isStale)
    .flatMap((reference) => decideCatalogItem(item, { type: "UnlinkExternalCatalogItemReference", ...reference }));
}

function isReviewed(
  fieldPath: unknown,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
): boolean {
  return (
    snapshot.fieldProvenance.some((entry) => entry.fieldPath === fieldPath && entry.confidence === "manual") ||
    resolvedConflicts.some((resolution) => resolution.fieldPath === fieldPath)
  );
}

/**
 * The Set or Expansion this plan gave the Item, moved to the scope's own record.
 * Promotion once found it again from the provider's values, which could miss the
 * scope and create a duplicate Set.
 */
function scopeReferenceCorrection(
  snapshot: CatalogMergeCandidateReviewSnapshot,
  plan: CatalogMergeCandidatePromotionPlan,
  resolvedConflicts: readonly CatalogMergeCandidateConflictResolution[],
): FieldCorrection | null {
  // Promotion leaves a linked Item's own facts alone, so this does too.
  if (plan.mode === "link-existing" || !Array.isArray(plan.catalogMapping.fields)) return null;
  const mapped = plan.catalogMapping.fields.map(toJsonObject).find((field) => field.valueKind === "reference-record");
  const { scopeRecordId } = snapshot.identity;
  return typeof mapped?.fieldId === "string" &&
    mapped.referenceRecordId !== scopeRecordId &&
    !isReviewed(mapped.fieldPath, snapshot, resolvedConflicts)
    ? { fieldId: mapped.fieldId, value: { referenceId: scopeRecordId } }
    : null;
}

function isUnresolvableReference(error: unknown): boolean {
  return (
    error instanceof CatalogPromotionReferenceTargetUnresolvedError ||
    (error instanceof Error &&
      (error.message.startsWith("promotion-reference-") ||
        error.message.startsWith("YGOJSON sealed product promotion is blocked")))
  );
}

/** The stream versions that show promotion would now give every author's Item the scope's own record, or null. */
async function readScopeMaterial(
  deps: CatalogRuntimeDeps,
  authors: readonly ItemAuthor[],
  scopeRecordId: string,
): Promise<readonly (readonly [string, number])[] | null> {
  const material: (readonly [string, number])[] = [];
  for (const { version, normalized } of authors) {
    try {
      const { targetReferenceRecordId, versions } = await readPromotionMaterial({
        deps,
        profile: version.profile,
        normalized,
        scopeRecordId,
      });
      if (targetReferenceRecordId !== scopeRecordId) return null;
      material.push(...versions);
    } catch (error) {
      // Evidence that no longer resolves moves nothing; the Item's other repairs still apply.
      if (isUnresolvableReference(error)) return null;
      throw error;
    }
  }
  return material;
}

/** Whether a member's latest evidence states a correctable fact other than the Item does. */
function differsFromItem(
  { normalized }: SourceObservationState,
  fields: readonly CorrectableField[],
  snapshot: CatalogMergeCandidateReviewSnapshot,
  item: CatalogItemState,
): boolean {
  return fields.some(({ factKey, fieldId }) => {
    const held = item.fieldValues.find((entry) => entry.fieldId === fieldId);
    const stated = normalized && statedFact(factKey, { normalized }, snapshot);
    return held !== undefined && stated !== null && !isDeepStrictEqual(held.value, stated);
  });
}

/** What the evidence itself says of a fact, in the form the Item's Field holds it. */
function statedFact(
  factKey: CorrectableField["factKey"],
  source: Pick<ItemAuthor, "normalized"> | Readonly<{ normalized: NonNullable<SourceObservationState["normalized"]> }>,
  snapshot: CatalogMergeCandidateReviewSnapshot,
): JsonValue | null {
  const extracted = extractMergeCandidateFieldValue(factKey, source, snapshot.identity);
  if (!extracted || extracted.fromFallback) return null;
  return factKey === "name" ? localizedFieldValue(String(extracted.value)) : extracted.value;
}

function localizedFieldValue(text: string): JsonObject {
  return localizedTextMapFromString(text) as unknown as JsonObject;
}

/**
 * Whether the Item's title and name are both still exactly the printed name its provider's adapter has
 * since set aside. Anyone's own words in either place differ from it, and then both stay.
 */
function goesByUnreadableName(item: CatalogItemState, nameFieldId: string, currentAuthors: readonly ItemAuthor[]) {
  const held = item.fieldValues.find((entry) => entry.fieldId === nameFieldId)?.value;
  return currentAuthors.some(({ revision }) => {
    const setAside = unreadableScryfallName(revision.sourcePayload);
    if (setAside === null) return false;
    const written = localizedFieldValue(setAside);
    return isDeepStrictEqual(item.title, written) && isDeepStrictEqual(held, written);
  });
}

/**
 * Whether TCGdex's record of the card has another name than the approved one, and the Item's title is
 * still its card name. Anyone's own title differs from it, and then both stay. A name corrected before
 * can also go back to the approved one.
 */
function goesByFormerTcgdexName(
  item: CatalogItemState,
  nameFieldId: string,
  members: readonly MemberRevisions[],
  correctedBefore: boolean,
) {
  const held = item.fieldValues.find((entry) => entry.fieldId === nameFieldId)?.value;
  return (
    held !== undefined &&
    isDeepStrictEqual(item.title, held) &&
    members.some(
      ({ approved, current }) =>
        sameKey(current.providerKey, "tcgdex") &&
        (correctedBefore || approved.normalized?.name !== current.normalized?.name),
    )
  );
}

/**
 * Renames the Item and publishes the title and subtitle it is now shown by: search, the item page and
 * listings take those from the display identity, not from the metadata. An Item that never had one is
 * shown by the words it was imported with, as its neighbours are, so it keeps that form. One that had
 * gets its template's words, and is not renamed while no title resolves.
 */
async function renameCommands(
  deps: CatalogRuntimeDeps,
  target: CatalogItemState,
  history: readonly StoredEvent[],
  { fieldId, value }: FieldCorrection,
  others: readonly CatalogItemCommand[],
): Promise<readonly CatalogItemCommand[]> {
  const renamed: readonly CatalogItemCommand[] = [
    {
      type: "ReviseCatalogItemMetadata",
      languageCode: target.languageCode,
      title: value as unknown as LocalizedTextMap,
      subtitle: target.subtitle,
      description: target.description,
    },
    { type: "SetCatalogItemFieldValue", fieldId: fieldId as FieldId, value },
  ];
  const item = composeProposedDisplayIdentityItem({
    mode: "refresh",
    catalogItemId: target.id!,
    commands: [...others, ...renamed],
    currentItem: promotionCurrentItem(target),
  });
  const hadIdentity = history.some(({ eventType }) => eventType === "catalog.catalog-item.display-identity-resolved");
  const identity = hadIdentity
    ? await resolveCatalogItemDisplayIdentity(deps.db, item)
    : catalogItemOwnDisplayIdentity(item);
  if (hadIdentity && identity.resolutionStatus !== "resolved") return [];
  return [
    ...renamed,
    {
      type: "RecordCatalogItemDisplayIdentity",
      catalogItemId: target.id!,
      languageCode: identity.languageCode,
      title: identity.title,
      subtitle: identity.subtitle,
      displayTemplateKey: identity.templateKey,
      displayTemplateTargetKind: identity.templateTargetKind,
      displayTemplateTargetId: identity.templateTargetId,
      displayIdentityHash: identity.hash,
      resolverVersion: identity.resolverVersion,
      resolvedAt: new Date().toISOString(),
      resolutionStatus: identity.resolutionStatus,
      missingTokens: identity.missingTokens,
    },
  ];
}

/** The item-producing members as last observed. */
async function resolveCurrentAuthors(
  ports: CatalogMergeCandidateApplicationPorts,
  members: readonly MemberRevisions[],
): Promise<readonly ItemAuthor[]> {
  try {
    return await resolveItemAuthors(
      ports,
      members.map(({ current }) => current).filter(({ status }) => status !== "rejected"),
    );
  } catch (error) {
    // Newer evidence that cannot author the Item corrects nothing; the approved evidence still backfills it.
    if (error instanceof CatalogMergeCandidateApplicationError) return [];
    throw error;
  }
}

/** The value every current author that carries the fact agrees on. */
function correctedFields(
  fields: readonly CorrectableField[],
  snapshot: CatalogMergeCandidateReviewSnapshot,
  currentAuthors: readonly ItemAuthor[],
): readonly FieldCorrection[] {
  return fields.flatMap(({ factKey, fieldId }) => {
    const carried = currentAuthors.flatMap((author) => {
      const stated = statedFact(factKey, author, snapshot);
      return stated === null ? [] : [stated];
    });
    const [value] = carried;
    return value !== undefined && carried.every((entry) => isDeepStrictEqual(entry, value)) ? [{ fieldId, value }] : [];
  });
}

/** Only a value this candidate's promotion or an earlier correction of it wrote last may be corrected. */
function acceptsCorrection(
  item: CatalogItemState,
  history: readonly StoredEvent[],
  plan: CatalogMergeCandidatePromotionPlan,
  candidateId: string,
  { fieldId, value }: FieldCorrection,
): boolean {
  const held = item.fieldValues.find((entry) => entry.fieldId === fieldId);
  if (!acceptsBackfill(item) || !held || isDeepStrictEqual(held.value, value)) return false;
  const index = lastSetIndex(history, fieldId);
  const plannedEnd = verifyBoundTargetHistory(history, plan, "applied-prefix");
  return (
    (index >= plan.targetBaseline.streamVersion && index < plannedEnd) || isCorrectedBy(history, fieldId, candidateId)
  );
}

function lastSetIndex(history: readonly StoredEvent[], fieldId: string): number {
  return history
    .map(
      ({ eventType, payload }) =>
        eventType === "catalog.catalog-item.field-value-set" && toJsonObject(payload).fieldId === fieldId,
    )
    .lastIndexOf(true);
}

/** Whether a correction of this candidate wrote the field last. */
function isCorrectedBy(history: readonly StoredEvent[], fieldId: string, candidateId: string): boolean {
  return history[lastSetIndex(history, fieldId)]?.metadata[correctionMetadataKey] === candidateId;
}

function isCandidateAssetReplayRefusal(error: unknown): boolean {
  return (
    error instanceof CatalogMergeCandidateApplicationError ||
    error instanceof CatalogIntegrationRolloutControlError ||
    (error instanceof Error &&
      (error.message === "promotion-target-bound-elsewhere" ||
        error.message === "promotion-target-inactive" ||
        error.message === "promotion-target-missing-recorded-target" ||
        error.message.startsWith("promotion-target-conflicting-")))
  );
}

function acceptsBackfill(item: CatalogItemState): boolean {
  return item.id !== null && (item.status === "draft" || item.status === "active");
}

function plansCardVariant({ catalogMapping }: CatalogMergeCandidatePromotionPlan): boolean {
  const { fields } = catalogMapping;
  return (
    Array.isArray(fields) &&
    fields.some((field) => isDeepStrictEqual(toJsonObject(field).fieldPath, "catalogItem.cardVariant"))
  );
}

function needsFieldValue(
  item: CatalogItemState,
  history: readonly Pick<StoredEvent, "eventType" | "payload">[],
  fieldId: string,
): boolean {
  return (
    acceptsBackfill(item) &&
    // Covers a value the Item holds and one an operator cleared.
    !history.some(
      ({ eventType, payload }) =>
        eventType === "catalog.catalog-item.field-value-set" && toJsonObject(payload).fieldId === fieldId,
    )
  );
}

function needsImageFallback(item: CatalogItemState, history: readonly { eventType: string }[]): boolean {
  return (
    acceptsBackfill(item) &&
    item.imageFallback === null &&
    // Do not restore a card back an operator cleared.
    !history.some(({ eventType }) => eventType === "catalog.catalog-item.image-fallback-set")
  );
}

function needsCandidatePicture(
  item: CatalogItemState,
  history: readonly Pick<StoredEvent, "eventType" | "payload">[],
): boolean {
  return (
    acceptsBackfill(item) &&
    item.productAssetSets.length === 0 &&
    // An operator can give the Item a picture by its address alone, or take it away.
    item.imageUrls.length === 0 &&
    !operatorRemovedAddress(history) &&
    // Do not undo an earlier asset removal (for example a takedown).
    !history.some(({ eventType }) => eventType === "catalog.catalog-item.product-asset-sets-set")
  );
}

function onlyPicture(item: CatalogItemState): ProductAssetSet | null {
  const [picture, ...others] = item.productAssetSets;
  return acceptsBackfill(item) && picture && others.length === 0 ? picture : null;
}

/** The Item's one picture, when Catalog made its sizes before it cut a card's corners. */
function uncutCardPicture(item: CatalogItemState): ProductAssetSet | null {
  const picture = onlyPicture(item);
  return picture && predatesCardShape(picture) ? picture : null;
}

/** Whether the record names a picture of this very print. */
function namesPrintPicture(
  normalized: SourceObservationState["normalized"],
): normalized is SourceObservationPokemonCardNormalized & { imageBaseUrl: string } {
  return (
    normalized?.kind === "pokemon-card" && normalized.imageBaseUrl !== null && isPrintPicture(normalized.imageBaseUrl)
  );
}

/** Whether the record names a picture of this very print, and the Item's was made from another file. */
function hasOtherPrintPicture(normalized: SourceObservationState["normalized"], picture: ProductAssetSet): boolean {
  return (
    namesPrintPicture(normalized) &&
    sameKey(picture.sourcePolicy.sourceProviderKey, "tcgdex") &&
    !isMadeFrom(picture, normalized.imageBaseUrl)
  );
}

async function cutCardPicture(
  deps: CatalogRuntimeDeps,
  catalogItemId: CatalogItemId,
  current: ProductAssetSet,
  shape: ProductAssetShape,
): Promise<Readonly<{ picture?: ProductAssetSet; pictureFailure?: string }>> {
  try {
    return { picture: await remakePromotedPicture({ deps, catalogItemId, current, shape }) };
  } catch (error) {
    // The Item keeps the picture it has, and its other repairs still apply.
    if (error instanceof CatalogAssetStorageError) return { pictureFailure: pictureFailureWords(error) };
    throw error;
  }
}

/** Follows the picture's address too where the Item had it, and leaves any other address alone. */
function replacePicture(item: CatalogItemState, from: ProductAssetSet, to: ProductAssetSet): CatalogItemEvent[] {
  return [
    ...(isDeepStrictEqual(item.imageUrls, productAssetSetCompatibilityImageUrls(from))
      ? decideCatalogItem(item, {
          type: "SetCatalogItemImageUrls",
          imageUrls: productAssetSetCompatibilityImageUrls(to),
        })
      : []),
    ...decideCatalogItem(item, { type: "SetCatalogItemProductAssetSets", productAssetSets: [to] }),
  ];
}

/**
 * Validate the target stream against the plan's bound baseline: the baseline
 * state must be unchanged and every later event must be the plan's own exact
 * event sequence (a prefix while resuming, the whole sequence on completion).
 * Returns the stream length once the plan is complete.
 */
async function requireBoundTargetHistory(
  eventStore: EventStore,
  plan: CatalogMergeCandidatePromotionPlan,
  expectation: "prefix" | "complete",
): Promise<void> {
  const history = await readCompleteStream(eventStore, { streamId: `catalog.item-${plan.catalogItemId}` });
  verifyBoundTargetHistory(history, plan, expectation);
}

function verifyBoundTargetHistory(
  history: readonly StoredEvent[],
  plan: CatalogMergeCandidatePromotionPlan,
  expectation: "prefix" | "complete" | "applied-prefix",
): number {
  const baseline = plan.targetBaseline.streamVersion;
  if (history.length < baseline)
    throw refused("target-history-conflict", "the target is shorter than its bound baseline");
  const codec = createPassthroughDomainEventCodec<CatalogItemEvent>();
  let state = history.slice(0, baseline).map(codec.decode).reduce(evolveCatalogItem, initialCatalogItemState);
  if ((state.id === null ? null : state.status) !== plan.targetBaseline.status)
    throw refused("target-history-conflict", "the target baseline state changed");
  const expected: { eventType: string; payload: unknown }[] = [];
  for (const command of planCommands(plan)) {
    const events = decideCatalogItem(state, command);
    state = events.reduce(evolveCatalogItem, state);
    expected.push(...events.map((event) => ({ eventType: event.type, payload: jsonCopy(event.data) })));
  }
  const suffix = history
    .slice(baseline, expectation === "applied-prefix" ? baseline + expected.length : undefined)
    .map((event) => ({ eventType: event.eventType, payload: jsonCopy(event.payload) }));
  const matches =
    expectation === "prefix"
      ? suffix.length <= expected.length && isDeepStrictEqual(suffix, expected.slice(0, suffix.length))
      : isDeepStrictEqual(suffix, expected);
  if (!matches)
    throw refused(
      "target-history-conflict",
      expectation === "prefix"
        ? "unrelated events follow the bound baseline"
        : "the target does not hold the bound plan's complete event sequence",
    );
  return baseline + expected.length;
}

async function acquireCandidateTarget(
  ports: CatalogMergeCandidateApplicationPorts,
  input: Readonly<{
    candidateId: string;
    snapshot: CatalogMergeCandidateReviewSnapshot;
    boundTargetId: string | null;
    reuseCandidates: readonly string[];
    blueprintId: string;
    validateAuthority: PromotionTargetAuthority;
    context: EventStoreContext;
  }>,
): Promise<PromotionTargetSession> {
  const boundary = ports.deps.promotionTargetExclusion;
  if (!boundary) throw new Error("promotion-target-exclusion-required");
  const allocated = catalogMergeCandidateTargetId(input.candidateId);
  return boundary.acquire({
    keys: candidateTargetKeys(input.snapshot),
    additionalTargetIds: [
      ...new Set([allocated, ...(input.boundTargetId ? [input.boundTargetId] : []), ...input.reuseCandidates]),
    ],
    context: input.context,
    validateAuthority: input.validateAuthority,
    selectTarget: async (evidence) => {
      const owners = completeTargetOwners(evidence, input.reuseCandidates, input.boundTargetId);
      const refuseMovedReference = (target: string) => {
        const holders = movedReferenceHolders(evidence, input.snapshot).filter((holder) => holder !== target);
        if (holders.length > 0) throw blocked("ambiguous-target", [...new Set([target, ...holders])].sort().join(", "));
        return target;
      };
      if (input.boundTargetId) {
        const elsewhere = [...owners].filter((owner) => owner !== input.boundTargetId);
        if (elsewhere.length > 0) throw refused("bound-elsewhere", elsewhere.join(", "));
        return input.boundTargetId;
      }
      if (owners.size > 1) throw blocked("ambiguous-target", [...owners].sort().join(", "));
      const owner = [...owners][0];
      if (!owner) {
        // The allocated stream is only ever written after its plan is bound.
        if (evidence.items.get(allocated)?.id) throw refused("unplanned-target-history", allocated);
        return refuseMovedReference(allocated);
      }
      const item = evidence.items.get(owner)!;
      if (item.status !== "draft" && item.status !== "active") throw blocked("inactive-target", owner);
      if (
        !sameLanguage(item.languageCode, input.snapshot.identity.languageCode) ||
        item.blueprintId !== input.blueprintId
      )
        throw blocked(
          "incompatible-target",
          incompatibleTargetDetail(evidence, owner, item, input.snapshot, input.blueprintId),
        );
      return refuseMovedReference(owner);
    },
  });
}

/**
 * Items still linked to a proposed id that only this candidate's card carries now. The provider moved
 * the id, so an operator has to take it off the old Item before the plan may link it here.
 */
function movedReferenceHolders(
  evidence: PromotionTargetDiscovery,
  snapshot: CatalogMergeCandidateReviewSnapshot,
): readonly string[] {
  return snapshot.proposedExternalCatalogItemReferences.flatMap((reference) => {
    const shared = evidence.shared.get(promotionTargetKeyIdentity({ level: "item", ...referenceKey(reference) }));
    return shared && !shared.current ? [...shared.holders] : [];
  });
}

/**
 * Language tags compare case-insensitively: Catalog Items store the BCP 47 form
 * (zh-TW) while candidate identities are lower-cased (zh-tw).
 */
function sameLanguage(itemLanguageCode: string | null | undefined, candidateLanguageCode: string): boolean {
  return typeof itemLanguageCode === "string" && itemLanguageCode.toLowerCase() === candidateLanguageCode.toLowerCase();
}

const incompatibleTargetSharedKeyLimit = 10;

/**
 * Names why an existing Item of another language or blueprint claims this
 * candidate: the Item's language and blueprint, and the candidate keys it holds
 * as references or through promotion-target bindings, so an operator can see
 * which Item to correct. The owner id stays first.
 */
function incompatibleTargetDetail(
  evidence: PromotionTargetDiscovery,
  owner: string,
  item: CatalogItemState,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  blueprintId: string,
): string {
  const candidateKeys = new Map(candidateTargetKeys(snapshot).map((key) => [promotionTargetKeyIdentity(key), key]));
  const held = [
    ...item.externalCatalogItemReferences.map((reference) => ({ level: "item" as const, ...referenceKey(reference) })),
    ...item.externalProductReferences.map((reference) => ({ level: "product" as const, ...referenceKey(reference) })),
  ]
    .map((key) => promotionTargetKeyIdentity(key))
    .filter((identity) => candidateKeys.has(identity));
  const bound = [...evidence.bindings]
    .filter(([identity, binding]) => binding?.targetId === owner && candidateKeys.has(identity))
    .map(([identity]) => identity);
  const label = (identity: string) => {
    const key = candidateKeys.get(identity)!;
    return key.level === "member" ? `member ${key.observationId}` : `${key.providerKey}:${key.externalKey}`;
  };
  const list = (identities: readonly string[]) => {
    const labels = [...new Set(identities)].map(label).sort();
    const shown = labels.slice(0, incompatibleTargetSharedKeyLimit).join(", ");
    return labels.length > incompatibleTargetSharedKeyLimit
      ? `${shown} and ${labels.length - incompatibleTargetSharedKeyLimit} more`
      : shown;
  };
  const claims = [
    ...(held.length > 0 ? [`holds ${list(held)}`] : []),
    ...(bound.length > 0 ? [`is bound to ${list(bound)}`] : []),
  ];
  return [
    `${owner} (language ${item.languageCode ?? "none"}, blueprint ${item.blueprintId ?? "none"}, ${item.status})`,
    `cannot take this candidate (language ${snapshot.identity.languageCode ?? "none"}, blueprint ${blueprintId});`,
    claims.length > 0 ? `it ${claims.join(" and ")}` : "it was nominated as a retained member target or duplicate",
  ].join(" ");
}

/**
 * Existing Catalog Items that already hold this candidate's identity: bound
 * targets, reference owners, retained member targets and nominated duplicates.
 * A deterministic member target counts only with its member's recorded
 * completion; a partial or still-executing prefix is never a reuse match and
 * never "no match" either: it refuses.
 */
function completeTargetOwners(
  evidence: PromotionTargetDiscovery,
  reuseCandidates: readonly string[],
  boundTargetId: string | null,
): ReadonlySet<string> {
  const owners = new Set<string>();
  const nominate = (id: string) => {
    if (evidence.items.get(id)?.id) owners.add(id);
  };
  for (const binding of evidence.bindings.values()) if (binding) nominate(binding.targetId);
  for (const [id, item] of evidence.items) if (item.id && ownsCandidateKey(item, evidence)) owners.add(id);
  for (const source of evidence.sources.values()) locatedPromotionSourceTargets(evidence, source).forEach(nominate);
  reuseCandidates.forEach(nominate);

  const memberTargets = new Map([...evidence.sources.keys()].map((id) => [sourceObservationTargetId(id), id]));
  for (const owner of owners) {
    if (owner === boundTargetId) continue;
    if (hasIncompleteExecution(evidence, owner)) throw refused("partial-target", owner);
    const member = memberTargets.get(owner);
    if (member && !evidence.sources.get(member)!.revisions.some((revision) => revision.promotedCatalogItemId === owner))
      throw refused("partial-target", owner);
  }
  return owners;
}

function ownsCandidateKey(item: CatalogItemState, evidence: PromotionTargetDiscovery): boolean {
  return [
    ...item.externalCatalogItemReferences.map((reference) => ({ level: "item" as const, ...referenceKey(reference) })),
    ...item.externalProductReferences.map((reference) => ({ level: "product" as const, ...referenceKey(reference) })),
  ].some((key) => evidence.keys.has(promotionTargetKeyIdentity(key)));
}

function referenceKey(reference: Readonly<{ providerKey: string; externalKey: string }>) {
  return { providerKey: reference.providerKey, externalKey: reference.externalKey };
}

function hasIncompleteExecution(evidence: PromotionTargetDiscovery, targetId: string): boolean {
  const history = evidence.histories.get(`catalog.item-${targetId}`) ?? [];
  return [...evidence.bindings.values()].some((binding) => {
    if (!binding?.execution || binding.targetId !== targetId) return false;
    const expected = binding.execution.batches.flat();
    const actual = history
      .slice(binding.execution.baselineVersion, binding.execution.baselineVersion + expected.length)
      .map(({ eventType, payload }) => ({ eventType, payload }));
    return !isDeepStrictEqual(actual, expected);
  });
}

function candidateTargetKeys(snapshot: CatalogMergeCandidateReviewSnapshot): readonly PromotionTargetKey[] {
  return [
    ...snapshot.membership.map((member) => ({ level: "member" as const, observationId: member.observationId })),
    ...snapshot.proposedExternalCatalogItemReferences.map((reference) => ({
      level: "item" as const,
      ...referenceKey(reference),
    })),
    ...snapshot.proposedExternalProductReferences.map((reference) => ({
      level: "product" as const,
      ...referenceKey(reference),
    })),
  ];
}

/** A member exactly as reviewed, and as last observed. The later revision never substitutes for the approved one. */
type MemberRevisions = Readonly<{
  approved: SourceObservationState;
  current: SourceObservationState;
  recorded: readonly SourceObservationState[];
}>;

async function resolveMemberRevisions(
  eventStore: EventStore,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  readsPayload: (revision: SourceObservationState) => boolean = () => false,
): Promise<readonly MemberRevisions[]> {
  const revisions: MemberRevisions[] = [];
  for (const member of snapshot.membership) {
    const history = await readCompleteStream(eventStore, {
      streamId: sourceObservationStreamId(member.observationId),
      omitPayloadOf: SOURCE_OBSERVATION_PAYLOAD_EVENT_TYPES,
    });
    if (history.length === 0) throw blocked("member-revision-missing", member.observationId);
    const conflict = (error: unknown) =>
      refused("member-history-conflict", `${member.observationId}: ${errorText(error)}`);
    let folded: ReturnType<typeof foldPromotionTargetSource>;
    try {
      folded = foldPromotionTargetSource(member.observationId, history);
    } catch (error) {
      throw conflict(error);
    }
    const approvedIndex = folded.revisions
      .map(
        (candidate) =>
          candidate.providerKey === member.providerKey &&
          candidate.externalKey === member.externalKey &&
          candidate.sourceRecordHash === member.sourceRecordHash &&
          candidate.sourceProfileKey === member.sourceProfileKey &&
          candidate.sourceProfileVersion === member.sourceProfileVersion &&
          candidate.sourceMappingFingerprint === member.sourceMappingFingerprint,
      )
      .lastIndexOf(true);
    if (!folded.revisions[approvedIndex]?.normalized) throw blocked("member-revision-missing", member.observationId);
    const revisionAt = async (index: number): Promise<SourceObservationState> => {
      const revision = folded.revisions[index]!;
      // A Magic card's finish is always read from the provider payload. See `cardVariantLabel`.
      if (revision.normalized?.kind !== "magic-card-print" && !readsPayload(revision)) return revision;
      try {
        const version = folded.revisionVersions[index]!;
        return { ...revision, sourcePayload: await readPromotionTargetSourcePayload(eventStore, history, version) };
      } catch (error) {
        throw conflict(error);
      }
    };
    const currentIndex = folded.revisions.length - 1;
    const approved = await revisionAt(approvedIndex);
    revisions.push({
      approved,
      current: currentIndex === approvedIndex ? approved : await revisionAt(currentIndex),
      recorded: folded.revisions,
    });
  }
  return revisions;
}

function promotableNormalized(revision: SourceObservationState): ItemAuthor["normalized"] | null {
  // Candidate promotion uses its own command planner. Direct provider
  // promotion still does not support this kind.
  if (revision.normalized?.kind === "yugioh-card-print") return revision.normalized;
  try {
    return requireCatalogItemPromotionObservation(revision.normalized!, revision.providerKey);
  } catch {
    return null;
  }
}

function candidateCatalogMapping(
  primary: ResolvedMember,
  referenceRecordId: string,
): CatalogMergeCandidatePromotionCatalogMapping {
  const { fieldIds } = primary.mapping;
  const referenceField = promotionReferenceFieldKey(primary.normalized.kind);
  const referenceFieldId =
    referenceField === "expansion" ? fieldIds.expansion : referenceField === "set" ? fieldIds.set : null;
  if (referenceField && !referenceFieldId) throw blocked("missing-reference-record-target", referenceField);
  const fields: CatalogMergeCandidatePromotionFieldMapping[] = promotionFacts
    .filter(
      ({ factKey }) =>
        (factKey !== "productForm" || "sealedProductForm" in primary.normalized) &&
        // A plan that lists the variant is never backfilled, so one that cannot name it does not list it.
        (factKey !== "cardVariant" || cardVariantLabel(primary)),
    )
    .flatMap(({ fieldPath, fieldIdKey, valueKind, factKey, required }) => {
      // Optional fields such as ink color exist only on the profiles that declare them.
      const fieldId = factKey === "cardVariant" ? cardVariantField(fieldIds) : fieldIds[fieldIdKey];
      return fieldId ? [{ fieldPath, fieldId, valueKind, factKey, ...(required ? { required } : {}) }] : [];
    });
  if (referenceFieldId) {
    fields.push({
      fieldPath: referenceField === "expansion" ? "catalogItem.expansionName" : "catalogItem.setName",
      fieldId: referenceFieldId,
      valueKind: "reference-record",
      referenceRecordId: referenceRecordId as ReferenceRecordId,
      required: true,
    });
  }
  return {
    blueprintId: primary.mapping.blueprintId,
    blueprintKey: primary.version.profile.catalogFieldMapping.blueprintKey,
    categoryId: primary.mapping.categoryId,
    fields,
  };
}

/**
 * Product images use YGOJSON before Scrydex for Yu-Gi-Oh! sealed products.
 * Disagreeing eligible evidence is an ambiguous plan, never a first-member
 * choice. Storage preparation is idempotent and asset failures are classified.
 */
type CandidateAssetPlan = CatalogMergeCandidatePromotionAssetPlan & {
  diagnosticCode?: "asset-processing-failed";
};

async function prepareCandidateAssets(
  deps: CatalogRuntimeDeps,
  members: readonly ItemAuthor[],
  catalogItemId: CatalogItemId,
  target: CatalogItemState,
  noteFailure?: (error: unknown) => void,
): Promise<CandidateAssetPlan | null> {
  const withImages = members.flatMap((member) => {
    const evidence = imageEvidence(member);
    return evidence ? [{ member, evidence }] : [];
  });
  const hasYgojsonSealedImage = withImages.some(
    ({ member }) =>
      member.normalized.kind === "yugioh-sealed-product" && sameKey(member.revision.providerKey, "ygojson"),
  );
  const eligible = hasYgojsonSealedImage
    ? withImages.filter(
        ({ member }) =>
          member.normalized.kind !== "yugioh-sealed-product" || !sameKey(member.revision.providerKey, "scrydex"),
      )
    : withImages;
  const source = eligible[0];
  if (!source) return null;
  if (eligible.some((entry) => !isDeepStrictEqual(entry.evidence, source.evidence)))
    throw blocked("asset-provenance-ambiguous", "approved members carry different product image evidence");
  const { revision, normalized, version } = source.member;
  const catalogOwned = isCatalogOwnedPromotionImageKind(normalized.kind);
  try {
    const productAssetSet = await normalizePromotionProductAssetSet({
      deps,
      catalogItemId,
      normalized,
      providerKey: revision.providerKey,
      providerProfile: version.profile,
      observedAt: revision.observedAt ?? new Date(0).toISOString(),
      currentProductAssetSets: target.productAssetSets,
    });
    if (!productAssetSet) return null;
    if (!catalogOwned) return { productAssetSets: [productAssetSet] };
    if (target.productAssetSets.some((set) => set.sourceHash === productAssetSet.sourceHash)) return null;
    return {
      productAssetSets: [productAssetSet],
      imageUrls: productAssetSetCompatibilityImageUrls(productAssetSet),
    };
  } catch (error) {
    if (catalogOwned) {
      // Keep an image-only failure with the retained plan so a completed
      // application reports the same diagnostic when its unit is replayed.
      if (!(error instanceof CatalogAssetStorageError)) throw error;
      noteFailure?.(error);
      return { diagnosticCode: "asset-processing-failed" };
    }
    // TCGdex has no picture there, and asking again would not change that. Where its record names none, any other
    // answer without one says the same.
    const failure = pictureRequestFailure(error);
    if (failure === "not-found" || (failure === "response-invalid" && showsUnnamedPicture(source.member))) {
      noteFailure?.(error);
      return { diagnosticCode: "asset-processing-failed" };
    }
    throw new CatalogMergeCandidateApplicationError("asset-processing-failed", errorText(error), undefined, {
      cause: error,
    });
  }
}

function isAmbiguousPicture(error: unknown): boolean {
  return (
    error instanceof CatalogMergeCandidateApplicationError &&
    error.code === "promotion-plan-blocked:asset-provenance-ambiguous"
  );
}

function isFailedPicture(error: unknown): boolean {
  return error instanceof CatalogMergeCandidateApplicationError && error.code === "asset-processing-failed";
}

/** A candidate that failed only because its picture's host could not answer just now. */
export function isPassingPictureFailure(error: unknown): boolean {
  return (
    error instanceof CatalogMergeCandidateApplicationError && pictureRequestFailure(error.cause) === "transport-failed"
  );
}

/** Why TCGdex gave no picture, from the cause its client names. */
function pictureRequestFailure(error: unknown): BoundedHttpObjectErrorCode | null {
  const failure = error instanceof CatalogAssetStorageError ? error.cause : null;
  return failure instanceof Error && failure.cause instanceof BoundedHttpObjectError ? failure.cause.code : null;
}

type FailedPicture = Readonly<{ diagnosticCode: "asset-processing-failed"; pictureFailure: string }>;

/** Why a picture could not be prepared, for the operator who promoted its card. It never names the address. */
function pictureFailureWords(error: unknown): string {
  const failure = error instanceof CatalogMergeCandidateApplicationError ? error.cause : error;
  const cause = failure instanceof CatalogAssetStorageError ? failure.cause : null;
  const request = cause instanceof BoundedHttpObjectError ? cause : cause instanceof Error ? cause.cause : null;
  if (!(request instanceof BoundedHttpObjectError)) return "its file could not be read as a picture, or not be stored";
  switch (request.code) {
    case "not-found":
      return "its host has no file at the address";
    case "response-invalid":
      return request.httpStatus
        ? `its host answered with HTTP ${request.httpStatus} instead of a picture`
        : "its host answered with something that is not a picture";
    case "response-too-large":
      return "its file is too large";
    case "deadline-exceeded":
      return "its host took too long";
    case "redirect-refused":
      return "its host redirects to an address Catalog does not follow";
    case "transport-failed":
      return "its host could not be reached";
  }
}

/** Whether an applied Item without a picture gets the one its provider supplies later. */
function fillsPictureLater(kind: Parameters<typeof isCatalogOwnedPromotionImageKind>[0]): boolean {
  return kind === "pokemon-card" || isCatalogOwnedPromotionImageKind(kind);
}

function authorsFillablePicture({ normalized }: ItemAuthor): boolean {
  return fillsPictureLater(normalized.kind);
}

/** Whether the provider payload must be read to know if Catalog worked the picture's address out. */
function mayShowUnnamedPicture({ normalized }: SourceObservationState): boolean {
  return normalized?.kind === "pokemon-card" && mayBeUnnamedTcgdexPicture(normalized.imageBaseUrl);
}

function showsUnnamedPicture({ normalized, revision }: ItemAuthor): boolean {
  return normalized.kind === "pokemon-card" && isUnnamedTcgdexPicture(normalized.imageBaseUrl, revision.sourcePayload);
}

function imageEvidence({ normalized, revision }: ItemAuthor): JsonObject | null {
  const { providerKey } = revision;
  if (normalized.kind === "pokemon-card") {
    const { imageBaseUrl } = normalized;
    return imageBaseUrl && isKnownPictureUrl("tcgdex", imageBaseUrl) ? { imageBaseUrl } : null;
  }
  const imageUrls =
    normalized.kind === "lorcana-card-print" || normalized.kind === "lorcana-sealed-product"
      ? extractApprovedLorcanaImageEvidence({ providerKey, imageUrls: normalized.imageUrls }).imageUrls
      : approvedPromotionImageUrls({ normalized, providerKey });
  return imageUrls.length ? { imageUrls } : null;
}

type PinnedProfile = Readonly<{ providerKey: string; profileKey: string; profileVersion: string }>;

/**
 * A pinned profile stays eligible while it is active, or deprecated only
 * because a competing version (same profile key or ingestion unit) was activated. Any other deprecation, retirement,
 * removed promotion capability or missing record is revocation and refuses.
 */
export function requirePinnedProfileEligible(
  versions: readonly CatalogProviderIntegrationProfileVersionRecord[],
  pinned: PinnedProfile,
): CatalogProviderIntegrationProfileVersionRecord {
  const matches = versions.filter(
    (version) =>
      version.providerKey === pinned.providerKey &&
      version.profileKey === pinned.profileKey &&
      version.profileVersion === pinned.profileVersion,
  );
  const version = matches[0];
  if (matches.length !== 1 || !version)
    throw refused("profile-missing", `${pinned.providerKey}@${pinned.profileVersion}`);
  if (!promotesCatalogItems(version))
    throw refused("profile-revoked", `${pinned.providerKey}@${pinned.profileVersion}`);
  if (version.active && version.lifecycle === "active") return version;
  const superseded =
    version.lifecycle === "deprecated" &&
    versions.some(
      (other) =>
        other !== version &&
        isActivePromotionProfile(other) &&
        other.profile.normalizedObservationMapping.kind === version.profile.normalizedObservationMapping.kind &&
        catalogProviderProfileVersionsCompete(other, version),
    );
  if (!superseded) throw refused("profile-revoked", `${pinned.providerKey}@${pinned.profileVersion}`);
  return version;
}

function promotesCatalogItems(version: CatalogProviderIntegrationProfileVersionRecord): boolean {
  return version.profile.status === "active" && version.profile.capabilities.includes("catalog-item-promotion");
}

function isActivePromotionProfile(version: CatalogProviderIntegrationProfileVersionRecord): boolean {
  return version.active && version.lifecycle === "active" && promotesCatalogItems(version);
}

function sameKey(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** Revalidated under the canonical profile SHARE lock on the append client, so revocation cannot race the append. */
function pinnedProfileAuthority(pinned: readonly PinnedProfile[]): PromotionTargetAuthority {
  return async (client: PgQueryable) => {
    const store = createCatalogProviderIntegrationProfileVersionStore(client);
    for (const profile of pinned)
      requirePinnedProfileEligible(await store.listProfileVersions(profile.providerKey), profile);
  };
}

function uniqueProfiles(
  versions: readonly CatalogProviderIntegrationProfileVersionRecord[],
): readonly CatalogProviderIntegrationProfileVersionRecord[] {
  const unique = new Map(
    versions.map((version) => [
      JSON.stringify([version.providerKey, version.profileKey, version.profileVersion]),
      version,
    ]),
  );
  return [...unique.values()];
}

function planCommands(plan: CatalogMergeCandidatePromotionPlan): readonly CatalogItemCommand[] {
  return plan.commands as unknown as readonly CatalogItemCommand[];
}

function portPlanFingerprint(fingerprint: string): string {
  const hex = fingerprint.startsWith("sha256:") ? fingerprint.slice("sha256:".length) : fingerprint;
  if (!/^[a-f0-9]{64}$/.test(hex)) throw refused("invalid-plan-fingerprint", fingerprint);
  return hex;
}

function promotedOutcome(
  candidateId: string,
  snapshot: CatalogMergeCandidateReviewSnapshot,
  application: CatalogMergeCandidatePromotionApplication,
  assets?: Readonly<{ diagnosticCode?: JsonValue }> | null,
): CatalogMergeCandidateBulkUnitResult {
  return {
    candidateId,
    status: "promoted",
    catalogItemId: snapshot.matches.catalogItemId,
    reason: null,
    appliedCatalogItemId: application.catalogItemId,
    appliedMode: application.appliedMode,
    approvalVersion: application.approvalVersion,
    planFingerprint: application.planFingerprint,
    ...(assets?.diagnosticCode === "asset-processing-failed"
      ? { diagnosticCode: "asset-processing-failed" as const }
      : {}),
  };
}

function referenceOnlyOutcome(candidateId: string): CatalogMergeCandidateBulkUnitResult {
  return {
    ...unappliedOutcome(
      candidateId,
      "skipped-not-eligible",
      "Catalog Merge Candidate has no item-producing member; its members supply provenance and references only.",
    ),
    disposition: "reference-only",
  };
}

export function unappliedOutcome(
  candidateId: string,
  status: Exclude<CatalogMergeCandidateBulkUnitResult["status"], "promoted" | "deferred">,
  reason: string,
  diagnosticCode?: "asset-processing-failed",
): CatalogMergeCandidateBulkUnitResult {
  return {
    candidateId,
    status,
    catalogItemId: null,
    reason,
    appliedCatalogItemId: null,
    appliedMode: null,
    approvalVersion: null,
    planFingerprint: null,
    ...(diagnosticCode ? { diagnosticCode } : {}),
  };
}

function toJsonObject(value: unknown): JsonObject {
  return jsonCopy(value) as JsonObject;
}

function jsonCopy(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function isConcurrencyConflict(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "concurrency_conflict";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
