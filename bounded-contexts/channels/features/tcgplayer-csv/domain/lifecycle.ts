import type { ClaimedOperationOutcome, ClaimedReservationRunSettlement } from "../../outbound-sync/domain/contracts";
import {
  ChannelSyncRunError,
  channelSyncRunTerminalStates,
  type ChannelSyncRun,
  type ChannelSyncRunState,
  type ChannelSyncRunTrigger,
  type TcgplayerImportSummary,
} from "./contracts";
import { tcgplayerExternalListingId } from "./composition";

export type ChannelSyncRunTransition = Readonly<{
  from: ChannelSyncRunState;
  trigger: ChannelSyncRunTrigger;
  to: ChannelSyncRunState;
}>;

export const channelSyncRunTransitions: readonly ChannelSyncRunTransition[] = Object.freeze([
  { from: "composed", trigger: "claim", to: "claimed" },
  { from: "composed", trigger: "supersede", to: "superseded" },
  { from: "composed", trigger: "observe-newer-basis", to: "stale-basis" },
  { from: "composed", trigger: "reservation-lease-expired", to: "abandoned" },
  { from: "claimed", trigger: "report-upload-attempted", to: "awaiting-verification" },
  { from: "claimed", trigger: "report-validation-cancelled", to: "validation-rejected" },
  { from: "claimed", trigger: "release", to: "abandoned" },
  { from: "claimed", trigger: "observe-newer-basis", to: "stale-basis" },
  { from: "claimed", trigger: "reservation-lease-expired", to: "abandoned" },
  { from: "awaiting-verification", trigger: "report-upload-attempted", to: "application-unknown" },
  { from: "awaiting-verification", trigger: "verify", to: "applied" },
  { from: "awaiting-verification", trigger: "reservation-lease-expired", to: "application-unknown" },
]);

export function decideChannelSyncRunTransition(
  state: ChannelSyncRunState,
  trigger: ChannelSyncRunTrigger,
  options: Readonly<{ verificationMatched?: boolean }> = {},
): ChannelSyncRunState {
  if (isChannelSyncRunTerminalState(state)) throw new ChannelSyncRunError("terminal");
  if (trigger === "compose") throw new ChannelSyncRunError("illegal-transition");
  if (trigger === "report-upload-attempted" && state === "composed") {
    throw new ChannelSyncRunError("no-attempt-outstanding");
  }
  const transition = channelSyncRunTransitions.find(
    (candidate) => candidate.from === state && candidate.trigger === trigger,
  );
  if (!transition) throw new ChannelSyncRunError("illegal-transition");
  if (state === "awaiting-verification" && trigger === "verify" && options.verificationMatched !== true) {
    return "application-unknown";
  }
  return transition.to;
}

export function deriveClaimedOperationOutcomes(run: ChannelSyncRun): readonly ClaimedOperationOutcome[] {
  if (run.membershipCompleteness.kind !== "complete") {
    throw new ChannelSyncRunError("stale-fence", "Incomplete run membership cannot be acknowledged.");
  }
  if (!isChannelSyncRunTerminalState(run.state)) {
    throw new ChannelSyncRunError("illegal-transition", "A non-terminal run cannot settle its reservation.");
  }
  return run.members.map((member) => {
    const fence = {
      operationId: member.operationId,
      attemptId: member.attemptId,
      claimGeneration: member.claimGeneration,
      desiredStateSequence: member.desiredStateSequence,
    };
    if (member.memberKind === "refused") {
      return { ...fence, outcome: { kind: "rejected", code: "validation" } };
    }
    // A connector-readback run observed only the seller's Staged surface, never a Live listing.
    // Issue: https://github.com/chase-sets/chase-sets/issues/12495
    if (run.basisKind === "connector-readback") {
      if (run.state !== "application-unknown")
        throw new ChannelSyncRunError(
          "illegal-transition",
          "A connector-readback run has no Staged-only outcome to report yet.",
        );
      return { ...fence, outcome: { kind: "outcome-unknown" } };
    }
    if (member.memberKind === "already-satisfied") {
      return {
        ...fence,
        outcome: {
          kind: "applied",
          result: {
            kind: "succeeded",
            externalListingId: tcgplayerExternalListingId(member.externalKey, member.conditionText),
          },
        },
      };
    }
    switch (run.state) {
      case "applied":
        return {
          ...fence,
          outcome: {
            kind: "applied",
            result: {
              kind: "succeeded",
              externalListingId: tcgplayerExternalListingId(member.externalKey, member.conditionText),
            },
          },
        };
      case "validation-rejected":
        return { ...fence, outcome: { kind: "rejected", code: "validation" } };
      case "application-unknown":
        return { ...fence, outcome: { kind: "outcome-unknown" } };
      case "superseded":
      case "stale-basis":
        return { ...fence, outcome: { kind: "abandoned", reason: "superseded-basis" } };
      case "abandoned":
        return { ...fence, outcome: { kind: "abandoned", reason: "released" } };
      case "composed":
      case "claimed":
      case "awaiting-verification":
        throw new ChannelSyncRunError("illegal-transition", "A non-terminal run cannot be acknowledged.");
      default:
        return assertNever(run.state);
    }
  });
}

export function isChannelSyncRunTerminalState(
  state: ChannelSyncRunState,
): state is (typeof channelSyncRunTerminalStates)[number] {
  return channelSyncRunTerminalStates.some((terminal) => terminal === state);
}

export function applicationMatchesSnapshot(
  run: ChannelSyncRun,
  verification: Readonly<{
    snapshotGeneration: number;
    rows: readonly Readonly<{
      externalKey: string;
      conditionText: string | null;
      totalQuantity: number;
      priceAmountMinor: number | null;
    }>[];
  }>,
): boolean {
  if (run.membershipCompleteness.kind !== "complete" || run.basisSnapshotGeneration === null) return false;
  if (verification.snapshotGeneration <= run.basisSnapshotGeneration) return false;
  const keyedRows = verification.rows.map(
    (row) => [`${row.externalKey}\u0000${row.conditionText ?? ""}`, row] as const,
  );
  const rows = new Map(keyedRows);
  if (rows.size !== keyedRows.length) return false;
  return run.members.every((member) => {
    if (member.memberKind !== "composed") return true;
    const row = rows.get(`${member.externalKey}\u0000${member.conditionText ?? ""}`);
    return (
      row !== undefined &&
      row.totalQuantity === member.targetQuantity &&
      row.priceAmountMinor !== null &&
      row.priceAmountMinor === member.targetPriceAmountMinor
    );
  });
}

export function applicationMatchesImportSummary(run: ChannelSyncRun, summary: TcgplayerImportSummary): boolean {
  if (summary.fileName.length === 0 || summary.fileName.length > 256) return false;
  if (summary.dateImportedText.length === 0 || summary.dateImportedText.length > 256) return false;
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(summary.recordedAt) || Number.isNaN(Date.parse(summary.recordedAt))) return false;
  if (
    !Number.isSafeInteger(summary.numberOfProducts) ||
    summary.numberOfProducts < 0 ||
    summary.numberOfProducts > 1_000_000
  ) {
    return false;
  }
  const composedCount = run.members.filter((member) => member.memberKind === "composed").length;
  return summary.fileName === run.uploadFileName && summary.numberOfProducts === composedCount;
}

export function assertChannelSyncRunSettlement(
  run: ChannelSyncRun,
  settlement: ClaimedReservationRunSettlement,
  options: Readonly<{
    leaseExpired?: boolean;
  }> = {},
): void {
  if (isChannelSyncRunTerminalState(run.state)) throw new ChannelSyncRunError("terminal");
  if (run.state !== settlement.fromState || run.membershipCompleteness.kind !== "complete") refuseSettlement();
  const verdict = settlement.stagedReadback;
  const snapshot = settlement.verificationSnapshotId !== null || settlement.verificationSnapshotGeneration !== null;
  const uploadAttemptedAt = settlement.uploadAttemptedAt ?? run.uploadAttemptedAt;
  if ((settlement.uploadAttemptedAt === null) !== (settlement.uploadFileName === null)) refuseSettlement();
  if (run.claimant.claimantKind === "manual") {
    if (verdict !== null) refuseSettlement();
    // verifyRun already owns the manual snapshot-plus-summary proof.
    return;
  }
  if (run.claimant.claimantKind === "connector" && snapshot) refuseSettlement();
  // Staged-applied is not a Live publication result; until a Staged-only outcome exists, a
  // connector-readback run settles only as unknown. Issue: https://github.com/chase-sets/chase-sets/issues/12495
  if (
    run.basisKind === "connector-readback" &&
    (settlement.toState !== "application-unknown" ||
      settlement.uploadAttemptedAt !== null ||
      settlement.uploadFileName !== null ||
      settlement.importSummary !== null)
  )
    refuseSettlement();
  if (verdict !== null && (run.claimant.claimantKind !== "connector" || uploadAttemptedAt === null)) refuseSettlement();
  const corroborated = { ...run, uploadFileName: settlement.uploadFileName ?? run.uploadFileName };
  if (
    run.claimant.claimantKind === "connector" &&
    settlement.importSummary !== null &&
    !applicationMatchesImportSummary(corroborated, settlement.importSummary)
  ) {
    refuseSettlement();
  }
  if (settlement.toState === "applied" || settlement.toState === "application-unknown") {
    if (run.state !== "awaiting-verification") refuseSettlement();
    if (verdict !== null) {
      if (verdict.kind === "basis-diverged") refuseSettlement();
      const composedCount = run.members.filter((member) => member.memberKind === "composed").length;
      if (verdict.counts.members !== composedCount) refuseSettlement();
      // A connector-readback verdict, applied included, is recorded Staged evidence; its run target
      // stays unknown and is never derived as applied. Issue: https://github.com/chase-sets/chase-sets/issues/12495
      const toState =
        verdict.kind === "applied" && run.basisKind !== "connector-readback" ? "applied" : "application-unknown";
      if (settlement.toState !== toState) refuseSettlement();
      return;
    }
    if (
      settlement.toState === "application-unknown" &&
      options.leaseExpired === true &&
      settlement.uploadAttemptedAt === null &&
      settlement.uploadFileName === null &&
      settlement.importSummary === null
    )
      return;
    refuseSettlement();
  }
  if (
    verdict !== null ||
    snapshot ||
    settlement.importSummary !== null ||
    settlement.uploadAttemptedAt !== null ||
    settlement.uploadFileName !== null
  )
    refuseSettlement();
  const trigger =
    settlement.toState === "validation-rejected"
      ? "report-validation-cancelled"
      : settlement.toState === "superseded"
        ? "supersede"
        : settlement.toState === "stale-basis"
          ? "observe-newer-basis"
          : "reservation-lease-expired";
  if (settlement.toState === "validation-rejected" && uploadAttemptedAt !== null) refuseSettlement();
  if (decideChannelSyncRunTransition(run.state, trigger) !== settlement.toState) refuseSettlement();
}

function refuseSettlement(): never {
  throw new ChannelSyncRunError("illegal-transition", "Channel Sync Run settlement evidence is invalid.");
}

function assertNever(value: never): never {
  throw new Error(`Unhandled Channel Sync Run state '${String(value)}'.`);
}
