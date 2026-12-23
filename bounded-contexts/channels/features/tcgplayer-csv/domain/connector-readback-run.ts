import { canonicalJson } from "../../outbound-sync/domain/validation";
import type { ClaimedOperationClaimant } from "../../outbound-sync/domain/contracts";
import { assertConnectorReadbackHeader, assertConnectorReadbackRun, connectorReadbackUploadFileName } from "./codec";
import { tcgplayerExternalListingId } from "./composition";
import { ChannelSyncRunError, type ChannelSyncRun, type ChannelSyncRunMember } from "./contracts";
import { formatTcgplayerMinorUnits } from "./csv";
import { isStagedLeftover, stagedPendingOf, type StagedLeftover } from "../../connector-feed/domain/staged-live-basis";

/**
 * A connector-composed Staged run as the seller's extension sends it, after its prior Staged read and
 * before its first write. The member grammar is exactly the extension's composed basis run, so the
 * server can recompute the batch digest over the same canonical document.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12623
 */
export type ConnectorReadbackRunBinding = Readonly<{
  batchDigest: string;
  csvHeader: readonly string[];
  members: readonly ConnectorReadbackRunBindingMember[];
}>;

export type ConnectorReadbackRunBindingMember = Readonly<{
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  desiredStateSequence: number;
  payloadDigest: string;
  externalListingId: string;
  targetQuantity: number;
  targetPriceAmountMinor: number;
  externalKey: string;
  basisTotalQuantity: number;
  basisPriceAmountMinor: number;
  csvRow: Readonly<Record<string, string>> | null;
}>;

/** A claimed reservation member as the server holds it, locked for the binding transaction. */
export type ConnectorReadbackRunOperation = Readonly<{
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  desiredStateSequence: number;
  payloadDigest: string;
  channelListingId: string;
  listingId: string;
  listingRevision: number;
  payload: unknown;
  /** The seller's own current publication link for exactly this claimed desire, or null. */
  externalListingId: string | null;
  claimedUntil: string;
}>;

export const connectorReadbackRunMaxMembers = 500;
const memberKeys = [
  "operationId",
  "attemptId",
  "claimGeneration",
  "desiredStateSequence",
  "payloadDigest",
  "externalListingId",
  "targetQuantity",
  "targetPriceAmountMinor",
  "externalKey",
  "basisTotalQuantity",
  "basisPriceAmountMinor",
  "csvRow",
] as const satisfies readonly (keyof ConnectorReadbackRunBindingMember)[];

/** Deterministic, so a lost bind response is retried against the same run, never a second one. */
export function connectorReadbackRunId(batchDigest: string): string {
  return `tcgplayer-staged-${batchDigest}`;
}

export function decodeConnectorReadbackRunBinding(value: unknown): ConnectorReadbackRunBinding {
  const binding = closed(value, ["batchDigest", "csvHeader", "members"]);
  if (typeof binding.batchDigest !== "string" || !/^[0-9a-f]{64}$/.test(binding.batchDigest)) invalid();
  if (!Array.isArray(binding.csvHeader) || !binding.csvHeader.every((column) => typeof column === "string")) invalid();
  if (
    !Array.isArray(binding.members) ||
    binding.members.length === 0 ||
    binding.members.length > connectorReadbackRunMaxMembers
  )
    invalid();
  const members = binding.members.map((input): ConnectorReadbackRunBindingMember => {
    const member = closed(input, memberKeys);
    for (const key of ["operationId", "attemptId", "externalListingId", "externalKey"] as const) text(member[key]);
    if (typeof member.payloadDigest !== "string" || !/^[0-9a-f]{64}$/.test(member.payloadDigest)) invalid();
    integer(member.claimGeneration, 1);
    integer(member.desiredStateSequence, 0);
    for (const key of ["targetQuantity", "basisTotalQuantity"] as const) integer(member[key], 0, 1_000_000);
    for (const key of ["targetPriceAmountMinor", "basisPriceAmountMinor"] as const) integer(member[key], 0);
    if (member.csvRow !== null) {
      const row = closed(member.csvRow, Object.keys(member.csvRow as object));
      if (Object.keys(row).length > 64) invalid();
      for (const [column, cell] of Object.entries(row)) {
        text(column);
        if (typeof cell !== "string" || cell.length > 1024 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(cell))
          invalid();
      }
    }
    return member as ConnectorReadbackRunBindingMember;
  });
  return { batchDigest: binding.batchDigest, csvHeader: binding.csvHeader as string[], members };
}

/**
 * Rebuilds the run from the server's own claimed operations. Targets come from each operation's
 * payload, links from the seller's current publication links, and the composed/already-satisfied
 * partition from the declared Staged basis; the extension only contributes that basis, which the
 * batch digest binds. Any mismatch refuses the binding, and nothing has been written yet.
 */
/** The server's own digest of a binding: the extension's composed basis run, recomputed rather than trusted. */
export function connectorReadbackRunDigest(
  input: Readonly<{
    connectionId: string;
    reservationId: string;
    pairingId: string;
    binding: ConnectorReadbackRunBinding;
  }>,
): Promise<string> {
  return sha256(
    canonicalJson({
      connectionId: input.connectionId,
      reservationId: input.reservationId,
      pairingId: input.pairingId,
      members: input.binding.members,
      composedRows: input.binding.members.flatMap((member) => (member.csvRow ? [member.csvRow] : [])),
    }),
  );
}

export async function bindConnectorReadbackRun(
  input: Readonly<{
    connectionId: string;
    reservationId: string;
    claimant: ClaimedOperationClaimant;
    binding: ConnectorReadbackRunBinding;
    operations: readonly ConnectorReadbackRunOperation[];
    /** What Chase Sets' own unfinished uploads may have left in Staged, by Channel Listing. */
    leftovers?: ReadonlyMap<string, readonly StagedLeftover[]>;
    sequence: number;
    boundAt: string;
  }>,
): Promise<Readonly<{ run: ChannelSyncRun; csvHeader: readonly string[] }>> {
  const { binding, operations, claimant } = input;
  if (claimant.claimantKind !== "connector") stale();
  const byOperation = new Map(operations.map((operation) => [operation.operationId, operation]));
  if (
    byOperation.size !== operations.length ||
    binding.members.length !== operations.length ||
    new Set(binding.members.map((member) => member.operationId)).size !== binding.members.length
  )
    stale();
  const digest = await connectorReadbackRunDigest({
    connectionId: input.connectionId,
    reservationId: input.reservationId,
    pairingId: claimant.claimantId,
    binding,
  });
  if (digest !== binding.batchDigest) invalid();
  const members = binding.members.map((member, ordinal): ChannelSyncRunMember => {
    const operation = byOperation.get(member.operationId);
    if (
      !operation ||
      operation.attemptId !== member.attemptId ||
      operation.claimGeneration !== member.claimGeneration ||
      operation.desiredStateSequence !== member.desiredStateSequence ||
      operation.payloadDigest !== member.payloadDigest ||
      operation.externalListingId === null ||
      operation.externalListingId !== member.externalListingId
    )
      stale();
    const conditionText = conditionOf(member.externalListingId, member.externalKey);
    const target = targetOf(operation);
    if (target.quantity !== member.targetQuantity || target.priceAmountMinor !== member.targetPriceAmountMinor) stale();
    const common = {
      operationId: operation.operationId,
      attemptId: operation.attemptId,
      claimGeneration: operation.claimGeneration,
      reservationId: input.reservationId,
      channelListingId: operation.channelListingId,
      listingId: operation.listingId,
      desiredStateSequence: operation.desiredStateSequence,
      listingRevision: operation.listingRevision,
      payloadDigest: operation.payloadDigest,
      ordinal,
      externalKey: member.externalKey,
      conditionText,
      basisSnapshotId: null,
      basisSnapshotGeneration: null,
      basisTotalQuantity: member.basisTotalQuantity,
      basisPriceAmountMinor: member.basisPriceAmountMinor,
      targetQuantity: member.targetQuantity,
      targetPriceAmountMinor: member.targetPriceAmountMinor,
      refusalReason: null,
      mappingDimension: null,
      mappingSourceKey: null,
    } as const;
    if (member.csvRow === null) {
      if (
        member.basisTotalQuantity !== member.targetQuantity ||
        member.basisPriceAmountMinor !== member.targetPriceAmountMinor
      )
        invalid();
      return {
        ...common,
        memberKind: "already-satisfied",
        csvRow: null,
        providerAction: "not-attempted-already-satisfied",
      };
    }
    // Only the two composed columns are derived; every other cell is the seller's own Staged reference. The delta may
    // fall short of the target only by a pending quantity Chase Sets itself left in Staged. A row equal to its basis
    // is still composed when Live shows something else, so that it can be moved.
    const pending = stagedPendingOf(member);
    if (
      pending === null ||
      (pending !== 0 &&
        !isStagedLeftover(input.leftovers?.get(operation.channelListingId) ?? [], {
          addToQuantity: pending,
          priceAmountMinor: member.basisPriceAmountMinor,
        })) ||
      member.csvRow["TCG Marketplace Price"] !== formatTcgplayerMinorUnits(member.targetPriceAmountMinor) ||
      (conditionText ?? "") !== (member.csvRow.Condition ?? "")
    )
      invalid();
    return { ...common, memberKind: "composed", csvRow: member.csvRow };
  });
  const leaseExpiresAt = operations
    .map((operation) => operation.claimedUntil)
    .reduce((earliest, next) => (Date.parse(next) < Date.parse(earliest) ? next : earliest));
  if (!(Date.parse(input.boundAt) < Date.parse(leaseExpiresAt))) stale();
  const run: ChannelSyncRun = {
    runId: connectorReadbackRunId(binding.batchDigest),
    revision: 0,
    sequence: input.sequence,
    connectionId: input.connectionId,
    providerKey: "tcgplayer",
    reservationId: input.reservationId,
    claimant,
    leaseExpiresAt,
    manualClaimLeasePolicySnapshot: null,
    state: "awaiting-verification",
    basisKind: "connector-readback",
    basisSnapshotId: null,
    basisSnapshotGeneration: null,
    basisDigest: binding.batchDigest,
    verificationSnapshotId: null,
    verificationSnapshotGeneration: null,
    // Recorded before the first write, so a lost response settles from here and never from `claimed`.
    uploadAttemptedAt: input.boundAt,
    uploadFileName: connectorReadbackUploadFileName(binding.batchDigest),
    importSummary: null,
    stagedReadback: null,
    createdAt: input.boundAt,
    updatedAt: input.boundAt,
    membershipCompleteness: { kind: "complete", total: members.length },
    members,
  };
  try {
    assertConnectorReadbackRun(run);
    assertConnectorReadbackHeader(binding.csvHeader, run);
  } catch {
    invalid();
  }
  return { run, csvHeader: binding.csvHeader };
}

/** The server's own target for one claimed operation, from its payload, as the extension derives it. */
function targetOf(operation: ConnectorReadbackRunOperation): Readonly<{ quantity: number; priceAmountMinor: number }> {
  const payload = operation.payload as { kind?: unknown; draft?: unknown; delist?: unknown } | null;
  const listing = payload?.kind === "draft" ? payload.draft : payload?.kind === "delist" ? payload.delist : invalid();
  if (typeof listing !== "object" || listing === null) invalid();
  const record = listing as Record<string, unknown>;
  if (
    record.channelListingId !== operation.channelListingId ||
    Number(record.listingRevision) !== operation.listingRevision
  )
    stale();
  const price = ("price" in record ? record.price : record.lastPublishedPrice) as
    | { currency?: unknown; amountMinor?: unknown }
    | null
    | undefined;
  const quantity = "quantity" in record ? record.quantity : 0;
  if (
    price?.currency !== "USD" ||
    typeof price.amountMinor !== "number" ||
    !Number.isSafeInteger(price.amountMinor) ||
    price.amountMinor < 0 ||
    typeof quantity !== "number" ||
    !Number.isSafeInteger(quantity) ||
    quantity < 0 ||
    quantity > 1_000_000
  )
    invalid();
  return { quantity, priceAmountMinor: price.amountMinor };
}

/** The listing id names its own external key and condition; both must agree with the declared member. */
function conditionOf(externalListingId: string, externalKey: string): string | null {
  const prefix = `tcgplayer:${externalKey.length}:${externalKey}:`;
  if (!externalListingId.startsWith(prefix)) invalid();
  const rest = externalListingId.slice(prefix.length);
  const separator = rest.indexOf(":");
  const length = separator > 0 ? Number(rest.slice(0, separator)) : NaN;
  const condition = rest.slice(separator + 1);
  if (!Number.isSafeInteger(length) || condition.length !== length) invalid();
  const conditionText = condition === "" ? null : condition;
  if (tcgplayerExternalListingId(externalKey, conditionText) !== externalListingId) invalid();
  return conditionText;
}

async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function closed(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  )
    invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) invalid();
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid();
}
function invalid(): never {
  throw new ChannelSyncRunError("invalid-input", "Connector-readback run binding is invalid.");
}
function stale(): never {
  throw new ChannelSyncRunError("stale-fence", "Connector-readback run binding does not match its reservation.");
}
