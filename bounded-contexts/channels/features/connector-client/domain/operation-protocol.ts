import {
  connectorJournalMemberLimit,
  outboundOperationKinds,
  type ClaimedSubjectOutcome,
  type ClaimedSubjectOperation,
  type ClaimedOperationReservation,
  type OutboundOperationKind,
  type OutboundOperationPayload,
} from "../../outbound-sync/domain/contracts";
import {
  assertClaimedOperationOutcome,
  assertOutboundOperationPayload,
  canonicalJson,
} from "../../outbound-sync/domain/validation";
import { assertChannelListingDelistDirective } from "../../listing-composition/domain/codecs";
import { assertChannelProviderIdentity } from "../../publication-port/domain/validation";
import { assertConnectorRunSettlement, type ConnectorRunSettlement } from "../../connector-feed/domain/run-settlement";
import type { ConnectorReport } from "../../connector-feed/domain/transport";
import { utcInstant, safeRevision } from "./extension-records";
import {
  assertClaimedOrderPullOutcome,
  assertOrderPullPayloadStructure,
  type OrderPullPayload,
} from "../../outbound-sync/domain/order-pull-codec";
import { canaryReservationPrefix } from "../../outbound-sync/domain/ready-to-ship-canary";
import {
  assertHandoffOutcome,
  browserCheckpointDigest,
  parseOrderPullHandoff,
  type OrderPullHandoff,
} from "./order-pull-handoff";
import type { OrderPullExecution } from "./order-pull-execution";
import {
  assertClaimedLiveExportOutcome,
  assertLiveExportPayloadStructure,
  liveExportOperationKind,
  type LiveExportPayload,
} from "../../outbound-sync/domain/live-export-codec";
import {
  assertTrackingWriteBackPayload,
  assertShipWithoutTrackingPayload,
  isClaimedTrackingWriteBackOutcome,
  trackingWriteBackOperationKind,
  shipWithoutTrackingOperationKind,
  assertClaimedWriteBackOutcome,
  isClaimedShipWithoutTrackingOutcome,
} from "../../outbound-sync/domain/tracking-writeback-codec";
import type {
  ShipWithoutTrackingPayload,
  TrackingWriteBackPayload,
  WriteBackPayload,
} from "../../outbound-sync/domain/tracking-writeback-codec";
import { assertLiveExportHandoffOutcome, parseLiveExportHandoff, type LiveExportHandoff } from "./live-export-handoff";
import type { LiveExportExecution } from "./live-export-execution";
import type { TrackingWriteBackExecution } from "./tcgplayer-tracking-writeback-executor";
import type { StagedBasisReader, StagedBasisRun } from "./staged-basis";
import type { createConnectorRetentionStore } from "./connector-retention-store";
import {
  parseStagedImportLiveMoveReconciliation,
  parseStagedImportReconciliation,
  parseStagedImportTiming,
  type StagedImportLiveMoveReconciliation,
  type StagedImportReconciliation,
  type StagedImportReconciliationRead,
  type StagedImportTiming,
  type StagedImportPreparation,
  type StagedImportSend,
} from "./staged-import-dispatch";
import { OperationProtocolError, identifier, record, refuse } from "./operation-codec";
export { OperationProtocolError, identifier, record, refuse } from "./operation-codec";

export const operationStates = [
  "prepared",
  "dispatched",
  "receipt-captured",
  "outcome-unknown",
  "reported",
  "acked",
] as const;
export type OperationState = (typeof operationStates)[number];
export const journalLimit = connectorJournalMemberLimit;
export type ExecutorResult = Readonly<{
  outcomes: readonly ClaimedSubjectOutcome[];
  runSettlement?: ConnectorRunSettlement;
}>;
export type OperationAttempt = Readonly<{
  schemaVersion: 1;
  connectionId: string;
  revision: number;
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  reservationId: string;
  leaseExpiresAt: string;
  payloadDigest: string;
  state: OperationState;
  preparedAt: string;
  dispatchedAt?: string;
  receipt?: ExecutorResult;
  unknownReason?: "interrupted" | "unprovable-response" | "incomplete-rebind";
}> &
  (
    | Readonly<{
        operationKind: OutboundOperationKind;
        payload: OutboundOperationPayload;
        desiredStateSequence: number;
      }>
    | Readonly<{
        operationKind: "tcgplayer-order-pull";
        payload: OrderPullPayload;
        scheduleGeneration: number;
        handoff?: OrderPullHandoff;
      }>
    | Readonly<{
        operationKind: typeof liveExportOperationKind;
        payload: LiveExportPayload;
        scheduleGeneration: number;
        handoff?: LiveExportHandoff;
      }>
    | Readonly<{
        operationKind: typeof trackingWriteBackOperationKind;
        payload: TrackingWriteBackPayload;
      }>
    | Readonly<{
        operationKind: typeof shipWithoutTrackingOperationKind;
        payload: ShipWithoutTrackingPayload;
      }>
  );
export type LiveExportAttempt = Extract<OperationAttempt, { operationKind: typeof liveExportOperationKind }>;
export type OperationReservation = Readonly<{
  schemaVersion: 1;
  connectionId: string;
  revision: number;
  reservationId: string;
  executorKey: string;
  pairingId?: string;
  stagedImport?: StagedImportTiming;
  stagedReconciliation?: StagedImportReconciliation;
  /** Present once a Move to Live was journaled; the reservation then reconciles only on Live. */
  liveMoveReconciliation?: StagedImportLiveMoveReconciliation;
  reservedAt: string;
  leaseExpiresAt: string;
  memberOperationIds: readonly string[];
  phase: OperationState;
  reportEnvelope?: ConnectorReport;
  reportedAt?: string;
  ackedAt?: string;
  serverAckedAt?: string;
  lastRefusal?: "transport" | "authorization" | "stale-fence" | "invalid-result";
}>;
export type OperationUnit = Readonly<{ reservation: OperationReservation; members: readonly OperationAttempt[] }>;

export function canRetryAbandoned(
  prior: OperationAttempt,
  next: OperationAttempt | ClaimedSubjectOperation,
  reservation: OperationReservation | undefined,
) {
  const reported = reservation?.reportEnvelope?.outcomes.find((item) => item.operationId === prior.operationId);
  return (
    prior.operationId === next.operationId &&
    prior.state === "acked" &&
    !prior.unknownReason &&
    !("handoff" in prior && prior.handoff) &&
    reservation?.reservationId === prior.reservationId &&
    reservation.phase === "acked" &&
    !reservation.reportEnvelope?.runSettlement &&
    // A tracking or letter update reported as not attempted sent nothing, even where it first read the order.
    (reported?.outcome.kind === "not-attempted" ||
      (reported?.outcome.kind === "abandoned" &&
        (neverDispatched(prior, reservation) || stagedRefusedBeforeWrite(prior, reservation, reported)))) &&
    next.claimGeneration > prior.claimGeneration &&
    next.attemptId !== prior.attemptId
  );
}

function neverDispatched(prior: OperationAttempt, reservation: OperationReservation) {
  return !prior.dispatchedAt && !prior.receipt && !reservation.stagedImport;
}

/**
 * A run-less Staged hold or release reached only through the send handle's own pre-write proof, which
 * alone saves `released` timing without a run settlement; a completed bracket always carries one.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12623
 */
function stagedRefusedBeforeWrite(
  prior: OperationAttempt,
  reservation: OperationReservation,
  reported: ConnectorReport["outcomes"][number],
) {
  return (
    reservation.stagedImport?.state === "released" &&
    !prior.receipt?.runSettlement &&
    (!prior.receipt ||
      (prior.receipt.outcomes.length === 1 && canonicalJson(prior.receipt.outcomes[0]) === canonicalJson(reported)))
  );
}

// Only owner acceptance can change when the producer re-reserves a queued pull.
export function refreshedPullMembership(prior: OperationAttempt, next: OperationAttempt | ClaimedSubjectOperation) {
  if (
    prior.operationKind !== "tcgplayer-order-pull" ||
    next.operationKind !== "tcgplayer-order-pull" ||
    prior.payload.canary ||
    next.payload.canary ||
    prior.scheduleGeneration !== next.scheduleGeneration ||
    prior.payloadDigest === next.payloadDigest ||
    canonicalJson(prior.payload.work.acceptedReferences) === canonicalJson(next.payload.work.acceptedReferences)
  )
    return false;
  const work = { ...prior.payload.work, acceptedReferences: next.payload.work.acceptedReferences };
  return canonicalJson({ ...prior.payload, work }) === canonicalJson(next.payload);
}

export function unstartedStagedAdmission(row: OperationReservation, members: readonly OperationAttempt[]) {
  return (
    row.phase === "prepared" &&
    row.stagedImport?.state === "admitted" &&
    row.stagedImport.lastStart === null &&
    row.stagedImport.requestIndex === 0 &&
    row.memberOperationIds.every((id) =>
      members.some(
        (member) =>
          member.operationId === id && member.reservationId === row.reservationId && member.state === "prepared",
      ),
    )
  );
}
/** Composition ports a registered executor may close over; per-claim custody arrives through dispatch. */
export type ConnectorExecutorPorts = Readonly<{
  retentionStore: Pick<ReturnType<typeof createConnectorRetentionStore>, "write" | "read" | "accept">;
  clock: Readonly<{ now(): number }>;
  messageAccess?: () => Promise<"granted" | "required" | undefined>;
}>;
export type ConnectorExecutor = Readonly<{
  key: string;
  accepts: readonly (readonly [
    (
      | OutboundOperationKind
      | "tcgplayer-order-pull"
      | typeof liveExportOperationKind
      | typeof trackingWriteBackOperationKind
      | typeof shipWithoutTrackingOperationKind
    ),
    OutboundOperationPayload["kind"] | "order-pull" | "live-export" | "tracking-writeback" | "ship-without-tracking",
  ])[];
  unit: "operation" | "reservation";
  dispatchDeadlineMs: number;
  readyToShipCanary?: true;
  providerRequests?: "tcgplayer-staged-import";
  /** A staged-import executor's provider origin; the dispatch handle refuses every other origin. */
  providerOrigin?: string;
  stagedBasis?: StagedBasisReader;
  prepare(
    unit: OperationUnit,
    run?: StagedBasisRun,
  ): Promise<
    | Readonly<{ ready: true; stagedImport?: StagedImportPreparation }>
    | Readonly<{ ready: false; result: ExecutorResult }>
  >;
  dispatchOnce(
    unit: OperationUnit,
    signal: AbortSignal,
    pull?: OrderPullExecution,
    stagedImport?: StagedImportSend,
    liveExport?: LiveExportExecution,
    trackingWriteBack?: TrackingWriteBackExecution,
  ): Promise<ExecutorResult>;
  reconcileAmbiguous?(
    unit: OperationUnit,
    pull?: OrderPullExecution,
    liveExport?: LiveExportExecution,
    stagedImport?: StagedImportReconciliationRead,
  ): Promise<ExecutorResult | null>;
}>;

function positive(value: unknown): void {
  if (!safeRevision(value) || value < 1) refuse();
}
function instant(value: unknown): void {
  if (!utcInstant(value)) refuse();
}
function digest(value: unknown): void {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) refuse();
}
function state(value: unknown): void {
  if (!operationStates.some((candidate) => candidate === value)) refuse();
}
function payload(
  value: unknown,
  kind: unknown,
): asserts value is OutboundOperationPayload | OrderPullPayload | LiveExportPayload | WriteBackPayload {
  if (kind === "tcgplayer-order-pull") {
    assertOrderPullPayloadStructure(value);
    return;
  }
  if (kind === liveExportOperationKind) {
    try {
      assertLiveExportPayloadStructure(value);
    } catch {
      refuse();
    }
    return;
  }
  if (kind === trackingWriteBackOperationKind) {
    assertTrackingWriteBackPayload(value);
    return;
  }
  if (kind === shipWithoutTrackingOperationKind) {
    assertShipWithoutTrackingPayload(value);
    return;
  }
  if (!outboundOperationKinds.some((candidate) => candidate === kind)) refuse();
  assertOutboundOperationPayload(value, kind as OutboundOperationKind, assertChannelListingDelistDirective);
}
export async function browserPayloadDigest(
  value: OutboundOperationPayload | OrderPullPayload | LiveExportPayload | WriteBackPayload,
  crypto: Crypto = globalThis.crypto,
): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(value)));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function parseExecutorResult(value: unknown): ExecutorResult {
  const row = record(value, ["outcomes"], ["runSettlement"]);
  if (!Array.isArray(row.outcomes) || row.outcomes.length < 1 || row.outcomes.length > journalLimit) refuse();
  const ids = new Set<string>();
  for (const outcome of row.outcomes) {
    if (outcome && typeof outcome === "object" && "operationKind" in outcome) {
      if (outcome.operationKind === liveExportOperationKind) {
        try {
          assertClaimedLiveExportOutcome(outcome);
        } catch {
          refuse();
        }
      } else if (
        outcome.operationKind === trackingWriteBackOperationKind ||
        outcome.operationKind === shipWithoutTrackingOperationKind
      ) {
        try {
          assertClaimedWriteBackOutcome(outcome);
        } catch {
          refuse();
        }
      } else assertClaimedOrderPullOutcome(outcome);
    } else {
      assertClaimedOperationOutcome(outcome);
      if (new TextEncoder().encode(canonicalJson(outcome)).length > 16384) refuse();
    }
    if (ids.has(outcome.operationId)) refuse();
    ids.add(outcome.operationId);
  }
  if (Object.hasOwn(row, "runSettlement")) assertConnectorRunSettlement(row.runSettlement);
  return structuredClone(row) as ExecutorResult;
}
export function parseOperationAttempt(value: unknown): OperationAttempt {
  const row = record(
    value,
    [
      "schemaVersion",
      "connectionId",
      "revision",
      "operationId",
      "attemptId",
      "claimGeneration",
      "reservationId",
      "leaseExpiresAt",
      "operationKind",
      "payload",
      "payloadDigest",
      "state",
      "preparedAt",
    ],
    ["dispatchedAt", "receipt", "unknownReason", "desiredStateSequence", "scheduleGeneration", "handoff"],
  );
  if (row.schemaVersion !== 1) throw new OperationProtocolError("upgrade-required");
  if (!safeRevision(row.revision)) refuse();
  for (const key of ["connectionId", "operationId", "attemptId", "reservationId"]) identifier(row[key]);
  positive(row.claimGeneration);
  if (row.operationKind === "tcgplayer-order-pull" || row.operationKind === liveExportOperationKind) {
    if (Object.hasOwn(row, "desiredStateSequence")) refuse();
    positive(row.scheduleGeneration);
  } else if (
    row.operationKind === trackingWriteBackOperationKind ||
    row.operationKind === shipWithoutTrackingOperationKind
  ) {
    if (
      Object.hasOwn(row, "desiredStateSequence") ||
      Object.hasOwn(row, "scheduleGeneration") ||
      Object.hasOwn(row, "handoff")
    )
      refuse();
  } else {
    if (Object.hasOwn(row, "scheduleGeneration") || Object.hasOwn(row, "handoff")) refuse();
    positive(row.desiredStateSequence);
  }
  instant(row.leaseExpiresAt);
  instant(row.preparedAt);
  state(row.state);
  digest(row.payloadDigest);
  payload(row.payload, row.operationKind);
  if (
    String(row.reservationId).startsWith(canaryReservationPrefix) !==
    (row.payload.kind === "order-pull" && Boolean(row.payload.canary))
  )
    refuse();
  if (row.payload.kind === "order-pull") {
    if (row.payload.connectionId !== row.connectionId) refuse();
    if (
      row.payload.canary &&
      (row.claimGeneration !== 1 ||
        row.scheduleGeneration !== 1 ||
        String(row.leaseExpiresAt) > row.payload.canary.expiresAt)
    )
      refuse();
    if (Object.hasOwn(row, "handoff")) parseOrderPullHandoff(row.handoff, row.payload);
    if (row.state === "prepared" && row.handoff !== undefined) refuse();
  }
  if (row.payload.kind === "live-export") {
    if (row.payload.connectionId !== row.connectionId || row.payload.scheduleGeneration !== row.scheduleGeneration)
      refuse();
    if (Object.hasOwn(row, "handoff")) parseLiveExportHandoff(row.handoff, row.payload);
    if (row.state === "prepared" && row.handoff !== undefined) refuse();
  }
  if (Object.hasOwn(row, "dispatchedAt")) instant(row.dispatchedAt);
  if (Object.hasOwn(row, "receipt")) parseExecutorResult(row.receipt);
  if (
    Object.hasOwn(row, "unknownReason") &&
    !["interrupted", "unprovable-response", "incomplete-rebind"].includes(String(row.unknownReason))
  )
    refuse();
  if (
    row.state === "prepared" &&
    (row.dispatchedAt !== undefined || row.receipt !== undefined || row.unknownReason !== undefined)
  )
    refuse();
  if (
    ["dispatched", "outcome-unknown", "receipt-captured"].includes(String(row.state)) &&
    row.dispatchedAt === undefined
  )
    refuse();
  if (row.state === "receipt-captured" && row.receipt === undefined) refuse();
  if (row.state === "outcome-unknown" && row.unknownReason === undefined) refuse();
  return structuredClone(row) as OperationAttempt;
}
export function parseOperationReservation(value: unknown): OperationReservation {
  const row = record(
    value,
    [
      "schemaVersion",
      "connectionId",
      "revision",
      "reservationId",
      "executorKey",
      "reservedAt",
      "leaseExpiresAt",
      "memberOperationIds",
      "phase",
    ],
    [
      "reportEnvelope",
      "reportedAt",
      "ackedAt",
      "serverAckedAt",
      "lastRefusal",
      "pairingId",
      "stagedImport",
      "stagedReconciliation",
      "liveMoveReconciliation",
    ],
  );
  if (row.schemaVersion !== 1) throw new OperationProtocolError("upgrade-required");
  if (!safeRevision(row.revision)) refuse();
  for (const key of ["connectionId", "reservationId", "executorKey"]) identifier(row[key]);
  if (Object.hasOwn(row, "pairingId")) identifier(row.pairingId);
  if (Object.hasOwn(row, "stagedImport")) parseStagedImportTiming(row.stagedImport);
  // Reconciliation evidence exists only beside the floor timing it was journaled under.
  if (Object.hasOwn(row, "stagedReconciliation")) {
    if (!Object.hasOwn(row, "stagedImport")) refuse();
    parseStagedImportReconciliation(row.stagedReconciliation);
  }
  // Live move evidence follows a journaled Staged bracket, never stands alone.
  if (Object.hasOwn(row, "liveMoveReconciliation")) {
    if (!Object.hasOwn(row, "stagedReconciliation")) refuse();
    parseStagedImportLiveMoveReconciliation(row.liveMoveReconciliation);
  }
  instant(row.reservedAt);
  instant(row.leaseExpiresAt);
  state(row.phase);
  if (
    !Array.isArray(row.memberOperationIds) ||
    row.memberOperationIds.length < 1 ||
    row.memberOperationIds.length > journalLimit
  )
    refuse();
  row.memberOperationIds.forEach(identifier);
  if (new Set(row.memberOperationIds).size !== row.memberOperationIds.length) refuse();
  if (Object.hasOwn(row, "reportEnvelope")) {
    const envelope = record(row.reportEnvelope, ["reservationId", "outcomes"], ["runSettlement"]);
    if (envelope.reservationId !== row.reservationId) refuse();
    parseExecutorResult({
      outcomes: envelope.outcomes,
      ...(Object.hasOwn(envelope, "runSettlement") ? { runSettlement: envelope.runSettlement } : {}),
    });
  }
  if (Object.hasOwn(row, "reportedAt")) instant(row.reportedAt);
  if (Object.hasOwn(row, "ackedAt")) instant(row.ackedAt);
  if (Object.hasOwn(row, "serverAckedAt")) {
    if (row.phase !== "acked") refuse();
    instant(row.serverAckedAt);
    if (Date.parse(String(row.serverAckedAt)) < Date.parse(String(row.reservedAt))) refuse();
  }
  if (
    Object.hasOwn(row, "lastRefusal") &&
    !["transport", "authorization", "stale-fence", "invalid-result"].includes(String(row.lastRefusal))
  )
    refuse();
  if (["reported", "acked"].includes(String(row.phase)) && (!row.reportEnvelope || !row.reportedAt)) refuse();
  if (row.phase === "acked" && !row.ackedAt) refuse();
  return structuredClone(row) as OperationReservation;
}
export async function parseOperationClaim(
  value: unknown,
  connectionId: string,
): Promise<ClaimedOperationReservation<ClaimedSubjectOperation>> {
  const row = record(value, [
    "reservationId",
    "connectionId",
    "providerIdentity",
    "claimant",
    "reservedAt",
    "leaseExpiresAt",
    "operations",
  ]);
  identifier(row.reservationId);
  if (row.connectionId !== connectionId) refuse();
  assertChannelProviderIdentity(row.providerIdentity);
  const claimant = record(row.claimant, ["claimantKind", "claimantId"]);
  if (claimant.claimantKind !== "connector") refuse();
  identifier(claimant.claimantId);
  instant(row.reservedAt);
  instant(row.leaseExpiresAt);
  if (Date.parse(String(row.reservedAt)) >= Date.parse(String(row.leaseExpiresAt))) refuse();
  if (!Array.isArray(row.operations) || row.operations.length < 1) refuse();
  if (row.operations.length > journalLimit) throw new OperationProtocolError("incomplete-authority");
  const ids = new Set<string>();
  for (const member of row.operations) {
    if (
      String(row.reservationId).startsWith(canaryReservationPrefix) &&
      !(member && typeof member === "object" && member.operationKind === "tcgplayer-order-pull")
    )
      refuse();
    if (member && typeof member === "object" && member.operationKind === liveExportOperationKind) {
      const operation = record(member, [
        "operationId",
        "attemptId",
        "claimGeneration",
        "connectionId",
        "providerIdentity",
        "subject",
        "operationKind",
        "exportId",
        "scheduleGeneration",
        "payload",
        "payloadDigest",
        "enqueuedAt",
      ]);
      if (
        row.operations.length !== 1 ||
        operation.connectionId !== connectionId ||
        canonicalJson(operation.providerIdentity) !== canonicalJson(row.providerIdentity)
      )
        refuse();
      for (const key of ["operationId", "attemptId"]) identifier(operation[key]);
      positive(operation.claimGeneration);
      positive(operation.scheduleGeneration);
      instant(operation.enqueuedAt);
      const subject = record(operation.subject, ["kind", "connectionId"]);
      if (subject.kind !== "connection" || subject.connectionId !== connectionId) refuse();
      payload(operation.payload, operation.operationKind);
      if (
        operation.payload.kind !== "live-export" ||
        operation.payload.connectionId !== connectionId ||
        operation.payload.exportId !== operation.exportId ||
        operation.payload.scheduleGeneration !== operation.scheduleGeneration ||
        (await browserPayloadDigest(operation.payload)) !== operation.payloadDigest
      )
        refuse();
      continue;
    }
    if (member && typeof member === "object" && member.operationKind === "tcgplayer-order-pull") {
      const operation = record(member, [
        "operationId",
        "attemptId",
        "claimGeneration",
        "connectionId",
        "providerIdentity",
        "subject",
        "operationKind",
        "pullId",
        "scheduleGeneration",
        "payload",
        "payloadDigest",
        "enqueuedAt",
      ]);
      if (
        row.operations.length !== 1 ||
        operation.connectionId !== connectionId ||
        canonicalJson(operation.providerIdentity) !== canonicalJson(row.providerIdentity)
      )
        refuse();
      for (const key of ["operationId", "attemptId"]) identifier(operation[key]);
      positive(operation.claimGeneration);
      positive(operation.scheduleGeneration);
      instant(operation.enqueuedAt);
      const subject = record(operation.subject, ["kind", "connectionId"]);
      if (subject.kind !== "connection" || subject.connectionId !== connectionId) refuse();
      assertOrderPullPayloadStructure(operation.payload);
      if (
        Boolean(operation.payload.canary) !== String(row.reservationId).startsWith(canaryReservationPrefix) ||
        (operation.payload.canary &&
          (operation.claimGeneration !== 1 ||
            operation.scheduleGeneration !== 1 ||
            claimant.claimantId !== operation.payload.canary.target.pairingId ||
            String(row.leaseExpiresAt) > operation.payload.canary.expiresAt))
      )
        refuse();
      if (
        operation.payload.connectionId !== connectionId ||
        operation.payload.pullId !== operation.pullId ||
        (await browserCheckpointDigest(operation.payload)) !== operation.payload.checkpointDigest ||
        (await browserPayloadDigest(operation.payload)) !== operation.payloadDigest
      )
        refuse();
      continue;
    }
    if (
      member &&
      typeof member === "object" &&
      (member.operationKind === trackingWriteBackOperationKind ||
        member.operationKind === shipWithoutTrackingOperationKind)
    ) {
      const operation = record(member, [
        "operationId",
        "attemptId",
        "claimGeneration",
        "connectionId",
        "providerIdentity",
        "subject",
        "operationKind",
        "packageId",
        "recordId",
        "externalOrderReference",
        "payload",
        "payloadDigest",
        "enqueuedAt",
      ]);
      if (
        operation.connectionId !== connectionId ||
        canonicalJson(operation.providerIdentity) !== canonicalJson(row.providerIdentity)
      )
        refuse();
      for (const key of ["operationId", "attemptId", "packageId", "recordId", "externalOrderReference"])
        identifier(operation[key]);
      positive(operation.claimGeneration);
      instant(operation.enqueuedAt);
      const subject = record(operation.subject, ["kind", "connectionId"]);
      if (subject.kind !== "connection" || subject.connectionId !== connectionId) refuse();
      if (operation.operationKind === trackingWriteBackOperationKind) assertTrackingWriteBackPayload(operation.payload);
      else assertShipWithoutTrackingPayload(operation.payload);
      if (
        operation.payload.connectionId !== connectionId ||
        operation.payload.packageId !== operation.packageId ||
        operation.payload.recordId !== operation.recordId ||
        operation.payload.externalOrderReference !== operation.externalOrderReference ||
        (await browserPayloadDigest(operation.payload)) !== operation.payloadDigest
      )
        refuse();
      continue;
    }
    const operation = record(member, [
      "operationId",
      "attemptId",
      "claimGeneration",
      "connectionId",
      "providerIdentity",
      "channelListingId",
      "listingId",
      "operationKind",
      "listingRevision",
      "desiredStateSequence",
      "payload",
      "payloadDigest",
      "sourceOccurredAt",
      "enqueuedAt",
    ]);
    for (const key of ["operationId", "attemptId", "channelListingId", "listingId"]) identifier(operation[key]);
    if (
      operation.connectionId !== connectionId ||
      canonicalJson(operation.providerIdentity) !== canonicalJson(row.providerIdentity) ||
      ids.has(operation.operationId as string)
    )
      refuse();
    ids.add(operation.operationId as string);
    positive(operation.claimGeneration);
    positive(operation.listingRevision);
    positive(operation.desiredStateSequence);
    instant(operation.sourceOccurredAt);
    instant(operation.enqueuedAt);
    digest(operation.payloadDigest);
    payload(operation.payload, operation.operationKind);
    if (
      operation.payload.kind === "draft" &&
      (operation.payload.draft.channelListingId !== operation.channelListingId ||
        operation.payload.draft.listingRevision !== operation.listingRevision)
    )
      refuse();
    if ((await browserPayloadDigest(operation.payload)) !== operation.payloadDigest) refuse();
  }
  return structuredClone(row) as ClaimedOperationReservation<ClaimedSubjectOperation>;
}
export function assertTotalResult(result: ExecutorResult, members: readonly OperationAttempt[]): void {
  parseExecutorResult(result);
  if (result.outcomes.length !== members.length) refuse();
  for (const member of members) {
    const outcome = result.outcomes.find((candidate) => candidate.operationId === member.operationId);
    if (!outcome || outcome.attemptId !== member.attemptId || outcome.claimGeneration !== member.claimGeneration)
      refuse();
    if (member.operationKind === "tcgplayer-order-pull") {
      if (
        !("operationKind" in outcome) ||
        outcome.operationKind !== "tcgplayer-order-pull" ||
        outcome.payloadDigest !== member.payloadDigest
      )
        refuse();
      assertHandoffOutcome(outcome, member.payload, member.handoff);
    } else if (member.operationKind === liveExportOperationKind) {
      if (
        !("operationKind" in outcome) ||
        outcome.operationKind !== liveExportOperationKind ||
        outcome.payloadDigest !== member.payloadDigest
      )
        refuse();
      assertLiveExportHandoffOutcome(outcome, member.payload, member.handoff);
    } else if (
      member.operationKind === trackingWriteBackOperationKind ||
      member.operationKind === shipWithoutTrackingOperationKind
    ) {
      if (
        (!isClaimedTrackingWriteBackOutcome(outcome) && !isClaimedShipWithoutTrackingOutcome(outcome)) ||
        outcome.operationKind !== member.operationKind ||
        outcome.payloadDigest !== member.payloadDigest ||
        outcome.recordId !== member.payload.recordId
      )
        refuse();
    } else if (
      "operationKind" in outcome ||
      outcome.desiredStateSequence !== ("desiredStateSequence" in member ? member.desiredStateSequence : 0)
    )
      refuse();
  }
}
export function nextRevision(revision: number): number {
  if (!safeRevision(revision) || revision === Number.MAX_SAFE_INTEGER)
    throw new OperationProtocolError("incomplete-authority");
  return revision + 1;
}
