import type { ClaimedOperationReservation, ClaimedOutboundOperation } from "../../outbound-sync/domain/contracts";
import { assertChannelListingDelistDirective } from "../../listing-composition/domain/codecs";
import type {
  ChannelCompositionProfile,
  ChannelListingDelistDirective,
} from "../../listing-composition/domain/contracts";
import { formatTcgplayerMinorUnits, serializeCsv } from "./csv";
import type {
  ChannelInventorySnapshotRow,
  ChannelSyncRun,
  ChannelSyncRunMember,
  ChannelSyncRunRefusedMember,
  StagedImportBatch,
  TcgplayerLocalRefusalReason,
} from "./contracts";

export type ComposeTcgplayerReservationInput = Readonly<{
  runId: string;
  reservation: ClaimedOperationReservation;
  basisSnapshotId: string;
  basisSnapshotGeneration: number;
  /** At least every row for the SKUs in `externalListingIds`; other rows do not change the result. */
  basisRows: readonly ChannelInventorySnapshotRow[];
  header: readonly string[];
  /** The TCGplayer listing each Channel Listing is linked to; none when it has no link. */
  externalListingIds: ReadonlyMap<string, string | null>;
  profile: ChannelCompositionProfile;
  maxRowsPerBatch: number;
}>;

export type ComposedTcgplayerReservation = Readonly<{
  members: readonly ChannelSyncRunMember[];
  batch: StagedImportBatch | null;
}>;

type RunMemberCommon = Pick<
  ChannelSyncRunRefusedMember,
  | "operationId"
  | "attemptId"
  | "claimGeneration"
  | "reservationId"
  | "channelListingId"
  | "listingId"
  | "desiredStateSequence"
  | "listingRevision"
  | "payloadDigest"
  | "ordinal"
>;

export function composeTcgplayerReservation(input: ComposeTcgplayerReservationInput): ComposedTcgplayerReservation {
  if (!Number.isSafeInteger(input.maxRowsPerBatch) || input.maxRowsPerBatch < 1 || input.maxRowsPerBatch > 1_000_000) {
    throw new Error("maxRowsPerBatch is invalid.");
  }
  if (input.reservation.operations.length > input.maxRowsPerBatch) {
    throw new Error("Reservation exceeds the policy-served batch cap.");
  }
  if (input.profile.identity.providerKey !== "tcgplayer") throw new Error("TCGplayer composition profile is required.");
  if (
    input.reservation.connectionId.length === 0 ||
    input.reservation.providerIdentity.providerKey !== "tcgplayer" ||
    input.reservation.providerIdentity.environment !== input.profile.identity.environment
  ) {
    throw new Error("Reservation identity does not match the TCGplayer composition profile.");
  }
  if (
    input.basisRows.some(
      (row) =>
        row.connectionId !== input.reservation.connectionId ||
        row.providerKey !== "tcgplayer" ||
        row.surface !== "staged" ||
        row.snapshotId !== input.basisSnapshotId ||
        row.snapshotGeneration !== input.basisSnapshotGeneration,
    )
  ) {
    throw new Error("Every composition basis row must belong to the exact Staged snapshot.");
  }
  const rowsByExternalKey = new Map<string, ChannelInventorySnapshotRow[]>();
  for (const row of input.basisRows) {
    const rows = rowsByExternalKey.get(row.externalKey);
    if (rows) rows.push(row);
    else rowsByExternalKey.set(row.externalKey, [row]);
  }
  const members = input.reservation.operations.map((operation, ordinal) =>
    composeOperation(
      input,
      rowsByExternalKey,
      operation,
      ordinal,
      input.externalListingIds.get(operation.channelListingId) ?? null,
    ),
  );
  const rows = members.flatMap((member) => (member.memberKind === "composed" ? [member.csvRow] : []));
  return {
    members,
    batch:
      rows.length === 0
        ? null
        : {
            runId: input.runId,
            reservationId: input.reservation.reservationId,
            header: input.header,
            rows,
            csv: serializeCsv(input.header, rows),
          },
  };
}

/** Every change is at TCGplayer already or was left out, so the run has no file. */
export function hasNothingToSend(run: Pick<ChannelSyncRun, "membershipCompleteness" | "members">): boolean {
  return (
    run.membershipCompleteness.kind === "complete" && !run.members.some((member) => member.memberKind === "composed")
  );
}

export function planStagedImportBatches(
  input: Readonly<{
    runId: string;
    reservationId: string;
    header: readonly string[];
    members: readonly ChannelSyncRunMember[];
  }>,
): readonly StagedImportBatch[] {
  const rows = input.members.flatMap((member) => (member.memberKind === "composed" ? [member.csvRow] : []));
  return rows.length === 0
    ? []
    : [
        {
          runId: input.runId,
          reservationId: input.reservationId,
          header: input.header,
          rows,
          csv: serializeCsv(input.header, rows),
        },
      ];
}

export function tcgplayerExternalListingId(externalKey: string, conditionText: string | null): string {
  const condition = conditionText ?? "";
  return `tcgplayer:${externalKey.length}:${externalKey}:${condition.length}:${condition}`;
}

/** The SKU key and condition a listing identity names, or null for anything that is not one. */
export function parseTcgplayerExternalListingId(
  externalListingId: string,
): Readonly<{ externalKey: string; conditionText: string | null }> | null {
  const match = /^tcgplayer:(\d+):/.exec(externalListingId);
  if (!match) return null;
  const keyLength = Number(match[1]);
  const keyStart = match[0].length;
  const externalKey = externalListingId.slice(keyStart, keyStart + keyLength);
  const rest = externalListingId.slice(keyStart + keyLength);
  const condition = /^:(\d+):/.exec(rest);
  if (!condition) return null;
  const conditionText = rest.slice(condition[0].length);
  const resolved = conditionText === "" ? null : conditionText;
  return tcgplayerExternalListingId(externalKey, resolved) === externalListingId
    ? { externalKey, conditionText: resolved }
    : null;
}

/** The SKU keys these listing identities name: the only basis rows a composition reads. */
export function linkedTcgplayerExternalKeys(externalListingIds: Iterable<string | null>): readonly string[] {
  const keys = new Set<string>();
  for (const externalListingId of externalListingIds) {
    const linked = externalListingId === null ? null : parseTcgplayerExternalListingId(externalListingId);
    if (linked) keys.add(linked.externalKey);
  }
  return [...keys];
}

function composeOperation(
  input: ComposeTcgplayerReservationInput,
  rowsByExternalKey: ReadonlyMap<string, readonly ChannelInventorySnapshotRow[]>,
  operation: ClaimedOutboundOperation,
  ordinal: number,
  externalListingId: string | null,
): ChannelSyncRunMember {
  const common = {
    operationId: operation.operationId,
    attemptId: operation.attemptId,
    claimGeneration: operation.claimGeneration,
    reservationId: input.reservation.reservationId,
    channelListingId: operation.channelListingId,
    listingId: operation.listingId,
    desiredStateSequence: operation.desiredStateSequence,
    listingRevision: operation.listingRevision,
    payloadDigest: operation.payloadDigest,
    ordinal,
  };
  // Only the linked TCGplayer listing says which Staged row is this one. A Catalog product number does not: rows are
  // keyed by TCGplayer SKU, one per condition and printing, and the two number ranges overlap.
  if (externalListingId === null) return refused(common, "provider-product-reference-unlinked");
  const linked = parseTcgplayerExternalListingId(externalListingId);
  if (!linked) return refused(common, "provider-reference-wrong-family");
  const rows = (rowsByExternalKey.get(linked.externalKey) ?? []).filter(
    (row) => row.conditionText === linked.conditionText,
  );
  if (rows.length > 1) return refused(common, "condition-identity-ambiguous", linked.externalKey);
  const basis = rows[0];
  if (!basis) return refused(common, "staged-basis-row-absent", linked.externalKey);
  const target = readTarget(operation);
  if (target.kind === "refused") return refused(common, target.reason, linked.externalKey);
  if (basis.pendingQuantityDelta !== 0) {
    return refusedFromBasis(common, "staged-pending-delta-unknown", basis);
  }
  if (basis.priceAmountMinor === null) return refusedFromBasis(common, "price-unresolvable", basis);
  if (!Number.isSafeInteger(target.priceAmountMinor) || target.priceAmountMinor < 0) {
    return refusedFromBasis(common, "price-not-cents-exact", basis);
  }
  if (target.currency !== "USD") return refusedFromBasis(common, "currency-not-usd", basis);
  const details = {
    ...common,
    externalKey: basis.externalKey,
    conditionText: basis.conditionText,
    basisSnapshotId: basis.snapshotId,
    basisSnapshotGeneration: basis.snapshotGeneration,
    basisTotalQuantity: basis.totalQuantity,
    basisPriceAmountMinor: basis.priceAmountMinor,
    targetQuantity: target.quantity,
    targetPriceAmountMinor: target.priceAmountMinor,
    refusalReason: null,
    mappingDimension: null,
    mappingSourceKey: null,
  } as const;
  if (basis.totalQuantity === target.quantity && basis.priceAmountMinor === target.priceAmountMinor) {
    return {
      ...details,
      memberKind: "already-satisfied",
      csvRow: null,
      providerAction: "not-attempted-already-satisfied",
    };
  }
  const csvRow: Record<string, string> = { ...basis.referenceColumns };
  csvRow["Add to Quantity"] = String(target.quantity - basis.totalQuantity);
  csvRow["TCG Marketplace Price"] = formatTcgplayerMinorUnits(target.priceAmountMinor);
  if (Object.values(csvRow).includes(input.profile.snapshotPreservedPlaceholder)) {
    throw new Error("Snapshot-preserved placeholders cannot be serialized.");
  }
  return { ...details, memberKind: "composed", csvRow };
}

function readTarget(operation: ClaimedOutboundOperation):
  | Readonly<{
      kind: "target";
      quantity: number;
      priceAmountMinor: number;
      currency: string;
    }>
  | Readonly<{ kind: "refused"; reason: "price-unresolvable" }> {
  if (operation.payload.kind === "draft") {
    return {
      kind: "target",
      quantity: operation.payload.draft.quantity,
      priceAmountMinor: operation.payload.draft.price.amountMinor,
      currency: operation.payload.draft.price.currency,
    };
  }
  try {
    assertChannelListingDelistDirective(operation.payload.delist);
  } catch {
    return { kind: "refused", reason: "price-unresolvable" };
  }
  const delist = operation.payload.delist as ChannelListingDelistDirective;
  return {
    kind: "target",
    quantity: 0,
    priceAmountMinor: delist.lastPublishedPrice.amountMinor,
    currency: delist.lastPublishedPrice.currency,
  };
}

function refused(
  common: RunMemberCommon,
  refusalReason: TcgplayerLocalRefusalReason,
  externalKey: string | null = null,
): ChannelSyncRunRefusedMember {
  return {
    ...common,
    memberKind: "refused",
    externalKey,
    conditionText: null,
    basisSnapshotId: null,
    basisSnapshotGeneration: null,
    basisTotalQuantity: null,
    basisPriceAmountMinor: null,
    targetQuantity: null,
    targetPriceAmountMinor: null,
    csvRow: null,
    refusalReason,
    mappingDimension: null,
    mappingSourceKey: null,
  };
}

function refusedFromBasis(
  common: RunMemberCommon,
  refusalReason: TcgplayerLocalRefusalReason,
  basis: ChannelInventorySnapshotRow,
): ChannelSyncRunRefusedMember {
  return {
    ...refused(common, refusalReason, basis.externalKey),
    conditionText: basis.conditionText,
    basisSnapshotId: basis.snapshotId,
    basisSnapshotGeneration: basis.snapshotGeneration,
    basisTotalQuantity: basis.totalQuantity,
    basisPriceAmountMinor: basis.priceAmountMinor,
  };
}
