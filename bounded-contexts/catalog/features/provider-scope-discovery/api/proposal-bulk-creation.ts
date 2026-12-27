import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { RowLeaseLostError, withRowLease, type RowLease } from "@chase-sets/event-core-postgres/row-lease";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { catalogSyncFanoutLeaseTable } from "../../operator-session/read-model/set-name-request-schema";
import {
  providerScopeMappingStreamId,
  type ProviderScopeMappingState,
} from "../../provider-scope-mapping/domain/domain";
import { isProviderScopeMappingAccepted } from "../../provider-scope-mapping/domain/mapping";
import { listOtherScopesMappedToProviderSet } from "../../provider-scope-mapping/read-model/queries";
import { listScopeRecordProposalNames } from "../read-model/proposal-queries";
import {
  acceptCanonicalScopeRecordProposal,
  isConcurrencyConflict,
  ownMappingObservation,
  providerSetCoordinate,
  readMapping,
  type CanonicalScopeRecordProposalAcceptance,
  type CanonicalScopeRecordProposalAcceptancePorts,
  type CanonicalScopeRecordProposalAcceptRefusal,
  type UnprojectedScope,
} from "./proposal-acceptance";

export const MAX_SCOPES_PER_CREATION = 50;
/** No further set starts after this, so the answer arrives before a proxy gives up on the request. */
const SCOPE_CREATION_DEADLINE_MS = 25_000;

export type ScopeCreationItem = Readonly<{
  proposalId: string;
  officialSetCode: string | null;
  releaseDate: string | null;
}>;

/** Why a mapping of a created Scope Record was left for an operator instead of accepted. */
export type ScopeCreationMappingReviewReason =
  | "mapped-by-someone-else"
  | "matched-by-release-date"
  | "provider-names-differ"
  | "provider-set-differs"
  | "provider-set-used-elsewhere";

export type ScopeCreationMappingReview = Readonly<{
  mappingId: string;
  providerKey: string;
  unitKey: string;
  reason: ScopeCreationMappingReviewReason;
  otherScopeRecordIds: readonly string[];
}>;

export type ScopeCreationOutcome = Readonly<{ proposalId: string; name: string | null }> &
  (
    | Readonly<{
        outcome: "created" | "already-created";
        scopeRecordId: string;
        mappingsAccepted: number;
        mappingsNeedingReview: readonly ScopeCreationMappingReview[];
        /** Other provider sets that share this proposal's code and so have no proposal of their own. */
        otherNames: readonly string[];
      }>
    | Readonly<{
        outcome: "refused";
        refusal: Pick<CanonicalScopeRecordProposalAcceptRefusal, "code" | "details">;
      }>
    | Readonly<{ outcome: "failed" | "not-started" }>
  );

/**
 * Creations run one at a time across every process. Each one checks its key and
 * name against what earlier ones created, which holds only while no other
 * creation is between that check and recording its result. Throws
 * `RowLeaseWaitTimeoutError`, with nothing done, when another one holds it.
 */
export function withScopeCreationLease<T>(db: PgQueryable, work: (lease: RowLease) => Promise<T>): Promise<T> {
  return withRowLease(
    db,
    {
      table: catalogSyncFanoutLeaseTable,
      key: "catalog-scope-creation",
      ttlMs: 30_000,
      pollIntervalMs: 100,
      backoff: { maxIntervalMs: 1000, timeoutMs: 5000 },
    },
    work,
  );
}

/**
 * Creates a Scope Record from each proposal in turn and accepts the mappings
 * that proposal observed itself. One refusal does not stop the others. Work
 * that stops early is named in the answer, and sending the same proposals again
 * finishes it without repeating what was done.
 */
export async function createScopesFromProposals(
  deps: Pick<CatalogRuntimeDeps, "db" | "eventStore">,
  ports: CanonicalScopeRecordProposalAcceptancePorts,
  input: Readonly<{ items: readonly ScopeCreationItem[]; actor: string; context: EventStoreContext }>,
  options: Readonly<{ deadlineMs?: number }> = {},
): Promise<readonly ScopeCreationOutcome[]> {
  return withScopeCreationLease(deps.db, async (lease) => {
    const deadline = performance.now() + (options.deadlineMs ?? SCOPE_CREATION_DEADLINE_MS);
    const names = await listScopeRecordProposalNames(
      deps.db,
      input.items.map((item) => item.proposalId),
    );
    const knownScopes = new Map<string, UnprojectedScope | null>();
    const outcomes: ScopeCreationOutcome[] = [];
    let stopped = false;
    for (const item of input.items) {
      const identity = { proposalId: item.proposalId, name: names.get(item.proposalId) ?? null };
      stopped ||= performance.now() >= deadline || leaseLost(lease);
      if (stopped) {
        outcomes.push({ ...identity, outcome: "not-started" });
        continue;
      }
      try {
        outcomes.push({
          ...identity,
          ...(await createOneAgainOnConflict(deps, ports, input, item, { knownScopes, lease })),
        });
      } catch (error) {
        stopped = true;
        if (error instanceof RowLeaseLostError) {
          outcomes.push({ ...identity, outcome: "not-started" });
          continue;
        }
        console.warn("[catalog] A Scope Record could not be created from its proposal", {
          proposalId: item.proposalId,
          error,
        });
        // Its Reference Record may exist without the proposal saying so, and the next check would miss its key.
        outcomes.push({ ...identity, outcome: "failed" });
      }
    }
    return outcomes;
  });
}

function leaseLost(lease: RowLease): boolean {
  try {
    lease.throwIfLost();
    return false;
  } catch (error) {
    if (error instanceof RowLeaseLostError) return true;
    throw error;
  }
}

type CreationInput = Parameters<typeof createScopesFromProposals>[2];
type OutcomeOf<T> = T extends unknown ? Omit<T, "proposalId" | "name"> : never;

async function createOneAgainOnConflict(
  ...args: Parameters<typeof createOne>
): Promise<OutcomeOf<ScopeCreationOutcome>> {
  try {
    return await createOne(...args);
  } catch (error) {
    if (!isConcurrencyConflict(error)) throw error;
    return createOne(...args);
  }
}

async function createOne(
  deps: Pick<CatalogRuntimeDeps, "db" | "eventStore">,
  ports: CanonicalScopeRecordProposalAcceptancePorts,
  input: CreationInput,
  item: ScopeCreationItem,
  batch: Readonly<{ knownScopes: Map<string, UnprojectedScope | null>; lease: RowLease }>,
): Promise<OutcomeOf<ScopeCreationOutcome>> {
  const result = await acceptCanonicalScopeRecordProposal(deps, ports, {
    proposalId: item.proposalId,
    request: {
      mode: "create",
      parentScopeRecordId: null,
      releaseDate: item.releaseDate,
      officialSetCode: item.officialSetCode,
    },
    actor: input.actor,
    context: input.context,
    knownScopes: batch.knownScopes,
    confirmCreationLease: batch.lease.confirm,
  });
  if (!result.ok) {
    return { outcome: "refused", refusal: { code: result.refusal.code, details: result.refusal.details } };
  }
  const { referenceRecord, scopeRecordId } = result.acceptance;
  return {
    outcome: referenceRecord?.created || referenceRecord?.published ? "created" : "already-created",
    scopeRecordId,
    ...(await settleMappings(deps, ports, input, result.acceptance)),
  };
}

/** Accepts each mapping the proposal observed itself; one that could belong to another set waits for an operator. */
async function settleMappings(
  deps: Pick<CatalogRuntimeDeps, "db" | "eventStore">,
  ports: CanonicalScopeRecordProposalAcceptancePorts,
  input: CreationInput,
  acceptance: CanonicalScopeRecordProposalAcceptance,
) {
  const { proposal, scopeRecordId, mappings } = acceptance;
  const units = new Map(
    [...mappings.repointed, ...mappings.retained, ...mappings.conflicts].map(({ providerKey, unitKey }) => [
      JSON.stringify([providerKey, unitKey]),
      { providerKey, unitKey },
    ]),
  );
  const needingReview: ScopeCreationMappingReview[] = [];
  const otherNames = new Set<string>();
  let accepted = 0;
  for (const unit of units.values()) {
    const source = await readMapping(
      deps,
      providerScopeMappingStreamId({ scopeRecordId: proposal.scopeRecordId, ...unit }),
    );
    const own = ownMappingObservation(source.events, proposal.name);
    own.otherNames.filter((name) => name !== proposal.name).forEach((name) => otherNames.add(name));

    const streamId = providerScopeMappingStreamId({ scopeRecordId, ...unit });
    const { state, version } = await readMapping(deps, streamId);
    if (!state.mappingId || !state.reviewStatus) {
      continue;
    }
    if (isProviderScopeMappingAccepted(state.reviewStatus)) {
      accepted += 1;
      continue;
    }
    if (state.reviewStatus !== "proposed") {
      continue;
    }
    const otherScopeRecordIds = await listOtherScopesMappedToProviderSet(deps.db, {
      ...unit,
      providerSet: state.coordinates ? providerSetCoordinate(state.coordinates) : null,
      languageCode: state.coordinates?.language.languageCode ?? null,
      excludingScopeRecordIds: [scopeRecordId, proposal.scopeRecordId],
    });
    const reason = reviewReason(state, proposal.proposalId, own.proposed, otherScopeRecordIds);
    if (reason) {
      needingReview.push({ mappingId: state.mappingId, ...unit, reason, otherScopeRecordIds });
      continue;
    }
    await ports.providerScopeMappingCommandHandler({
      streamId,
      command: {
        type: "AcceptProviderScopeMapping",
        actor: input.actor,
        reason: `Scope Record ${scopeRecordId} was created from the proposal that observed this provider set.`,
      },
      context: input.context,
      expectedVersion: version,
    });
    accepted += 1;
  }
  return { mappingsAccepted: accepted, mappingsNeedingReview: needingReview, otherNames: [...otherNames] };
}

function reviewReason(
  target: ProviderScopeMappingState,
  proposalId: string,
  own: ReturnType<typeof ownMappingObservation>["proposed"],
  otherScopeRecordIds: readonly string[],
): ScopeCreationMappingReviewReason | null {
  if (target.evidence.canonicalScopeRecordProposalId !== proposalId) {
    return "mapped-by-someone-else";
  }
  if (target.evidence.matchedBy === "release-date-proximity") {
    return "matched-by-release-date";
  }
  if (!own) {
    return "provider-names-differ";
  }
  if (!target.coordinates || providerSetCoordinate(target.coordinates) !== providerSetCoordinate(own.coordinates)) {
    return "provider-set-differs";
  }
  return otherScopeRecordIds.length > 0 ? "provider-set-used-elsewhere" : null;
}
