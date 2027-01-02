import type { DomainEvent } from "@chase-sets/event-core";
import type { ClaimedOperationClaimant } from "../../outbound-sync/domain/contracts";
import type { TcgplayerStagedImportReadbackVerdict } from "../../connector-client/domain/tcgplayer-staged-import-readback-verdict";
import type { TcgplayerLiveMoveReadbackVerdict } from "../../connector-client/domain/tcgplayer-live-move-readback-verdict";

export const channelExportSurfaces = ["live", "staged"] as const;
export type ChannelExportSurface = (typeof channelExportSurfaces)[number];

export const channelExportCompletenessStates = ["unverified"] as const;
export type ChannelExportCompleteness = (typeof channelExportCompletenessStates)[number];

export const tcgplayerRowRefusalReasons = [
  "invalid-input",
  "header-mismatch",
  "header-missing-required-column",
  "header-duplicate-column",
  "row-width-mismatch",
  "unterminated-quoted-field",
  "empty-export",
  "duplicate-row-identity",
  "invalid-integer",
  "record-limit-exceeded",
] as const;
export type TcgplayerRowRefusalReason = (typeof tcgplayerRowRefusalReasons)[number];

export type TcgplayerExportIngestLimits = Readonly<{ maxRecords: number }>;

export const tcgplayerLocalSnapshotRowCeiling = 1_000_000;

export type ChannelExportSchemaDescriptor = Readonly<{
  providerKey: "tcgplayer";
  surface: ChannelExportSurface;
  pinState: "fixed" | "connection-write-once";
  requiredColumns: readonly string[];
  fixedHeader?: readonly string[];
  derivation: Readonly<{
    sourceKind: "operator-capture";
    sourceRef: string;
    sourceVersion: "Seller Portal v313357";
    capturedAt: string;
  }>;
}>;

export type ChannelExportSchemaPin = Readonly<{
  connectionId: string;
  providerKey: "tcgplayer";
  surface: ChannelExportSurface;
  header: readonly string[];
  conditionColumn: "present" | "absent";
  pinnedFromSnapshotId: string;
  pinnedAt: string;
}>;

export type TcgplayerParsedExportRow = Readonly<{
  externalKey: string;
  conditionText: string | null;
  totalQuantity: number;
  pendingQuantityDelta: number;
  priceAmountText: string;
  priceAmountMinor: number | null;
  referenceColumns: Readonly<Record<string, string>>;
  rowNumber: number;
}>;

/**
 * One of the seller's TCGplayer Listings with Photos, which an export lists under a `C-` number. That number
 * names the listing, not a SKU, so no such row may ever stand for ordinary stock.
 */
export type TcgplayerCustomListing = Readonly<{
  externalId: string;
  productLine: string;
  setName: string;
  productName: string;
  title: string;
  number: string;
  conditionText: string | null;
  /** Null where the export gives no readable count. That is never the same as none left. */
  quantity: number | null;
  priceAmountText: string;
  priceAmountMinor: number | null;
  /** The picture's address without its query; null unless it is an https address. */
  photoUrl: string | null;
  rowNumber: number;
}>;

export type ParsedTcgplayerExport = Readonly<{
  kind: "parsed";
  surface: ChannelExportSurface;
  header: readonly string[];
  conditionColumn: "present" | "absent";
  parsedRowCount: number;
  completeness: "unverified";
  rows: readonly TcgplayerParsedExportRow[];
  /** Absent where the reader did not report them, which is not the same as an empty list. */
  customListings?: readonly TcgplayerCustomListing[];
}>;

export type TcgplayerExportParseResult =
  | ParsedTcgplayerExport
  | Readonly<{ kind: "refused"; reason: TcgplayerRowRefusalReason }>;

export type TcgplayerExportParseDiagnostics = Readonly<{
  parsed: ParsedTcgplayerExport;
  customListingRowCount: number;
  customListings: readonly TcgplayerCustomListing[];
}>;

export type ChannelInventorySnapshot = Readonly<{
  snapshotId: string;
  snapshotGeneration: number;
  connectionId: string;
  providerKey: "tcgplayer";
  surface: ChannelExportSurface;
  parsedRowCount: number;
  completeness: "unverified";
  ingestedAt: string;
  capturedAt: string;
  capturedAtSource: "operator-declared" | "ingest" | "connector-captured";
}>;

export type ChannelInventorySnapshotRow = TcgplayerParsedExportRow &
  Readonly<{
    snapshotId: string;
    snapshotGeneration: number;
    connectionId: string;
    providerKey: "tcgplayer";
    surface: ChannelExportSurface;
    currency: "USD";
    ingestedAt: string;
    capturedAt: string;
    capturedAtSource: ChannelInventorySnapshot["capturedAtSource"];
  }>;

export const tcgplayerLocalRefusalReasons = [
  "provider-catalog-item-reference-unlinked",
  "provider-catalog-item-reference-ambiguous",
  "provider-product-reference-unlinked",
  "provider-product-reference-ambiguous",
  "provider-reference-wrong-family",
  "staged-basis-row-absent",
  "staged-pending-delta-unknown",
  "price-unresolvable",
  "price-not-cents-exact",
  "currency-not-usd",
  "condition-identity-ambiguous",
] as const;
export type TcgplayerLocalRefusalReason = (typeof tcgplayerLocalRefusalReasons)[number];

export const channelSyncRunMemberKinds = ["composed", "already-satisfied", "refused"] as const;
export type ChannelSyncRunMemberKind = (typeof channelSyncRunMemberKinds)[number];

export type TcgplayerComposedCsvRow = Readonly<Record<string, string>>;

type ChannelSyncRunMemberCommon = Readonly<{
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  reservationId: string;
  channelListingId: string;
  listingId: string;
  desiredStateSequence: number;
  listingRevision: number;
  payloadDigest: string;
  ordinal: number;
}>;

export type ChannelSyncRunComposedMember = ChannelSyncRunMemberCommon &
  Readonly<{
    memberKind: "composed";
    externalKey: string;
    conditionText: string | null;
    /** Null only in a connector-readback run, whose basis is the seller's own Staged read. */
    basisSnapshotId: string | null;
    basisSnapshotGeneration: number | null;
    basisTotalQuantity: number;
    basisPriceAmountMinor: number;
    targetQuantity: number;
    targetPriceAmountMinor: number;
    csvRow: TcgplayerComposedCsvRow;
    refusalReason: null;
    mappingDimension: null;
    mappingSourceKey: null;
  }>;

export type ChannelSyncRunAlreadySatisfiedMember = ChannelSyncRunMemberCommon &
  Readonly<{
    memberKind: "already-satisfied";
    externalKey: string;
    conditionText: string | null;
    /** Null only in a connector-readback run, whose basis is the seller's own Staged read. */
    basisSnapshotId: string | null;
    basisSnapshotGeneration: number | null;
    basisTotalQuantity: number;
    basisPriceAmountMinor: number;
    targetQuantity: number;
    targetPriceAmountMinor: number;
    csvRow: null;
    refusalReason: null;
    mappingDimension: null;
    mappingSourceKey: null;
    providerAction: "not-attempted-already-satisfied";
  }>;

export type ChannelSyncRunRefusedMember = ChannelSyncRunMemberCommon &
  Readonly<{
    memberKind: "refused";
    externalKey: string | null;
    conditionText: string | null;
    basisSnapshotId: string | null;
    basisSnapshotGeneration: number | null;
    basisTotalQuantity: number | null;
    basisPriceAmountMinor: number | null;
    targetQuantity: number | null;
    targetPriceAmountMinor: number | null;
    csvRow: null;
    refusalReason: TcgplayerLocalRefusalReason;
    mappingDimension: "category" | "condition" | "attribute" | null;
    mappingSourceKey: string | null;
  }>;

export type ChannelSyncRunMember =
  | ChannelSyncRunComposedMember
  | ChannelSyncRunAlreadySatisfiedMember
  | ChannelSyncRunRefusedMember;

/**
 * `staged-applied`: a connector-readback run whose Staged readback proved the upload, with no move sent;
 * it is never a Live result. `awaiting-live-verification`: the server journaled the run's one Move to
 * Live before the move was sent; only a Live readback settles it `applied`.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export const channelSyncRunStates = [
  "composed",
  "claimed",
  "awaiting-verification",
  "awaiting-live-verification",
  "applied",
  "validation-rejected",
  "application-unknown",
  "superseded",
  "stale-basis",
  "abandoned",
  "staged-applied",
] as const;
export type ChannelSyncRunState = (typeof channelSyncRunStates)[number];

export const channelSyncRunTriggers = [
  "compose",
  "claim",
  "release",
  "report-upload-attempted",
  "report-validation-cancelled",
  "verify",
  "supersede",
  "observe-newer-basis",
  "reservation-lease-expired",
  "verify-staged",
  "admit-move",
  "verify-live",
] as const;
export type ChannelSyncRunTrigger = (typeof channelSyncRunTriggers)[number];

export const channelSyncRunTerminalStates = channelSyncRunStates.slice(4) as readonly Exclude<
  ChannelSyncRunState,
  "composed" | "claimed" | "awaiting-verification" | "awaiting-live-verification"
>[];

/** The run's one journaled Live move and, once settled, the Live readback verdict that decided it. */
export type ChannelSyncRunLiveMove = Readonly<{
  moveAttemptedAt: string;
  liveReadback: TcgplayerLiveMoveReadbackVerdict | null;
}>;

export type ManualClaimLeasePolicySnapshot = Readonly<{
  policyKey: "channels.tcgplayer-manual-claim-lease";
  value: Readonly<{ leaseMs: number }>;
  source: "policy" | "fallback";
  documentId: string | null;
  effectiveFrom: string | null;
  effectiveUntil: string | null;
  resolvedAt: string;
  digest: string;
}>;

export type ChannelSyncRun = Readonly<{
  runId: string;
  revision: number;
  sequence: number;
  connectionId: string;
  providerKey: "tcgplayer";
  reservationId: string;
  claimant: ClaimedOperationClaimant;
  leaseExpiresAt: string;
  manualClaimLeasePolicySnapshot: ManualClaimLeasePolicySnapshot | null;
  state: ChannelSyncRunState;
  /**
   * `snapshot`: composed on the server from an ingested Staged snapshot.
   * `connector-readback`: composed by the seller's extension from its own Staged read and bound before
   * its first write; it has no snapshot, and its basis is identified only by the batch digest.
   */
  basisKind: ChannelSyncRunBasisKind;
  basisSnapshotId: string | null;
  basisSnapshotGeneration: number | null;
  basisDigest: string | null;
  verificationSnapshotId: string | null;
  verificationSnapshotGeneration: number | null;
  uploadAttemptedAt: string | null;
  uploadFileName: string | null;
  importSummary: TcgplayerImportSummary | null;
  stagedReadback: TcgplayerStagedImportReadbackVerdict | null;
  /** Present only once a Live move was admitted; never part of a composed or bound run. */
  liveMove?: ChannelSyncRunLiveMove;
  createdAt: string;
  updatedAt: string;
  membershipCompleteness:
    | Readonly<{ kind: "complete"; total: number }>
    | Readonly<{ kind: "bounded-incomplete"; reason: "member-count-or-digest-mismatch" }>;
  members: readonly ChannelSyncRunMember[];
}>;

export const channelSyncRunBasisKinds = ["snapshot", "connector-readback"] as const;
export type ChannelSyncRunBasisKind = (typeof channelSyncRunBasisKinds)[number];

export type ChannelSyncRunComposedEvent = DomainEvent<
  "channels.tcgplayer-sync-run.composed",
  Readonly<{ run: ChannelSyncRun; csvHeader: readonly string[] }>
>;

export type ChannelSyncRunTransitionedEvent = DomainEvent<
  "channels.tcgplayer-sync-run.transitioned",
  Readonly<{
    runId: string;
    reservationId: string;
    expectedRevision: number;
    fromState: ChannelSyncRunState;
    toState: ChannelSyncRunState;
    verificationSnapshotId: string | null;
    verificationSnapshotGeneration: number | null;
    uploadAttemptedAt: string | null;
    uploadFileName: string | null;
    importSummary: TcgplayerImportSummary | null;
    /** Absent from events recorded before connector-readback runs existed; decoded as null. */
    stagedReadback: TcgplayerStagedImportReadbackVerdict | null;
    /** Present only on the settlement of an admitted Live move. */
    liveReadback?: TcgplayerLiveMoveReadbackVerdict;
  }>
>;

/**
 * The run's one Live move, journaled before the move is sent and never twice: it records the Staged
 * readback that proved the upload and moves the run to `awaiting-live-verification`.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export type ChannelSyncRunMoveAdmittedEvent = DomainEvent<
  "channels.tcgplayer-sync-run.move-admitted",
  Readonly<{
    runId: string;
    reservationId: string;
    expectedRevision: number;
    stagedReadback: Extract<TcgplayerStagedImportReadbackVerdict, { kind: "applied" }>;
    moveAttemptedAt: string;
  }>
>;

/** A connector-readback run, bound in `awaiting-verification` with its upload attempt recorded before any write. */
export type ChannelSyncRunConnectorBoundEvent = DomainEvent<
  "channels.tcgplayer-sync-run.connector-bound",
  Readonly<{ run: ChannelSyncRun; csvHeader: readonly string[] }>
>;

export type ChannelSyncRunEvent =
  | ChannelSyncRunComposedEvent
  | ChannelSyncRunTransitionedEvent
  | ChannelSyncRunConnectorBoundEvent
  | ChannelSyncRunMoveAdmittedEvent;

export type TcgplayerImportSummary = Readonly<{
  fileName: string;
  dateImportedText: string;
  numberOfProducts: number;
  recordedAt: string;
}>;

export type StagedImportBatch = Readonly<{
  runId: string;
  reservationId: string;
  header: readonly string[];
  rows: readonly TcgplayerComposedCsvRow[];
  csv: string;
}>;

export type ChannelSyncRunRefusal =
  | "invalid-input"
  | "staged-basis-unavailable"
  | "staged-basis-stale"
  | "run-outstanding"
  | "unknown-run"
  | "no-attempt-outstanding"
  | "stale-fence"
  | "terminal"
  | "illegal-transition";

export class ChannelSyncRunError extends Error {
  public constructor(
    public readonly code: ChannelSyncRunRefusal,
    message: string = code,
  ) {
    super(message);
    this.name = "ChannelSyncRunError";
  }
}

/** The newest change Chase Sets moved to Live for one listing through the seller's extension. */
export type ExtensionLiveChange = Readonly<{
  channelListingId: string;
  materialIdentity: string;
  /** When a Live readback proved the change; null while its result is unproven. */
  provenAt: string | null;
  priceAmountMinor: number;
  quantity: number;
}>;
