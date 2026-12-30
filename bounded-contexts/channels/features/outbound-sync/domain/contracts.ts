import type { StagedHold } from "./staged-hold";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext, GlobalPosition } from "@chase-sets/event-core/storage";
import type {
  ChannelProviderIdentity,
  ChannelProviderRegistry,
  ChannelPublicationDraft,
  ChannelPublicationRejectionCode,
  ChannelPublicationSuccess,
} from "../../publication-port/domain/contracts";
import type { ClaimedOrderPullOutcome, OrderPullPayload, orderPullOperationKind } from "./order-pull";
import type { ClaimedLiveExportOutcome, LiveExportPayload, liveExportOperationKind } from "./live-export-codec";
import type { ConnectorPolicy } from "../../connector-feed/domain/policy";
import type {
  TrackingWriteBackPayload,
  ClaimedWriteBackOutcome,
  ShipWithoutTrackingPayload,
  shipWithoutTrackingOperationKind,
  trackingWriteBackOperationKind,
} from "./tracking-writeback-codec";

export const outboundOperationKinds = ["publish", "update", "delist"] as const;
export type OutboundOperationKind = (typeof outboundOperationKinds)[number];

export const outboundOperationStatuses = ["pending", "in-flight", "succeeded", "failed"] as const;
export type OutboundOperationStatus = (typeof outboundOperationStatuses)[number];

export const outboundClaimantKinds = ["inline", "connector", "manual"] as const;
export type OutboundClaimantKind = (typeof outboundClaimantKinds)[number];

export type OutboundOperationPayload =
  | Readonly<{ kind: "draft"; draft: ChannelPublicationDraft }>
  | Readonly<{ kind: "delist"; delist: unknown }>;

export type OutboundDesiredStateEnvelope = Readonly<{
  sourceEventId: string;
  sourceStreamId: string;
  sourceStreamVersion: number;
  sourceGlobalPosition: GlobalPosition;
  sourceOccurredAt: string;
}>;

export type EnqueueOutboundOperation = Readonly<{
  connectionId: string;
  channelListingId: string;
  listingId: string;
  operationKind: OutboundOperationKind;
  listingRevision: number;
  desiredStateSequence: number;
  desiredStateHash: string;
  payload: OutboundOperationPayload;
  envelope: OutboundDesiredStateEnvelope;
}>;

export type EnqueueOutboundRepush = EnqueueOutboundOperation & Readonly<{ repushOperationId: string }>;

export type EnqueueOutboundReconciliationRepair = EnqueueOutboundOperation &
  Readonly<{ reconciliationRepairId: string }>;

export type OutboundOperationRecord = Readonly<{
  operationId: string;
  connectionId: string;
  channelListingId: string;
  listingId: string;
  operationKind: OutboundOperationKind;
  listingRevision: number;
  sourceDesiredStateSequence: number;
  payload: OutboundOperationPayload;
  payloadDigest: string;
  status: OutboundOperationStatus;
  revision: number;
  attemptId: string | null;
  claimGeneration: number;
  claimantKind: OutboundClaimantKind | null;
  claimOwnerId: string | null;
  reservationId: string | null;
  claimedUntil: string | null;
  attemptCount: number;
  nextAttemptAt: string;
  lastRejectionCode: string | null;
  terminalReason: string | null;
  linkWriteState: "pending" | "applied" | "link-write-refused";
  sourceEventId: string;
  sourceStreamId: string;
  sourceStreamVersion: number;
  sourceGlobalPosition: GlobalPosition;
  sourceDesiredStateHash: string;
  sourceOccurredAt: string;
  enqueuedAt: string;
  firstClaimedAt: string | null;
  terminalAt: string | null;
}>;

export type OutboundOperationStatusRecord = Pick<
  OutboundOperationRecord,
  | "operationId"
  | "connectionId"
  | "channelListingId"
  | "listingId"
  | "operationKind"
  | "listingRevision"
  | "sourceDesiredStateSequence"
  | "sourceDesiredStateHash"
  | "status"
>;

export type OutboundOperationLane = Readonly<{
  connectionId: string;
  channelListingId: string;
  generation: number;
  blockedOperationId: string | null;
  blockedReason: string | null;
  blockedAt: string | null;
  clearedAt: string | null;
  revision: number;
}>;

export type ClaimedOutboundOperation = Readonly<{
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  connectionId: string;
  providerIdentity: ChannelProviderIdentity;
  channelListingId: string;
  listingId: string;
  operationKind: OutboundOperationKind;
  listingRevision: number;
  desiredStateSequence: number;
  payload: OutboundOperationPayload;
  payloadDigest: string;
  sourceOccurredAt: string;
  enqueuedAt: string;
}>;

/** The connection-subject member a capable connector receives; it carries no listing identity. */
export type ClaimedOrderPullOperation = Readonly<{
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  connectionId: string;
  providerIdentity: ChannelProviderIdentity;
  subject: Readonly<{ kind: "connection"; connectionId: string }>;
  operationKind: typeof orderPullOperationKind;
  pullId: string;
  scheduleGeneration: number;
  payload: OrderPullPayload;
  payloadDigest: string;
  enqueuedAt: string;
}>;

export type ClaimedLiveExportOperation = Readonly<{
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  connectionId: string;
  providerIdentity: ChannelProviderIdentity;
  subject: Readonly<{ kind: "connection"; connectionId: string }>;
  operationKind: typeof liveExportOperationKind;
  exportId: string;
  scheduleGeneration: number;
  payload: LiveExportPayload;
  payloadDigest: string;
  enqueuedAt: string;
}>;

export type ClaimedTrackingWriteBackOperation = Readonly<{
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  connectionId: string;
  providerIdentity: ChannelProviderIdentity;
  subject: Readonly<{ kind: "connection"; connectionId: string }>;
  operationKind: typeof trackingWriteBackOperationKind;
  packageId: string;
  recordId: string;
  externalOrderReference: string;
  payload: TrackingWriteBackPayload;
  payloadDigest: string;
  enqueuedAt: string;
}>;
export type ClaimedWriteBackOperation = Omit<ClaimedTrackingWriteBackOperation, "operationKind" | "payload"> &
  (
    | Readonly<{ operationKind: typeof trackingWriteBackOperationKind; payload: TrackingWriteBackPayload }>
    | Readonly<{ operationKind: typeof shipWithoutTrackingOperationKind; payload: ShipWithoutTrackingPayload }>
  );

export type ClaimedSubjectOperation =
  | ClaimedOutboundOperation
  | ClaimedOrderPullOperation
  | ClaimedLiveExportOperation
  | ClaimedWriteBackOperation;

export type LiveExportOperationRecord = Readonly<{
  operationId: string;
  connectionId: string;
  exportId: string;
  scheduleGeneration: number;
  payload: LiveExportPayload;
  payloadDigest: string;
  status: OutboundOperationStatus;
  revision: number;
  attemptId: string | null;
  claimGeneration: number;
  claimantKind: "connector" | null;
  claimOwnerId: string | null;
  reservationId: string | null;
  claimedUntil: string | null;
  outcome: ClaimedLiveExportOutcome["outcome"] | null;
  enqueuedAt: string;
}>;

export type OrderPullOperationRecord = Readonly<{
  operationId: string;
  subject: Readonly<{ kind: "connection"; connectionId: string }>;
  operationKind: typeof orderPullOperationKind;
  pullId: string;
  scheduleGeneration: number;
  payload: OrderPullPayload;
  payloadDigest: string;
  status: OutboundOperationStatus;
  revision: number;
  attemptId: string | null;
  claimGeneration: number;
  claimantKind: "connector" | null;
  claimOwnerId: string | null;
  reservationId: string | null;
  claimedUntil: string | null;
  attemptCount: number;
  outcome: Exclude<ClaimedOrderPullOutcome["outcome"], { kind: "abandoned" }> | null;
  enqueuedAt: string;
  firstClaimedAt: string | null;
  terminalAt: string | null;
}>;

export type ClaimedOperationClaimant = Readonly<{
  claimantKind: "connector" | "manual";
  claimantId: string;
}>;

export type ClaimedOperationReservation<TOperation extends ClaimedSubjectOperation = ClaimedOutboundOperation> =
  Readonly<{
    reservationId: string;
    connectionId: string;
    providerIdentity: ChannelProviderIdentity;
    claimant: ClaimedOperationClaimant;
    reservedAt: string;
    leaseExpiresAt: string;
    operations: readonly TOperation[];
  }>;

export type ReserveClaimedOutboundOperationsInput = Readonly<{
  /** Trusted server-side batch composition, never accepted from a connector feed request. */
  purpose?: "listing-composition";
  registry: ChannelProviderRegistry;
  connectionId: string;
  claimant: ClaimedOperationClaimant;
  maxOperations: number;
  leaseMs: number;
  maxLeaseExpiresAtMs?: number;
}>;

/** Every feed member requires its corresponding declared capability. */
export const connectorClaimCapabilities = [
  "tcgplayer-order-pull",
  "tcgplayer-live-export",
  "tcgplayer-tracking-writeback",
  "tcgplayer-ship-without-tracking",
  ...outboundOperationKinds,
] as const;
export type ConnectorClaimCapability = (typeof connectorClaimCapabilities)[number];
export const connectorJournalMemberLimit = 4096;

export type ReserveConnectorClaimedOperationsInput = ReserveClaimedOutboundOperationsInput &
  Readonly<{
    capabilities: readonly ConnectorClaimCapability[];
    letterMessages?: boolean;
    /** Orders on TCGplayer are still to be read or recorded, so nothing in this reservation may raise a quantity. */
    raisesWait?: boolean;
    /** This connector reads those orders next, so a listing nobody has seen on TCGplayer waits for that too. */
    unseenWaits?: boolean;
  }>;

export const stagedHoldReasons = [
  "unavailable",
  "signIn",
  "overflow",
  "incomplete",
  "batch",
  "unlinked",
  "absent",
  "pending",
  "invalid",
  "changed",
  "duplicate",
  "session",
  "lease",
  "liveSnapshot",
] as const;
export type StagedHoldReason = (typeof stagedHoldReasons)[number];
/**
 * Staged already showed every target, so nothing was sent. A Staged observation is not a Live result,
 * so the members wait and are checked again later instead of being re-claimed at once. It is not a
 * seller hold: no action is needed and it is never reported to a connector as one.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export const stagedSatisfiedReason = "staged-satisfied";
/**
 * Holds that pause every automatic change on the connection. A pending change in Staged holds only the listings it
 * is on: TCGplayer's Staged inventory is a sparse list in which other rows may wait with their own changes.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export const connectionWideStagedHolds: readonly StagedHoldReason[] = [
  "overflow",
  "incomplete",
  "signIn",
  "unavailable",
];

export type ClaimedOperationOutcome = Readonly<{
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  desiredStateSequence: number;
  outcome:
    | Readonly<{ kind: "applied"; result: ChannelPublicationSuccess }>
    | Readonly<{ kind: "rejected"; code: ChannelPublicationRejectionCode }>
    | Readonly<{ kind: "outcome-unknown" }>
    | Readonly<{
        kind: "abandoned";
        reason:
          | "released"
          | "superseded-basis"
          | "claimant-cancelled"
          | typeof stagedSatisfiedReason
          | `staged-${StagedHoldReason}`;
      }>;
}>;

/** One report member: a listing outcome, or a closed connection-subject order-pull outcome. */
export type ClaimedSubjectOutcome =
  | ClaimedOperationOutcome
  | ClaimedOrderPullOutcome
  | ClaimedLiveExportOutcome
  | ClaimedWriteBackOutcome;

/**
 * The reservation-side view of a downstream run while its operation members
 * are locked. The downstream owner derives the total outcome vector from its
 * immutable member partition; outbound sync only validates and settles it.
 */
export type BoundClaimedReservationRun = Readonly<{
  runId: string;
  revision: number;
  reservationId: string;
  state: "composed" | "claimed" | "awaiting-verification" | "awaiting-live-verification" | "terminal";
  submitMayHaveOccurred: boolean;
  uploadAttemptedAt: string | null;
  claimant: ClaimedOperationClaimant;
  outcomes: readonly ClaimedOperationOutcome[];
}>;

export type ClaimedReservationRunSettlement = Readonly<{
  runId: string;
  expectedRunRevision: number;
  fromState: "composed" | "claimed" | "awaiting-verification" | "awaiting-live-verification";
  toState:
    | "applied"
    | "validation-rejected"
    | "application-unknown"
    | "superseded"
    | "stale-basis"
    | "abandoned"
    | "staged-applied";
  verificationSnapshotId: string | null;
  verificationSnapshotGeneration: number | null;
  uploadAttemptedAt: string | null;
  uploadFileName: string | null;
  stagedReadback:
    | import("../../connector-client/domain/tcgplayer-staged-import-readback-verdict").TcgplayerStagedImportReadbackVerdict
    | null;
  /**
   * Present only when a run's admitted Move to Live settles: the fresh Live readback verdict.
   * Issue: https://github.com/chase-sets/chase-sets/issues/12495
   */
  liveReadback?: import("../../connector-client/domain/tcgplayer-live-move-readback-verdict").TcgplayerLiveMoveReadbackVerdict;
  importSummary: Readonly<{
    fileName: string;
    dateImportedText: string;
    numberOfProducts: number;
    recordedAt: string;
  }> | null;
  context: EventStoreContext | null;
}>;

export interface ClaimedReservationRunSettlementPort {
  lockBoundRun(
    db: PgQueryable,
    input: Readonly<{
      reservationId: string;
      runId?: string;
      expectedRunRevision?: number;
    }>,
  ): Promise<BoundClaimedReservationRun | null>;
  settleBoundRun(
    db: PgQueryable,
    input: ClaimedReservationRunSettlement &
      Readonly<{ reservationId: string; outcomes: readonly ClaimedOperationOutcome[] }>,
  ): Promise<void>;
}

export type ConnectionExecutionAdmission =
  | Readonly<{ kind: "blocked"; reason: "provider-descriptor-unregistered" | "provider-publication-unregistered" }>
  | Readonly<{ kind: "claimed"; providerIdentity: ChannelProviderIdentity }>
  | Readonly<{
      kind: "inline";
      providerIdentity: ChannelProviderIdentity;
      publication: Extract<
        NonNullable<ReturnType<ChannelProviderRegistry["get"]>>["publication"],
        { execution: "inline" }
      >;
    }>
  | Readonly<{ kind: "indeterminate" }>;

export type OutboundConnection = Readonly<{
  connectionId: string;
  providerKey: string;
  environment: "sandbox" | "production";
  status: "pending-setup" | "active" | "paused" | "disconnected";
}>;

export type OutboundOperationLogItem = Readonly<{
  operationId: string;
  channelListingId: string;
  listingId: string;
  operationKind: OutboundOperationKind;
  status: OutboundOperationStatus;
  terminalReason: string | null;
  rejectionCode: string | null;
  attemptCount: number;
  linkWriteState: "pending" | "applied" | "link-write-refused";
  sourceOccurredAt: string;
  enqueuedAt: string;
  terminalAt: string | null;
  eventToEnqueueMs: number;
  enqueueToTerminalMs: number | null;
  eventToProviderAckMs: number | null;
}>;

export type OutboundOperationLogPage = Readonly<{
  items: readonly OutboundOperationLogItem[];
  nextCursor?: string;
  completeness:
    | Readonly<{ kind: "complete"; total: number }>
    | Readonly<{ kind: "bounded-incomplete"; reason: string }>;
}>;

export type OutboundOperationSummary = Readonly<{
  completeness:
    | Readonly<{ kind: "complete"; total: number }>
    | Readonly<{ kind: "bounded-incomplete"; reason: string }>;
  succeeded: number;
  failed: number;
  pending: number;
  inFlight: number;
  blocked: number;
  inlineEventToProviderAckMs: Readonly<{ p50: number | null; p95: number | null; p99: number | null }>;
  claimedEventToProviderAckMs: Readonly<{ p50: number | null; p95: number | null; p99: number | null }>;
}>;

export interface OutboundSyncServices {
  enqueueDesiredState(input: EnqueueOutboundOperation): Promise<OutboundOperationRecord | null>;
  enqueueRepush(input: EnqueueOutboundRepush, transaction?: PgQueryable): Promise<OutboundOperationRecord | null>;
  enqueueReconciliationRepair(input: EnqueueOutboundReconciliationRepair): Promise<OutboundOperationRecord | null>;
  readOutboundOperationsByIds(
    input: Readonly<{ connectionId: string; operationIds: readonly string[] }>,
  ): Promise<readonly OutboundOperationStatusRecord[]>;
  reserveClaimedOutboundOperations(
    input: ReserveClaimedOutboundOperationsInput,
  ): Promise<ClaimedOperationReservation | null>;
  reserveClaimedOutboundOperationsInTransaction(
    input: ReserveClaimedOutboundOperationsInput,
    db: PgQueryable,
  ): Promise<ClaimedOperationReservation | null>;
  reserveConnectorClaimedOperations(
    input: ReserveConnectorClaimedOperationsInput,
  ): Promise<ClaimedOperationReservation<ClaimedSubjectOperation> | null>;
  scheduleDueOrderPulls(input: Readonly<{ registry: ChannelProviderRegistry }>): Promise<number>;
  scheduleDueLiveExports(input: Readonly<{ registry: ChannelProviderRegistry }>): Promise<number>;
  /** Continues TCGplayer listings whose last change was never confirmed, once Live was read again. */
  resumeUnconfirmedListings(): Promise<number>;
  readOrderPullOperations(input: Readonly<{ connectionId: string }>): Promise<readonly OrderPullOperationRecord[]>;
  /** Settles in `transaction` when given, such as the connector authority's, so its fence covers the settlement. */
  reportClaimedOperationOutcomes(
    input: Readonly<{
      reservationId: string;
      claimant: ClaimedOperationClaimant;
      outcomes: readonly ClaimedSubjectOutcome[];
      runSettlement?: ClaimedReservationRunSettlement;
    }>,
    transaction?: PgQueryable,
  ): Promise<void>;
  clearOutboundOperationLane(
    input: Readonly<{
      connectionId: string;
      channelListingId: string;
      expectedRevision: number;
    }>,
  ): Promise<OutboundOperationLane>;
  readInventorySyncHolds(accountId: string): Promise<readonly StagedHold[]>;
  readOutboundOperationLog(
    input: Readonly<{
      accountId: string;
      connectionId: string;
      cursor?: string;
      limit?: number;
    }>,
  ): Promise<OutboundOperationLogPage>;
  readOutboundOperationSummary(
    input: Readonly<{
      accountId: string;
      connectionId: string;
      window: Readonly<{ from: string; to: string }>;
    }>,
  ): Promise<OutboundOperationSummary>;
  processNextInlineOperation(
    input: Readonly<{ registry: ChannelProviderRegistry; claimOwnerId: string }>,
  ): Promise<number>;
  recoverExpiredClaimedOperations(): Promise<number>;
}

export type OutboundSyncRuntimeDependencies = Readonly<{
  db: PgTransactionalPool;
  clock?: Readonly<{ now(): Date }>;
  resolveBudgetPolicy?: () => Promise<import("./policy").OutboundOperationBudgetPolicyValue>;
  compiledProviderBudgets?: Readonly<Record<string, import("./policy").OutboundOperationBudget>>;
  recordOutcome?: (
    db: PgQueryable,
    operation: OutboundOperationRecord,
    outcome:
      | ChannelPublicationSuccess
      | Readonly<{ kind: "rejected"; code: ChannelPublicationRejectionCode }>
      | Readonly<{ kind: "outcome-unknown" }>,
  ) => Promise<"applied" | "link-write-refused">;
  recordTrackingWriteBackOutcome?: (
    db: PgQueryable,
    operation: import("../api/tracking-writeback").TrackingWriteBackOperationRecord,
    report:
      | ClaimedWriteBackOutcome
      | Readonly<{ outcome: import("../api/tracking-writeback").TrackingWriteBackEnding }>,
    at: string,
  ) => Promise<void>;
  claimedReservationRunSettlement?: ClaimedReservationRunSettlementPort;
  /** The connection-subject order-pull producer; omitted means no pull is ever scheduled. */
  orderPull?: OrderPullProducerDependencies;
  liveExport?: Readonly<{ resolveConnectorPolicy: () => Promise<ConnectorPolicy> }>;
  /** Reads through `db`, the caller's open Channels transaction; never a second checkout from the same pool. */
  readAdditionalOutboundHold: (
    input: Readonly<{
      connectionId: string;
      providerIdentity: ChannelProviderIdentity;
    }>,
    db: PgQueryable,
  ) => Promise<AdditionalOutboundHold>;
}>;

export const additionalOutboundHoldSources = ["health", "operator-kill", "cutover"] as const;
export type AdditionalOutboundHold = Readonly<{
  held: boolean;
  sources: readonly (typeof additionalOutboundHoldSources)[number][];
}>;

export type OrderPullProducerDependencies = Readonly<{
  /** Governed bound and selector authority; absent or malformed authority denies scheduling. */
  resolveAuthority: () => Promise<unknown>;
  /** The effective connector transport policy: the cadence floor and the claim lease. Reads through an open transaction. */
  resolveConnectorPolicy: (
    transaction?: PgQueryable,
  ) => Promise<Readonly<{ pollWindowSeconds: number; leaseMs: number }>>;
}>;

export class OutboundSyncError extends Error {
  public constructor(
    public readonly code:
      | "invalid-input"
      | "connection-not-found"
      | "connection-not-active"
      | "execution-mode-mismatch"
      | "stale-fence"
      | "reservation-expired"
      | "reservation-membership-mismatch"
      | "run-settlement-unavailable"
      | "order-pull-schedule-unavailable"
      | "live-export-schedule-unavailable",
    message: string = code,
  ) {
    super(message);
    this.name = "OutboundSyncError";
  }
}
