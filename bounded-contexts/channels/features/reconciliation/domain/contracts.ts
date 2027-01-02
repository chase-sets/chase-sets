import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool, PostgresEventStore } from "@chase-sets/event-core-postgres";
import type { RecordExternalChannelSale } from "@chase-sets/inventory/server";
import type { ChannelProviderRegistry } from "../../publication-port/domain/contracts";
import type { OutboundSyncServices } from "../../outbound-sync/domain/contracts";
import type {
  ChannelHealthObservation,
  ChannelHealthSnapshot,
  ConnectionHealthServices,
} from "../../connection-health/domain/contracts";
import type { DriftGenerationMember } from "./generation";
import type { ListingInPlace } from "../../outbound-sync/api/listings-in-place";
import type { ChannelInventorySnapshotRow, ExtensionLiveChange } from "../../tcgplayer-csv/domain/contracts";

export type { ChannelHealthObservation as ChannelHealthObservationV1 } from "../../connection-health/domain/contracts";

export const channelDriftClassifications = [
  "in-sync",
  "repairable",
  "foreign-edit",
  "structural",
  "source-unavailable",
] as const;
export type ChannelDriftClassification = (typeof channelDriftClassifications)[number];

export type ChannelObservedListing =
  | Readonly<{
      present: true;
      revision: string;
      price: Readonly<{ amountMinor: number; currency: string }>;
      quantity: number;
      fingerprint: string;
    }>
  | Readonly<{ present: false }>;

export type ChannelSourceAuthority =
  | Readonly<{ kind: "complete"; collectedCount: number; authorityTotal: number }>
  | Readonly<{ kind: "present-rows"; collectedCount: number; snapshotRowTotal: number }>
  | Readonly<{ kind: "declared-incomplete"; reason: string }>
  | Readonly<{
      kind: "absent-by-design";
      reason: "claimed-snapshot-not-installed" | "reconciliation-capability-unregistered";
    }>;

export type AcceptedChannelDrift = Readonly<{
  observedFingerprint: string;
  expectedMaterialFingerprint: string;
  acceptedAtRunGeneration: number;
}>;

export type ChannelDriftObservationV1 = Readonly<{
  connectionId: string;
  channelListingId: string;
  expectedRevision: number;
  expectedPrice: Readonly<{ amountMinor: number; currency: string }>;
  expectedQuantity: number;
  expectedMaterialFingerprint: string;
  lastAppliedRevision: number | null;
  acceptedForeignEdit: AcceptedChannelDrift | null;
  observed: ChannelObservedListing;
  sourceAuthority: ChannelSourceAuthority;
}>;

export type ChannelObservedMaterial = Readonly<{
  present: true;
  revision: null;
  materialIdentity: string;
  price: Readonly<{ amountMinor: number; currency: "USD" }>;
  quantity: number;
  fingerprint: string;
}>;

export type ChannelDriftObservation = Omit<ChannelDriftObservationV1, "observed"> &
  Readonly<{
    expectedMaterialIdentity?: string | null;
    observed: ChannelObservedListing | ChannelObservedMaterial;
    /** What the seller's extension last proved it put on the channel, or an export last showed in place. */
    lastSent?: Readonly<{ priceAmountMinor: number; quantity: number }> | null;
  }>;

/** Why a readable snapshot still cannot be compared: Chase Sets' own record of applied listings is unusable. */
export const APPLIED_MEMBERSHIP_UNAVAILABLE = "applied-membership-unavailable";

/** The evidence reader owns freshness and applied membership. Local snapshot totals never prove provider census. */
export type ClaimedChannelStateRead = Readonly<{
  sourceAuthority: ChannelSourceAuthority;
  freshness: "current" | "stale" | "unknown";
  snapshotId: string;
  rows: readonly ChannelInventorySnapshotRow[];
  appliedChannelListingIds: readonly string[];
  appliedMaterialIdentities?: readonly Readonly<{ channelListingId: string; materialIdentity: string }>[];
  extensionChanges?: Readonly<{ capturedAt: string; changes: readonly ExtensionLiveChange[] }>;
  /** Listings that needed no upload, with what the Live export that showed them in place said. */
  inPlace?: readonly ListingInPlace[];
  pair?: Readonly<{ previousRows: readonly ChannelInventorySnapshotRow[]; from: string; to: string }> | null;
}>;

export type ChannelHealthObservationIdentity = Pick<
  ChannelHealthObservation,
  "sourceWorkId" | "sourceAttempt" | "resultOrdinal"
>;

export type ChannelDriftDecision = Readonly<{
  connectionId: string;
  channelListingId: string;
  revision: number;
  accepted: AcceptedChannelDrift | null;
  repushRequested: boolean;
  operationId: string | null;
}>;

export class ChannelDriftError extends Error {
  constructor(
    readonly code:
      | "not-found"
      | "invalid-command"
      | "stale-decision"
      | "stale-fingerprints"
      | "operation-reused"
      | "ineligible"
      | "unavailable",
  ) {
    super(code);
    this.name = "ChannelDriftError";
  }
}

export type ChannelDriftDetailRow =
  | Readonly<{
      rowKind: "listing";
      rowIdentity: string;
      channelListingId: string;
      classification: ChannelDriftClassification;
      actionable: boolean;
      runGeneration: number;
      observedFingerprint: string | null;
      expectedMaterialFingerprint: string | null;
      decision: ChannelDriftDecision;
    }>
  | Readonly<{
      rowKind: "finding";
      rowIdentity: string;
      flag: "unmapped" | "stale-snapshot" | "persistent-sale-gap";
      runGeneration: number;
    }>;

export type ChannelDriftDetail =
  | Readonly<{ kind: "not-found" | "not-yet-observed" | "unavailable" | "stale-page" }>
  | Readonly<{
      kind: "loaded";
      salesCoverage: "complete" | "unverified";
      basis: string;
      runState: "idle" | "due" | "running" | "completed" | "bounded-unknown" | "held";
      observedAt: string;
      rows: readonly ChannelDriftDetailRow[];
      hasMore: 0 | 1;
      cursor: string | null;
    }>;

export type AcceptChannelDrift = Readonly<{
  connectionId: string;
  channelListingId: string;
  observedFingerprint: string;
  expectedMaterialFingerprint: string;
  expectedDecisionRevision: number;
  operationId: string;
}>;

export type RepushChannelListing = Readonly<{
  connectionId: string;
  channelListingId: string;
  expectedDecisionRevision: number;
  operationId: string;
}>;

/** One listing someone changed on the channel, with the values on each side. */
export type ListingDifference = Readonly<{
  /** Names the exact difference the seller saw, so an answer never applies to a newer one. */
  key: string;
  title: string | null;
  detail: string | null;
  currency: string;
  onChannel: Readonly<{ price: string; quantity: number }>;
  inChaseSets: Readonly<{ price: string; quantity: number }>;
  /** Fewer for sale on the channel: a sale there may not have been recorded here yet. */
  maybeSold: boolean;
  /** The listing in Chase Sets, where the seller can change it for good. */
  listingId?: string;
}>;

/** A listing that ended on the channel while it is still for sale here. `keep` with its key says the seller has seen it. */
export type EndedChannelListing = Readonly<{
  key: string;
  title: string | null;
  detail: string | null;
  endedAt: string;
}>;

export type ListingDifferences = Readonly<{
  providerKey: string;
  comparedAt: string | null;
  total: number;
  /** Open differences the seller cannot settle by choosing whose values to keep. */
  otherCount: number;
  /** The newest run has not finished, or could not check everything: a listing, a page of them, or the sales behind a lower quantity. */
  incomplete: boolean;
  rows: readonly ListingDifference[];
  /** Absent for a channel whose ended listings show up another way. */
  ended?: Readonly<{ total: number; rows: readonly EndedChannelListing[] }>;
}>;

export type SettleListingDifferences = Readonly<{
  connectionId: string;
  /** `keep` leaves the channel's values until Chase Sets next changes the listing; `restore` sends Chase Sets' own. */
  decision: "keep" | "restore";
  keys: readonly string[];
}>;

/** `changed` counts differences that were no longer as the seller saw them, so nothing was done to them. */
export type SettledListingDifferences = Readonly<{
  settled: number;
  changed: number;
  /** Chase Sets sends its values by itself. Absent where they go with the seller's next sync. */
  sending?: true;
}>;

export type ChannelOutboundHoldSource = "seller-pause" | "health" | "operator-kill";
export type ChannelOutboundHold = Readonly<{
  held: boolean;
  sources: readonly ChannelOutboundHoldSource[];
}>;

export type ChannelDriftAttentionContribution = Readonly<{
  connectionId: string;
  generation: number;
  affectedListingCount: number;
  hasMore: 0 | 1;
  fingerprint: string;
  resolution: "handled-on-channel" | "recovered-automatically" | null;
  members: readonly DriftGenerationMember[];
}>;

export type ChannelReconciliationCounts = Readonly<{
  listingsReconciled: number;
  inSync: number;
  repairable: number;
  foreignEdit: number;
  structural: number;
  sourceUnavailable: number;
  repairsEnqueued: number;
  repairsSucceeded: number;
  missedSaleGaps: number;
}>;

export type ChannelReconciliationMetrics = Readonly<{
  connectionId: string;
  window: Readonly<{ from: string; to: string }>;
  runsCompleted: number;
  counts: ChannelReconciliationCounts;
  lastCleanRunAt: string | null;
}>;

export type ChannelReconciliationRunResult = Readonly<{
  connectionId: string;
  generation: number;
  state: "completed" | "bounded-unknown" | "held";
  counts: ChannelReconciliationCounts;
  clean: boolean;
}>;

/** `reasons` lets a recovery name the open drift failure it closes. */
export type ReconciliationHealthAuthority = Pick<ChannelHealthSnapshot, "policyRevision" | "evaluationGeneration"> &
  Partial<Pick<ChannelHealthSnapshot, "reasons">>;

export interface ChannelReconciliationServices {
  reconcileConnection(
    input: Readonly<{
      connectionId: string;
      registry: ChannelProviderRegistry;
      sourceAttempt: number;
      healthAuthority: ReconciliationHealthAuthority | null;
    }>,
    context: EventStoreContext,
  ): Promise<ChannelReconciliationRunResult>;
  reconcileDueConnections(
    input: Readonly<{
      registry: ChannelProviderRegistry;
      sourceAttempt: number;
      healthAuthority?: ReconciliationHealthAuthority | null;
      readConnectionHealth?: ConnectionHealthServices["readConnectionHealth"];
      limit?: number;
    }>,
    contextForAccount: (accountId: string) => EventStoreContext,
  ): Promise<readonly ChannelReconciliationRunResult[]>;
  acceptChannelDrift(input: AcceptChannelDrift, context: EventStoreContext): Promise<ChannelDriftDecision>;
  repushChannelListing(input: RepushChannelListing, context: EventStoreContext): Promise<ChannelDriftDecision>;
  readListingDifferences(
    input: Readonly<{ accountId: string; connectionId: string }>,
  ): Promise<ListingDifferences | null>;
  settleListingDifferences(
    input: SettleListingDifferences,
    context: EventStoreContext,
  ): Promise<SettledListingDifferences>;
  readChannelDriftDecision(
    input: Readonly<{ accountId: string; connectionId: string; channelListingId: string }>,
  ): Promise<ChannelDriftDecision>;
  readChannelDriftDetail(
    input: Readonly<{ accountId: string; connectionId: string; cursor?: string }>,
  ): Promise<ChannelDriftDetail>;
  readChannelDriftAttentionContribution(
    input: Readonly<{ connectionId: string; limit?: number }>,
  ): Promise<ChannelDriftAttentionContribution | null>;
  readChannelReconciliationMetrics(
    input: Readonly<{ accountId: string; connectionId: string; window: Readonly<{ from: string; to: string }> }>,
  ): Promise<ChannelReconciliationMetrics>;
  readPendingHealthObservations(input: Readonly<{ limit?: number }>): Promise<readonly ChannelHealthObservation[]>;
  deliverHealthObservations(
    health: ConnectionHealthServices,
    contextForAccount: (accountId: string) => EventStoreContext,
  ): Promise<Readonly<{ consumed: number }>>;
  /** Called by the owning health consumer only after its intake transaction commits. */
  acknowledgeHealthObservations(
    input: Readonly<{ observations: readonly ChannelHealthObservationIdentity[] }>,
  ): Promise<Readonly<{ consumed: number }>>;
}

/** Tells Inventory that a channel cancelled a sale. Safe to repeat, and for a sale Inventory never recorded. */
export type ChannelSaleCanceller = (
  command: Pick<Parameters<RecordExternalChannelSale>[0], "accountId" | "saleKey">,
) => Promise<void>;

type SaleKey = Parameters<RecordExternalChannelSale>[0]["saleKey"];
/**
 * Keeps stock back in Inventory while only the seller knows which item a channel sold. Recording the sale ends the
 * hold on its item. The caller makes the calls for one order line one at a time.
 */
export type ChannelSaleHolds = Readonly<{
  hold: (
    command: Readonly<{ accountId: string; saleKey: SaleKey; itemId: string; quantity: number }>,
  ) => Promise<Readonly<{ status: "active" | "nothing-free" | "recorded" | "ended"; heldQuantity: number }>>;
  release: (
    command: Readonly<{
      accountId: string;
      saleKey: SaleKey;
      itemIds: readonly string[];
      because: "another-item-sold" | "order-cancelled";
    }>,
  ) => Promise<void>;
}>;

export type ChannelReconciliationRuntimeDependencies = Readonly<{
  db: PgTransactionalPool;
  eventStore: Pick<PostgresEventStore, "appendToStreamInTransaction" | "readStream">;
  outboundSync: Pick<
    OutboundSyncServices,
    "enqueueReconciliationRepair" | "enqueueRepush" | "readOutboundOperationsByIds"
  >;
  channelSaleRecorder: RecordExternalChannelSale;
  readClaimedChannelState?: (
    input: Readonly<{
      connectionId: string;
      observedAt: string;
      externalListingIds: readonly string[];
      snapshots: readonly import("./snapshot-age").SnapshotAgeMetadata[];
      freshness: ClaimedChannelStateRead["freshness"];
    }>,
  ) => Promise<ClaimedChannelStateRead>;
  resolvePolicy: () => Promise<
    Readonly<{
      value: import("./policy").ChannelReconciliationPolicyValue;
      revision: number;
    }>
  >;
  resolveKillSwitch: () => Promise<import("./policy").ChannelOutboundKillSwitchPolicyValue | null>;
  readHealthHold?: (connectionId: string) => Promise<boolean>;
  clock?: Readonly<{ now(): Date }>;
}>;
