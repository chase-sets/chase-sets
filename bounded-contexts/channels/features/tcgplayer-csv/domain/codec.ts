import type { DomainEventCodec } from "@chase-sets/event-core/codec";
import type { StoredEvent } from "@chase-sets/event-core/storage";
import {
  channelSyncRunMemberKinds,
  channelSyncRunStates,
  tcgplayerLocalRefusalReasons,
  type ChannelSyncRun,
  type ChannelSyncRunEvent,
  type ChannelSyncRunMember,
  type ChannelSyncRunMemberKind,
  type ChannelSyncRunState,
  type TcgplayerLocalRefusalReason,
} from "./contracts";
import {
  assertBoundedText,
  assertClosedRecord,
  assertManualClaimLeasePolicySnapshot,
  assertSafeInteger,
  assertTcgplayerImportSummary,
  assertTimezoneInstant,
} from "./validation";
import { decideChannelSyncRunTransition } from "./lifecycle";
import { isTcgplayerStagedImportReadbackVerdict } from "../../connector-client/domain/tcgplayer-staged-import-readback-verdict";
import { isTcgplayerLiveMoveReadbackVerdict } from "../../connector-client/domain/tcgplayer-live-move-readback-verdict";

export const channelSyncRunEventCodec: DomainEventCodec<ChannelSyncRunEvent> = {
  encode: (event) => ({ eventType: event.type, payload: event.data }),
  decode: (stored) => decodeChannelSyncRunEvent(stored),
};

function decodeChannelSyncRunEvent(stored: Pick<StoredEvent, "eventType" | "payload">): ChannelSyncRunEvent {
  if (stored.eventType === "channels.tcgplayer-sync-run.composed") {
    assertClosedRecord(stored.payload, ["run", "csvHeader"], "run composed event");
    const run = decodeSnapshotRun(stored.payload.run);
    if (
      !Array.isArray(stored.payload.csvHeader) ||
      !stored.payload.csvHeader.every((value) => typeof value === "string")
    ) {
      throw new Error("Run composed event csvHeader is invalid.");
    }
    if (run.state !== "composed" || run.revision !== 0) {
      throw new Error("Run composed event must contain the initial run state.");
    }
    return { type: stored.eventType, data: { run, csvHeader: stored.payload.csvHeader } };
  }
  if (stored.eventType === "channels.tcgplayer-sync-run.connector-bound") {
    assertClosedRecord(stored.payload, ["run", "csvHeader"], "run connector-bound event");
    const run = stored.payload.run;
    assertConnectorReadbackRun(run);
    assertConnectorReadbackHeader(stored.payload.csvHeader, run);
    return { type: stored.eventType, data: { run, csvHeader: stored.payload.csvHeader } };
  }
  if (stored.eventType === "channels.tcgplayer-sync-run.move-admitted") {
    assertClosedRecord(
      stored.payload,
      ["runId", "reservationId", "expectedRevision", "stagedReadback", "moveAttemptedAt"],
      "run move-admitted event",
    );
    assertBoundedText(stored.payload.runId, "runId");
    assertBoundedText(stored.payload.reservationId, "reservationId");
    assertSafeInteger(stored.payload.expectedRevision, 0, Number.MAX_SAFE_INTEGER, "expectedRevision");
    assertTimezoneInstant(stored.payload.moveAttemptedAt, "moveAttemptedAt");
    const stagedReadback = stored.payload.stagedReadback;
    // Only a Staged readback that proved the upload may admit its move. Issue: https://github.com/chase-sets/chase-sets/issues/12495
    if (!isTcgplayerStagedImportReadbackVerdict(stagedReadback) || stagedReadback.kind !== "applied")
      throw new Error("Run move admission needs an applied Staged readback.");
    return {
      type: stored.eventType,
      data: {
        runId: stored.payload.runId,
        reservationId: stored.payload.reservationId,
        expectedRevision: stored.payload.expectedRevision,
        stagedReadback,
        moveAttemptedAt: stored.payload.moveAttemptedAt,
      },
    };
  }
  if (stored.eventType === "channels.tcgplayer-sync-run.transitioned") {
    // Transitions recorded before connector-readback runs existed carry no stagedReadback key.
    const withVerdict =
      typeof stored.payload === "object" && stored.payload !== null && Object.hasOwn(stored.payload, "stagedReadback");
    // Only the settlement of an admitted Live move carries a Live readback.
    const withLive =
      typeof stored.payload === "object" && stored.payload !== null && Object.hasOwn(stored.payload, "liveReadback");
    assertClosedRecord(
      stored.payload,
      [
        "runId",
        "reservationId",
        "expectedRevision",
        "fromState",
        "toState",
        "verificationSnapshotId",
        "verificationSnapshotGeneration",
        "uploadAttemptedAt",
        "uploadFileName",
        "importSummary",
        ...(withVerdict ? ["stagedReadback"] : []),
        ...(withLive ? ["liveReadback"] : []),
      ],
      "run transitioned event",
    );
    const stagedReadback = withVerdict ? stored.payload.stagedReadback : null;
    const liveReadback = withLive ? stored.payload.liveReadback : undefined;
    assertBoundedText(stored.payload.runId, "runId");
    assertBoundedText(stored.payload.reservationId, "reservationId");
    assertSafeInteger(stored.payload.expectedRevision, 0, Number.MAX_SAFE_INTEGER, "expectedRevision");
    if (!isChannelSyncRunState(stored.payload.fromState) || !isChannelSyncRunState(stored.payload.toState)) {
      throw new Error("Run transition event state is invalid.");
    }
    const trigger = transitionTrigger(stored.payload);
    const decided = decideChannelSyncRunTransition(stored.payload.fromState, trigger, {
      verificationMatched: stored.payload.toState === "applied",
    });
    if (decided !== stored.payload.toState) throw new Error("Run transition event does not match the lifecycle.");
    if (stored.payload.verificationSnapshotId !== null)
      assertBoundedText(stored.payload.verificationSnapshotId, "verificationSnapshotId");
    if (stored.payload.verificationSnapshotGeneration !== null)
      assertSafeInteger(
        stored.payload.verificationSnapshotGeneration,
        1,
        Number.MAX_SAFE_INTEGER,
        "verificationSnapshotGeneration",
      );
    if ((stored.payload.verificationSnapshotId === null) !== (stored.payload.verificationSnapshotGeneration === null)) {
      throw new Error("Run transition verification fence is incomplete.");
    }
    if (stored.payload.uploadAttemptedAt !== null)
      assertTimezoneInstant(stored.payload.uploadAttemptedAt, "uploadAttemptedAt");
    if (stored.payload.uploadFileName !== null) assertBoundedText(stored.payload.uploadFileName, "uploadFileName", 256);
    if ((stored.payload.uploadAttemptedAt === null) !== (stored.payload.uploadFileName === null)) {
      throw new Error("Run transition upload evidence is incomplete.");
    }
    if (stored.payload.importSummary !== null) assertTcgplayerImportSummary(stored.payload.importSummary);
    if (stagedReadback !== null) {
      // A Staged readback verdict only settles a run whose upload attempt is already recorded.
      if (
        !isTcgplayerStagedImportReadbackVerdict(stagedReadback) ||
        (trigger !== "verify" && trigger !== "verify-staged") ||
        (trigger === "verify-staged" && stagedReadback.kind !== "applied") ||
        stored.payload.verificationSnapshotId !== null ||
        stored.payload.uploadAttemptedAt !== null ||
        // An applied verdict may settle application-unknown (a connector-readback run, whose Staged
        // evidence never derives a Live target); the codec has no run context, so only a non-applied
        // verdict with an applied target is refused here. Issue: https://github.com/chase-sets/chase-sets/issues/12495
        (stagedReadback.kind !== "applied" && stored.payload.toState === "applied") ||
        stagedReadback.kind === "basis-diverged"
      )
        throw new Error("Run transition Staged readback verdict is invalid.");
    }
    if (trigger === "verify-staged" && stagedReadback === null)
      throw new Error("A Staged-applied transition needs its Staged readback.");
    if (liveReadback !== undefined) {
      // The Live verdict alone decides an admitted move: applied exactly when the verdict is applied.
      if (
        !isTcgplayerLiveMoveReadbackVerdict(liveReadback) ||
        trigger !== "verify-live" ||
        stagedReadback !== null ||
        (liveReadback.kind === "applied") !== (stored.payload.toState === "applied")
      )
        throw new Error("Run transition Live readback verdict is invalid.");
    } else if (trigger === "verify-live" && stored.payload.toState === "applied")
      throw new Error("A Live result needs its Live readback.");
    if (trigger === "report-upload-attempted") {
      if (
        stored.payload.uploadAttemptedAt === null ||
        stored.payload.verificationSnapshotId !== null ||
        stored.payload.importSummary !== null
      ) {
        throw new Error("Upload transition evidence is invalid.");
      }
    } else if (trigger === "verify-live" || trigger === "verify-staged") {
      if (
        stored.payload.verificationSnapshotId !== null ||
        stored.payload.uploadAttemptedAt !== null ||
        stored.payload.importSummary !== null
      )
        throw new Error("Connector-readback transition carries unrelated evidence.");
    } else if (trigger === "verify") {
      if (
        stored.payload.verificationSnapshotId !== null &&
        (stored.payload.importSummary === null || stored.payload.uploadAttemptedAt !== null)
      ) {
        throw new Error("Verification transition evidence is invalid.");
      }
    } else if (
      stored.payload.verificationSnapshotId !== null ||
      stored.payload.uploadAttemptedAt !== null ||
      stored.payload.importSummary !== null
    ) {
      throw new Error("Run transition carries unrelated evidence.");
    }
    return {
      type: stored.eventType,
      data: {
        runId: stored.payload.runId,
        reservationId: stored.payload.reservationId,
        expectedRevision: stored.payload.expectedRevision,
        fromState: stored.payload.fromState,
        toState: stored.payload.toState,
        verificationSnapshotId: stored.payload.verificationSnapshotId,
        verificationSnapshotGeneration: stored.payload.verificationSnapshotGeneration,
        uploadAttemptedAt: stored.payload.uploadAttemptedAt,
        uploadFileName: stored.payload.uploadFileName,
        importSummary: stored.payload.importSummary,
        stagedReadback,
        ...(liveReadback !== undefined ? { liveReadback } : {}),
      },
    };
  }
  throw new Error("Unsupported Channel Sync Run event type.");
}

function isChannelSyncRunState(value: unknown): value is ChannelSyncRunState {
  return typeof value === "string" && channelSyncRunStates.some((state) => state === value);
}

function transitionTrigger(payload: Record<string, unknown>) {
  const from = payload.fromState;
  const to = payload.toState;
  if (from === "composed" && to === "claimed") return "claim" as const;
  if (from === "claimed" && to === "awaiting-verification") return "report-upload-attempted" as const;
  if (from === "claimed" && to === "validation-rejected") return "report-validation-cancelled" as const;
  if (from === "claimed" && to === "abandoned") return "release" as const;
  if ((from === "composed" || from === "claimed") && to === "stale-basis") return "observe-newer-basis" as const;
  if (from === "composed" && to === "superseded") return "supersede" as const;
  if (from === "awaiting-verification" && (to === "applied" || to === "application-unknown")) return "verify" as const;
  if (from === "awaiting-verification" && to === "staged-applied") return "verify-staged" as const;
  if (from === "awaiting-live-verification" && (to === "applied" || to === "application-unknown"))
    return "verify-live" as const;
  if ((from === "composed" || from === "claimed") && to === "abandoned") return "reservation-lease-expired" as const;
  if (from === "awaiting-verification" && to === "application-unknown") return "reservation-lease-expired" as const;
  throw new Error("Run transition event is illegal.");
}

// Composed events recorded before connector-readback runs existed carry only these keys.
const legacyRunKeys = [
  "runId",
  "revision",
  "sequence",
  "connectionId",
  "providerKey",
  "reservationId",
  "claimant",
  "leaseExpiresAt",
  "manualClaimLeasePolicySnapshot",
  "state",
  "basisSnapshotId",
  "basisSnapshotGeneration",
  "verificationSnapshotId",
  "verificationSnapshotGeneration",
  "uploadAttemptedAt",
  "uploadFileName",
  "importSummary",
  "createdAt",
  "updatedAt",
  "membershipCompleteness",
  "members",
] as const;
const runKeys = [...legacyRunKeys, "basisKind", "basisDigest", "stagedReadback"] as const;

/** A server-composed run, from either the legacy or the current composed-event shape. */
function decodeSnapshotRun(value: unknown): ChannelSyncRun {
  const legacy =
    typeof value === "object" && value !== null && !Array.isArray(value) && !Object.hasOwn(value, "basisKind");
  assertClosedRecord(value, legacy ? legacyRunKeys : runKeys, "channel sync run");
  if (Object.keys(value).length !== (legacy ? legacyRunKeys : runKeys).length)
    throw new Error("Channel Sync Run is not closed.");
  const run = (legacy ? { ...value, basisKind: "snapshot", basisDigest: null, stagedReadback: null } : value) as Record<
    keyof ChannelSyncRun,
    unknown
  >;
  if (run.basisKind !== "snapshot" || run.basisDigest !== null || run.stagedReadback !== null)
    throw new Error("Composed Channel Sync Run basis is invalid.");
  assertBoundedText(run.basisSnapshotId, "basisSnapshotId");
  assertSafeInteger(run.basisSnapshotGeneration, 1, Number.MAX_SAFE_INTEGER, "basisSnapshotGeneration");
  assertRunCommon(run);
  if (
    run.verificationSnapshotId !== null ||
    run.verificationSnapshotGeneration !== null ||
    run.uploadAttemptedAt !== null ||
    run.uploadFileName !== null ||
    run.importSummary !== null
  ) {
    throw new Error("Initial Channel Sync Run cannot contain later evidence.");
  }
  if (
    run.members.some(
      (member) =>
        member.memberKind !== "refused" &&
        (member.basisSnapshotId !== run.basisSnapshotId ||
          member.basisSnapshotGeneration !== run.basisSnapshotGeneration),
    )
  ) {
    throw new Error("Run composed event membership fences are invalid.");
  }
  return run;
}

/** The connector-readback filename is derived from the batch digest, never chosen by the extension. */
export function connectorReadbackUploadFileName(basisDigest: string): string {
  return `chase-sets-staged-${basisDigest.slice(0, 16)}.csv`;
}

/**
 * A connector-readback run is bound in `awaiting-verification` at revision 0 with its upload attempt
 * already recorded, holds only composed and already-satisfied members over no snapshot, and composes
 * at least one row: a batch with nothing to write is never bound.
 */
export function assertConnectorReadbackRun(value: unknown): asserts value is ChannelSyncRun {
  assertClosedRecord(value, runKeys, "channel sync run");
  if (Object.keys(value).length !== runKeys.length) throw new Error("Channel Sync Run is not closed.");
  const run = value as Record<keyof ChannelSyncRun, unknown>;
  if (
    run.basisKind !== "connector-readback" ||
    run.basisSnapshotId !== null ||
    run.basisSnapshotGeneration !== null ||
    typeof run.basisDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(run.basisDigest)
  )
    throw new Error("Connector-readback run basis is invalid.");
  assertRunCommon(run);
  if (
    run.state !== "awaiting-verification" ||
    run.revision !== 0 ||
    run.claimant.claimantKind !== "connector" ||
    run.verificationSnapshotId !== null ||
    run.verificationSnapshotGeneration !== null ||
    run.importSummary !== null ||
    run.stagedReadback !== null ||
    typeof run.uploadAttemptedAt !== "string" ||
    run.uploadFileName !== connectorReadbackUploadFileName(run.basisDigest)
  )
    throw new Error("Connector-readback run must be bound with only its upload attempt recorded.");
  assertTimezoneInstant(run.uploadAttemptedAt, "uploadAttemptedAt");
  if (Date.parse(run.uploadAttemptedAt) > Date.parse(run.leaseExpiresAt))
    throw new Error("Connector-readback run was bound after its lease.");
  if (
    run.members.some(
      (member) =>
        member.memberKind === "refused" || member.basisSnapshotId !== null || member.basisSnapshotGeneration !== null,
    ) ||
    !run.members.some((member) => member.memberKind === "composed")
  )
    throw new Error("Connector-readback run membership is invalid.");
}

/** Every composed CSV row carries exactly the pinned Staged header's columns. */
export function assertConnectorReadbackHeader(
  header: unknown,
  run: ChannelSyncRun,
): asserts header is readonly string[] {
  if (
    !Array.isArray(header) ||
    header.length === 0 ||
    header.length > 64 ||
    new Set(header).size !== header.length ||
    !header.every((column) => typeof column === "string" && column.length > 0 && column.length <= 256) ||
    !header.includes("Add to Quantity") ||
    !header.includes("TCG Marketplace Price")
  )
    throw new Error("Connector-readback run header is invalid.");
  for (const member of run.members) {
    if (member.memberKind !== "composed") continue;
    const columns = Object.keys(member.csvRow);
    if (columns.length !== header.length || !columns.every((column) => header.includes(column)))
      throw new Error("Connector-readback run row does not match its header.");
  }
}

function assertRunCommon(
  run: Record<keyof ChannelSyncRun, unknown>,
): asserts run is Record<keyof ChannelSyncRun, unknown> & ChannelSyncRun {
  for (const key of ["runId", "connectionId", "reservationId"] as const) assertBoundedText(run[key], key);
  assertSafeInteger(run.revision, 0, Number.MAX_SAFE_INTEGER, "revision");
  assertSafeInteger(run.sequence, 1, Number.MAX_SAFE_INTEGER, "sequence");
  if (run.providerKey !== "tcgplayer" || !isChannelSyncRunState(run.state))
    throw new Error("Channel Sync Run identity or state is invalid.");
  assertClosedRecord(run.claimant, ["claimantKind", "claimantId"], "run claimant");
  if (run.claimant.claimantKind !== "manual" && run.claimant.claimantKind !== "connector")
    throw new Error("Run claimant is invalid.");
  assertBoundedText(run.claimant.claimantId, "claimantId");
  assertTimezoneInstant(run.leaseExpiresAt, "leaseExpiresAt");
  assertTimezoneInstant(run.createdAt, "createdAt");
  assertTimezoneInstant(run.updatedAt, "updatedAt");
  if (run.claimant.claimantKind === "manual") assertManualClaimLeasePolicySnapshot(run.manualClaimLeasePolicySnapshot);
  else if (run.manualClaimLeasePolicySnapshot !== null)
    throw new Error("Connector run cannot carry a manual policy snapshot.");
  assertClosedRecord(run.membershipCompleteness, ["kind", "total"], "run membership completeness");
  if (run.membershipCompleteness.kind !== "complete")
    throw new Error("Run composed event membership must be complete.");
  assertSafeInteger(run.membershipCompleteness.total, 1, 1_000_000, "member total");
  if (!Array.isArray(run.members) || run.members.length !== run.membershipCompleteness.total)
    throw new Error("Run member total is invalid.");
  const snapshotBasis = run.basisKind === "snapshot";
  run.members.forEach((member, ordinal) => assertChannelSyncRunMember(member, ordinal, snapshotBasis));
  if (
    new Set(run.members.map((member: ChannelSyncRunMember) => member.operationId)).size !== run.members.length ||
    run.members.some((member: ChannelSyncRunMember) => member.reservationId !== run.reservationId)
  ) {
    throw new Error("Run composed event membership fences are invalid.");
  }
}

function assertChannelSyncRunMember(
  value: unknown,
  ordinal: number,
  snapshotBasis: boolean,
): asserts value is ChannelSyncRunMember {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Run member must be a record.");
  const member = value as Record<string, unknown>;
  if (!isChannelSyncRunMemberKind(member.memberKind)) throw new Error("Run member kind is invalid.");
  for (const key of [
    "operationId",
    "attemptId",
    "reservationId",
    "channelListingId",
    "listingId",
    "payloadDigest",
  ] as const)
    assertBoundedText(member[key], key);
  for (const key of ["claimGeneration", "desiredStateSequence", "listingRevision"] as const)
    assertSafeInteger(member[key], key === "claimGeneration" ? 1 : 0, Number.MAX_SAFE_INTEGER, key);
  assertSafeInteger(member.ordinal, 0, 999_999, "ordinal");
  if (member.ordinal !== ordinal || !/^[0-9a-f]{64}$/.test(String(member.payloadDigest)))
    throw new Error("Run member fence is invalid.");
  const common = [
    "operationId",
    "attemptId",
    "claimGeneration",
    "reservationId",
    "channelListingId",
    "listingId",
    "desiredStateSequence",
    "listingRevision",
    "payloadDigest",
    "ordinal",
    "memberKind",
    "externalKey",
    "conditionText",
    "basisSnapshotId",
    "basisSnapshotGeneration",
    "basisTotalQuantity",
    "basisPriceAmountMinor",
    "targetQuantity",
    "targetPriceAmountMinor",
    "csvRow",
    "refusalReason",
    "mappingDimension",
    "mappingSourceKey",
  ];
  const keys = member.memberKind === "already-satisfied" ? [...common, "providerAction"] : common;
  if (Object.keys(member).length !== keys.length || Object.keys(member).some((key) => !keys.includes(key)))
    throw new Error("Run member is not closed.");
  if (member.memberKind === "refused") {
    if (
      !isTcgplayerLocalRefusalReason(member.refusalReason) ||
      member.csvRow !== null ||
      (member.mappingDimension === null) !== (member.mappingSourceKey === null) ||
      (member.mappingDimension !== null &&
        !["category", "condition", "attribute"].includes(String(member.mappingDimension)))
    )
      throw new Error("Refused run member is invalid.");
  } else {
    assertBoundedText(member.externalKey, "externalKey");
    if (snapshotBasis) {
      assertBoundedText(member.basisSnapshotId, "basisSnapshotId");
      assertSafeInteger(member.basisSnapshotGeneration, 1, Number.MAX_SAFE_INTEGER, "basisSnapshotGeneration");
    } else if (member.basisSnapshotId !== null || member.basisSnapshotGeneration !== null)
      throw new Error("Connector-readback run member cannot name a snapshot.");
    for (const key of [
      "basisTotalQuantity",
      "basisPriceAmountMinor",
      "targetQuantity",
      "targetPriceAmountMinor",
    ] as const)
      assertSafeInteger(member[key], 0, Number.MAX_SAFE_INTEGER, key);
    if (member.refusalReason !== null || member.mappingDimension !== null || member.mappingSourceKey !== null)
      throw new Error("Accepted run member carries refusal evidence.");
    if (member.memberKind === "composed") {
      if (!isStringRecord(member.csvRow)) throw new Error("Composed run member CSV row is invalid.");
    } else if (
      member.csvRow !== null ||
      member.providerAction !== "not-attempted-already-satisfied" ||
      member.basisTotalQuantity !== member.targetQuantity ||
      member.basisPriceAmountMinor !== member.targetPriceAmountMinor
    ) {
      throw new Error("Already-satisfied run member proof is invalid.");
    }
  }
}

function isChannelSyncRunMemberKind(value: unknown): value is ChannelSyncRunMemberKind {
  return typeof value === "string" && channelSyncRunMemberKinds.some((kind) => kind === value);
}

function isTcgplayerLocalRefusalReason(value: unknown): value is TcgplayerLocalRefusalReason {
  return typeof value === "string" && tcgplayerLocalRefusalReasons.some((reason) => reason === value);
}

function isStringRecord(value: unknown): value is Readonly<Record<string, string>> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((member) => typeof member === "string")
  );
}
