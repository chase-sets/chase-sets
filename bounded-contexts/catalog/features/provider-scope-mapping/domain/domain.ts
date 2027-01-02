import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import type { JsonObject } from "@chase-sets/primitives/json";
import { assert, assertNever } from "../../../support/runtime-support/common";
import {
  buildProviderScopeMappingCandidate,
  computeProviderScopeMappingId,
  isProviderScopeMappingAccepted,
  normalizeProviderScopeMappingIdentity,
  type ProviderScopeMappingCandidate,
  type ProviderScopeMappingConfidenceTier,
  type ProviderScopeMappingCoordinates,
  type ProviderScopeMappingDisposition,
  type ProviderScopeMappingIdentity,
  type ProviderScopeMappingProvenance,
  type ProviderScopeMappingReviewStatus,
} from "./mapping";

export const CATALOG_PROVIDER_SCOPE_MAPPING_POLICY_VERSION = "provider-scope-mapping-v1";
export const CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX = "catalog.provider-scope-mapping-";

export function providerScopeMappingStreamId(identity: ProviderScopeMappingIdentity): string {
  return `${CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX}${computeProviderScopeMappingId(identity)}`;
}

export type ProviderScopeMappingAudit = Readonly<{
  actor: string;
  reason: string | null;
  policyVersion: string;
}>;

export type ProviderScopeMappingState = Readonly<{
  mappingId: string | null;
  scopeRecordId: string | null;
  providerKey: string | null;
  unitKey: string | null;
  coordinates: ProviderScopeMappingCoordinates | null;
  confidence: ProviderScopeMappingConfidenceTier | null;
  reviewStatus: ProviderScopeMappingReviewStatus | null;
  provenance: ProviderScopeMappingProvenance | null;
  evidence: JsonObject;
  disposition: ProviderScopeMappingDisposition | null;
  dispositionReason: string | null;
  lastAudit: ProviderScopeMappingAudit | null;
}>;

export const initialProviderScopeMappingState: ProviderScopeMappingState = {
  mappingId: null,
  scopeRecordId: null,
  providerKey: null,
  unitKey: null,
  coordinates: null,
  confidence: null,
  reviewStatus: null,
  provenance: null,
  evidence: {},
  disposition: null,
  dispositionReason: null,
  lastAudit: null,
};

export type ProposeProviderScopeMappingCommand = Readonly<{
  type: "ProposeProviderScopeMapping";
  candidate: ProviderScopeMappingCandidate;
  actor: string;
}>;

/** An operator's own mapping. Unlike a provider's proposal it may replace one that was already decided. */
export type CorrectProviderScopeMappingCommand = Readonly<{
  type: "CorrectProviderScopeMapping";
  candidate: ProviderScopeMappingCandidate;
  actor: string;
  accept: boolean;
  reason?: string | null;
}>;

export type AcceptProviderScopeMappingCommand = Readonly<{
  type: "AcceptProviderScopeMapping";
  actor: string;
  reason?: string | null;
  /** Accept it only while it waits for a decision. One that was rejected or revoked meanwhile stays so. */
  waitingOnly?: boolean;
}>;

export type RejectProviderScopeMappingCommand = Readonly<{
  type: "RejectProviderScopeMapping";
  actor: string;
  reason: string;
}>;

export type RevokeProviderScopeMappingCommand = Readonly<{
  type: "RevokeProviderScopeMapping";
  actor: string;
  reason: string;
}>;

export type ProviderScopeMappingCommand =
  | ProposeProviderScopeMappingCommand
  | CorrectProviderScopeMappingCommand
  | AcceptProviderScopeMappingCommand
  | RejectProviderScopeMappingCommand
  | RevokeProviderScopeMappingCommand;

type ProviderScopeMappingProposedData = JsonObject &
  Readonly<{
    mappingId: string;
    scopeRecordId: string;
    providerKey: string;
    unitKey: string;
    coordinates: ProviderScopeMappingCoordinates;
    confidence: ProviderScopeMappingConfidenceTier;
    reviewStatus: ProviderScopeMappingReviewStatus;
    provenance: ProviderScopeMappingProvenance;
    evidence: JsonObject;
    disposition: ProviderScopeMappingDisposition | null;
    dispositionReason: string | null;
    actor: string;
    policyVersion: string;
  }>;

type ProviderScopeMappingReviewData = JsonObject &
  Readonly<{
    reviewStatus: ProviderScopeMappingReviewStatus;
    actor: string;
    reason: string | null;
    policyVersion: string;
  }>;

export type ProviderScopeMappingProposedEvent = DomainEvent<
  "catalog.provider-scope-mapping.proposed",
  ProviderScopeMappingProposedData
>;
export type ProviderScopeMappingAcceptedEvent = DomainEvent<
  "catalog.provider-scope-mapping.accepted",
  ProviderScopeMappingReviewData
>;
export type ProviderScopeMappingRejectedEvent = DomainEvent<
  "catalog.provider-scope-mapping.rejected",
  ProviderScopeMappingReviewData
>;
export type ProviderScopeMappingRevokedEvent = DomainEvent<
  "catalog.provider-scope-mapping.revoked",
  ProviderScopeMappingReviewData
>;

export type ProviderScopeMappingEvent =
  | ProviderScopeMappingProposedEvent
  | ProviderScopeMappingAcceptedEvent
  | ProviderScopeMappingRejectedEvent
  | ProviderScopeMappingRevokedEvent;

export const decideProviderScopeMapping: AggregateDecider<
  ProviderScopeMappingState,
  ProviderScopeMappingCommand,
  ProviderScopeMappingEvent
> = (state, command) => {
  switch (command.type) {
    case "ProposeProviderScopeMapping": {
      const candidate = command.candidate;
      assert(command.actor.trim().length > 0, "Proposing a Provider Scope Mapping requires an actor.");
      assert(candidate.mappingId === computeProviderScopeMappingId(candidate), "Provider Scope Mapping id is invalid.");

      // Provider refreshes may carry newer labels, hashes, or scan provenance,
      // but review disposition is durable. A refresh must never downgrade an
      // accepted mapping or resurrect a rejected/revoked proposal.
      if (
        state.reviewStatus === "accepted" ||
        state.reviewStatus === "auto-accepted" ||
        state.reviewStatus === "rejected" ||
        state.reviewStatus === "revoked"
      ) {
        return [];
      }

      if (isIdenticalProposal(state, candidate)) {
        return [];
      }

      return [proposedEvent(candidate, command.actor)];
    }
    case "CorrectProviderScopeMapping":
      return correctProviderScopeMapping(state, command);
    case "AcceptProviderScopeMapping": {
      requireProposed(state);
      assert(command.actor.trim().length > 0, "Accepting a Provider Scope Mapping requires an actor.");
      if (isProviderScopeMappingAccepted(state.reviewStatus)) {
        return [];
      }
      if (command.waitingOnly && state.reviewStatus !== "proposed") {
        return [];
      }
      assert(
        state.reviewStatus === "proposed" || state.reviewStatus === "rejected" || state.reviewStatus === "revoked",
        `Cannot accept a Provider Scope Mapping in '${state.reviewStatus}' state.`,
      );
      return [acceptedEvent(command.actor, command.reason)];
    }
    case "RejectProviderScopeMapping": {
      requireProposed(state);
      assert(command.actor.trim().length > 0, "Rejecting a Provider Scope Mapping requires an actor.");
      assert(command.reason.trim().length > 0, "Rejecting a Provider Scope Mapping requires a reason.");
      if (state.reviewStatus === "rejected") {
        return [];
      }
      assert(
        state.reviewStatus === "proposed",
        `Only proposed Provider Scope Mappings can be rejected; mapping is '${state.reviewStatus}'.`,
      );
      return [
        {
          type: "catalog.provider-scope-mapping.rejected",
          data: {
            reviewStatus: "rejected",
            actor: command.actor.trim(),
            reason: command.reason.trim(),
            policyVersion: CATALOG_PROVIDER_SCOPE_MAPPING_POLICY_VERSION,
          },
        },
      ];
    }
    case "RevokeProviderScopeMapping": {
      requireProposed(state);
      assert(command.actor.trim().length > 0, "Revoking a Provider Scope Mapping requires an actor.");
      assert(command.reason.trim().length > 0, "Revoking a Provider Scope Mapping requires a reason.");
      if (state.reviewStatus === "revoked") {
        return [];
      }
      assert(
        isProviderScopeMappingAccepted(state.reviewStatus),
        `Only accepted or auto-accepted Provider Scope Mappings can be revoked; mapping is '${state.reviewStatus}'.`,
      );
      return [
        {
          type: "catalog.provider-scope-mapping.revoked",
          data: {
            reviewStatus: "revoked",
            actor: command.actor.trim(),
            reason: command.reason.trim(),
            policyVersion: CATALOG_PROVIDER_SCOPE_MAPPING_POLICY_VERSION,
          },
        },
      ];
    }
    default:
      return assertNever(command);
  }
};

function correctProviderScopeMapping(
  state: ProviderScopeMappingState,
  { candidate: given, actor, accept, reason }: CorrectProviderScopeMappingCommand,
): readonly ProviderScopeMappingEvent[] {
  assert(actor.trim().length > 0, "Correcting a Provider Scope Mapping requires an actor.");
  assert(given.mappingId === computeProviderScopeMappingId(given), "Provider Scope Mapping id is invalid.");
  assert(
    !given.scopeRecordId.startsWith("proposed-scope-"),
    "This Scope Record is only proposed. Accept its proposal first, then map the Scope Record.",
  );
  const candidate = withUnitCoordinates(given, state);
  const accepted = accept ? [acceptedEvent(actor, reason)] : [];
  if (state.reviewStatus === null || state.reviewStatus === "proposed") {
    return [...(isIdenticalProposal(state, candidate) ? [] : [proposedEvent(candidate, actor)]), ...accepted];
  }
  const inUse = isProviderScopeMappingAccepted(state.reviewStatus);
  if (saysTheSame(state, candidate) && (inUse || accept)) return inUse ? [] : accepted;
  refuseHalfASet(state, candidate);
  assert(
    accept || !inUse,
    "This provider unit has a mapping that is already accepted. Accept the new one at once to replace it.",
  );
  return [proposedEvent(candidate, actor), ...accepted];
}

/** Whether a decided mapping already names the operator's set. A series that was not given is not compared. */
function saysTheSame(state: ProviderScopeMappingState, candidate: ProviderScopeMappingCandidate): boolean {
  if (state.disposition !== candidate.disposition || state.dispositionReason !== candidate.dispositionReason)
    return false;
  if (candidate.disposition !== null) return true;
  const [held, given] = [state.coordinates, candidate.coordinates];
  return (
    held !== null &&
    held.productLineId === given.productLineId &&
    held.setId === given.setId &&
    held.setName === given.setName &&
    (given.seriesId === null || given.seriesId === held.seriesId) &&
    stableJsonStringify(held.language) === stableJsonStringify(given.language)
  );
}

/**
 * A mapping can hold a set's id and name. When an operator gives only the one it already has, the other may be
 * what is wrong, and providers go by the id first. So it is asked for, and neither kept nor dropped silently.
 */
function refuseHalfASet({ coordinates: held }: ProviderScopeMappingState, candidate: ProviderScopeMappingCandidate) {
  const given = candidate.coordinates;
  if (!held || candidate.disposition !== null) return;
  assert(
    given.setId !== null || held.setId === null || given.setName === null || given.setName !== held.setName,
    `The mapping has this set name with the set id '${held.setId}'. Enter the set id too.`,
  );
  assert(
    given.setName !== null || held.setName === null || given.setId === null || given.setId !== held.setId,
    `The mapping has this set id with the set name '${held.setName}'. Enter the set name too.`,
  );
}

/** The product line and language belong to the provider unit, so an operator's own mapping keeps them. */
function withUnitCoordinates(
  candidate: ProviderScopeMappingCandidate,
  { coordinates: held }: ProviderScopeMappingState,
): ProviderScopeMappingCandidate {
  const given = candidate.coordinates;
  const reviewStatus = "proposed" as const;
  if (!held || candidate.disposition !== null) return { ...candidate, reviewStatus };
  const coordinates = {
    ...given,
    productLineId: given.productLineId ?? held.productLineId,
    language: Object.values(given.language).some((value) => value !== null) ? given.language : held.language,
  };
  return { ...candidate, reviewStatus, coordinates };
}

function proposedEvent(candidate: ProviderScopeMappingCandidate, actor: string): ProviderScopeMappingProposedEvent {
  return {
    type: "catalog.provider-scope-mapping.proposed",
    data: {
      mappingId: candidate.mappingId,
      scopeRecordId: candidate.scopeRecordId,
      providerKey: candidate.providerKey,
      unitKey: candidate.unitKey,
      coordinates: candidate.coordinates,
      confidence: candidate.confidence,
      reviewStatus: candidate.reviewStatus,
      provenance: candidate.provenance,
      evidence: candidate.evidence,
      disposition: candidate.disposition,
      dispositionReason: candidate.dispositionReason,
      actor: actor.trim(),
      policyVersion: CATALOG_PROVIDER_SCOPE_MAPPING_POLICY_VERSION,
    },
  };
}

function acceptedEvent(actor: string, reason: string | null | undefined): ProviderScopeMappingAcceptedEvent {
  return {
    type: "catalog.provider-scope-mapping.accepted",
    data: {
      reviewStatus: "accepted",
      actor: actor.trim(),
      reason: reason?.trim() || null,
      policyVersion: CATALOG_PROVIDER_SCOPE_MAPPING_POLICY_VERSION,
    },
  };
}

export const evolveProviderScopeMapping: AggregateEvolver<ProviderScopeMappingState, ProviderScopeMappingEvent> = (
  state,
  event,
) => {
  switch (event.type) {
    case "catalog.provider-scope-mapping.proposed":
      return {
        ...state,
        mappingId: event.data.mappingId,
        scopeRecordId: event.data.scopeRecordId,
        providerKey: event.data.providerKey,
        unitKey: event.data.unitKey,
        coordinates: event.data.coordinates,
        confidence: event.data.confidence,
        reviewStatus: event.data.reviewStatus,
        provenance: event.data.provenance,
        evidence: event.data.evidence,
        disposition: event.data.disposition ?? null,
        dispositionReason: event.data.dispositionReason ?? null,
        lastAudit: {
          actor: event.data.actor,
          reason: null,
          policyVersion: event.data.policyVersion,
        },
      };
    case "catalog.provider-scope-mapping.accepted":
    case "catalog.provider-scope-mapping.rejected":
    case "catalog.provider-scope-mapping.revoked":
      return {
        ...state,
        reviewStatus: event.data.reviewStatus,
        lastAudit: {
          actor: event.data.actor,
          reason: event.data.reason,
          policyVersion: event.data.policyVersion,
        },
      };
    default:
      return assertNever(event);
  }
};

// Which observation a proposal came from is not news in itself: the provider may have changed a detail that no mapping
// uses, and the observation's own row keeps the latest.
function isIdenticalProposal(state: ProviderScopeMappingState, candidate: ProviderScopeMappingCandidate): boolean {
  if (state.mappingId !== candidate.mappingId) {
    return false;
  }

  const proposalMatches =
    state.confidence === candidate.confidence &&
    state.disposition === candidate.disposition &&
    state.dispositionReason === candidate.dispositionReason &&
    stableJsonStringify(state.coordinates) === stableJsonStringify(candidate.coordinates) &&
    stableJsonStringify({ ...state.provenance, sourceId: null, mappingFingerprint: null }) ===
      stableJsonStringify({ ...candidate.provenance, sourceId: null, mappingFingerprint: null }) &&
    stableJsonStringify({ ...state.evidence, observationHash: null }) ===
      stableJsonStringify({ ...candidate.evidence, observationHash: null });

  if (!proposalMatches) {
    return false;
  }

  return state.reviewStatus === candidate.reviewStatus;
}

// PostgreSQL JSONB can reorder object keys without changing a proposal's values.
function stableJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
      : entry,
  );
}

function requireProposed(
  state: ProviderScopeMappingState,
): asserts state is ProviderScopeMappingState & { reviewStatus: ProviderScopeMappingReviewStatus } {
  assert(state.mappingId !== null && state.reviewStatus !== null, "Provider Scope Mapping must be proposed first.");
}

export { buildProviderScopeMappingCandidate, normalizeProviderScopeMappingIdentity };
export type { ProviderScopeMappingCandidate };
