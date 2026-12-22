import type { ChannelFulfillmentRecordSnapshot, TrackedChannel } from "@chase-sets/event-core/public-event-payloads";
import type { PostageBatchPackage } from "../api/postage-contract";

/**
 * Package-level execution for combined channel orders.
 *
 * Postage purchase is deliberately not implemented here. The postage batch owns
 * that operation and supplies the resulting label. This module owns the physical
 * package after review: one packing action, one dispatch, and the
 * per-order connector intents that dispatch makes eligible.
 */

export type PackagePackingState = "awaiting-packing" | "packing" | "packed";
export type PackageLabelMode = "test" | "production";

export type PackageMember = Readonly<{
  recordId: string;
  externalOrderReference: string;
  connectionId: string;
  providerKey: string;
  /** Letters and other untracked mailpieces set this false. */
  trackingEligible: boolean;
  mailpieceClass?: "letter" | "parcel";
  orderValueCents?: number | null;
  writeBackHistory?: readonly PackageWriteBackHistory[];
  lines?: readonly PackageLine[];
}>;

export type PackageLine = Readonly<{
  lineId: string;
  quantity: number;
  packedQuantity: number;
}>;

export type PackageLabel = Readonly<{
  mode: PackageLabelMode;
  labelReference: string;
  labelDocumentUrl: string | null;
  trackingIdentifier: string | null;
  publicTrackingUrl?: string | null;
  carrierName?: string | null;
  labelOrder: number;
}>;

export type PackageWriteBackKind = "tracking" | "shipped-no-tracking";
export type PackageWriteBackState = "queued" | "applied" | "rejected" | "not-sent" | "unknown";

export type PackageWriteBackHistory = Readonly<{
  kind: PackageWriteBackKind;
  labelReference: string;
  attemptKey: string;
  state: PackageWriteBackState;
  at: string;
  reason?: string;
}>;

export type ChannelPackage = Readonly<{
  packageId: string;
  sellerAccountId: string;
  tenantId: string;
  connectionId: string;
  providerKey: string;
  members: readonly PackageMember[];
  packing: PackagePackingState;
  label: PackageLabel | null;
  packedAt: string | null;
  dispatchedAt: string | null;
  /** Number used to preserve the seller's package/label order in documents. */
  labelOrder: number;
  /** The durable purchase package from the confirmed postage batch. */
  purchase: Pick<PostageBatchPackage, "recordId" | "orders" | "state"> | null;
  /** Original record snapshots remain separate from the package aggregate. */
  records: readonly Pick<ChannelFulfillmentRecordSnapshot, "channelFulfillmentRecordId" | "externalOrderReference">[];
}>;

export type PackageWriteBackIntent = Readonly<{
  kind: PackageWriteBackKind;
  packageId: string;
  recordId: string;
  externalOrderReference: string;
  connectionId: string;
  providerKey: string;
  labelReference: string;
  trackingIdentifier?: string;
  publicTrackingUrl?: string | null;
  carrierName?: string;
  attemptKey: string;
  state: "pending" | "not-sent";
  reason?: string;
}>;

export type PackagePackingSlip = Readonly<{
  packageId: string;
  packageNumber: number;
  orderReferences: readonly string[];
  lines: readonly Readonly<{ orderReference: string; lineId: string; quantity: number }>[];
  testLabel: boolean;
  labelReference: string | null;
}>;

export class PackageShippingError extends Error {
  constructor(
    readonly code: PackageShippingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PackageShippingError";
  }
}

export type PackageShippingErrorCode =
  | "empty-package"
  | "member-identity-mismatch"
  | "duplicate-member"
  | "already-dispatched"
  | "lines-not-packed"
  | "label-required"
  | "label-already-attached"
  | "invalid-label"
  | "tracking-required"
  | "write-back-retry-not-allowed"
  | "test-label-not-dispatchable";

/** Chase Sets can give this channel an order's tracking number. */
export const isTrackedChannel = (providerKey: string): providerKey is TrackedChannel =>
  providerKey === "tcgplayer" || providerKey === "ebay";

function fail(code: PackageShippingErrorCode, message: string): never {
  throw new PackageShippingError(code, message);
}

function copyMember(member: PackageMember): PackageMember {
  return {
    ...member,
    writeBackHistory: member.writeBackHistory ? [...member.writeBackHistory] : [],
    lines: member.lines ? member.lines.map((line) => ({ ...line })) : undefined,
  };
}

function assertMembers(members: readonly PackageMember[]): void {
  if (!members.length) fail("empty-package", "A package must contain at least one channel order.");
  const first = members[0]!;
  const ids = new Set<string>();
  for (const member of members) {
    if (ids.has(member.recordId)) fail("duplicate-member", "A package cannot contain an order twice.");
    ids.add(member.recordId);
    if (member.connectionId !== first.connectionId || member.providerKey !== first.providerKey)
      fail("member-identity-mismatch", "All orders in a package must use one channel connection.");
  }
}

export function createChannelPackage(
  input: Readonly<{
    packageId: string;
    sellerAccountId: string;
    tenantId: string;
    members: readonly PackageMember[];
    labelOrder?: number;
    purchase?: Pick<PostageBatchPackage, "recordId" | "orders" | "state">;
    records?: readonly Pick<
      ChannelFulfillmentRecordSnapshot,
      "channelFulfillmentRecordId" | "externalOrderReference"
    >[];
  }>,
): ChannelPackage {
  assertMembers(input.members);
  const first = input.members[0]!;
  return {
    packageId: input.packageId,
    sellerAccountId: input.sellerAccountId,
    tenantId: input.tenantId,
    connectionId: first.connectionId,
    providerKey: first.providerKey,
    members: input.members.map(copyMember),
    packing: "awaiting-packing",
    label: null,
    packedAt: null,
    dispatchedAt: null,
    labelOrder: input.labelOrder ?? 0,
    purchase: input.purchase ?? null,
    records: input.records ? input.records.map((record) => ({ ...record })) : [],
  };
}

function linesPacked(pkg: ChannelPackage): boolean {
  return pkg.members.every(
    (member) =>
      !!member.lines?.length &&
      member.lines.every(
        (line) => Number.isSafeInteger(line.quantity) && line.quantity >= 0 && line.packedQuantity === line.quantity,
      ),
  );
}

/** Records every member line in one command; no caller should loop over lines. */
export function packChannelPackage(pkg: ChannelPackage, at: string): ChannelPackage {
  if (pkg.dispatchedAt) fail("already-dispatched", "A dispatched package cannot be packed again.");
  if (!linesPacked(pkg)) fail("lines-not-packed", "Every line in the package must be packed before completion.");
  return { ...pkg, packing: "packed", packedAt: pkg.packedAt ?? at };
}

/** Applies a seller's line counts without requiring the whole package to be complete. */
export function packChannelPackageLines(
  pkg: ChannelPackage,
  packedQuantities: Readonly<Record<string, number>>,
  at: string,
): ChannelPackage {
  if (pkg.dispatchedAt) fail("already-dispatched", "A dispatched package cannot be packed again.");
  const members = pkg.members.map((member) => ({
    ...member,
    lines: (member.lines ?? []).map((line) => {
      const packed = packedQuantities[line.lineId] ?? line.packedQuantity;
      if (!Number.isSafeInteger(packed) || packed < line.packedQuantity || packed > line.quantity)
        fail("lines-not-packed", "A package line changed while it was being packed.");
      return { ...line, packedQuantity: packed };
    }),
  }));
  const next = { ...pkg, members, packing: "packing" as const, packedAt: pkg.packedAt };
  return linesPacked(next) ? { ...next, packing: "packed", packedAt: pkg.packedAt ?? at } : next;
}

/**
 * Blueprint 2.9's one-tap action. It atomically marks every complete line as
 * packed. A partially counted line is a shortage and refuses the whole package.
 */
export function packAllChannelPackage(pkg: ChannelPackage, at: string): ChannelPackage {
  if (pkg.dispatchedAt) fail("already-dispatched", "A dispatched package cannot be packed again.");
  const members = pkg.members.map((member) => ({
    ...member,
    lines: (member.lines && member.lines.length
      ? member.lines
      : fail("lines-not-packed", "A package must include lines before it can be packed.")
    ).map((line) => {
      if (
        !Number.isSafeInteger(line.quantity) ||
        line.quantity < 1 ||
        line.packedQuantity < 0 ||
        line.packedQuantity > line.quantity
      )
        fail("lines-not-packed", "A package line changed while it was being packed.");
      if (line.packedQuantity > 0 && line.packedQuantity < line.quantity)
        fail("lines-not-packed", "A package line is short and the package was not packed.");
      return { ...line, packedQuantity: line.quantity };
    }),
  }));
  return { ...pkg, members, packing: "packed", packedAt: pkg.packedAt ?? at };
}

/** Label purchase remains in the postage batch. This attaches its durable result to the package. */
export function attachChannelPackageLabel(pkg: ChannelPackage, label: PackageLabel): ChannelPackage {
  if (pkg.dispatchedAt) fail("already-dispatched", "A dispatched package cannot receive another label.");
  if (pkg.label && pkg.label.labelReference !== label.labelReference)
    fail("label-already-attached", "A package may have only one active label.");
  if (!label.labelReference.trim() || label.labelOrder < 0 || !Number.isSafeInteger(label.labelOrder))
    fail("invalid-label", "A package label needs a reference and a non-negative order.");
  return { ...pkg, label, labelOrder: label.labelOrder };
}

function hasHistory(member: PackageMember, labelReference: string): boolean {
  return (member.writeBackHistory ?? []).some((history) => history.labelReference === labelReference);
}

/**
 * Dispatches one physical package and emits at most one tracking intent per eligible
 * order. Test labels never dispatch and never create write-back history.
 */
export function dispatchChannelPackage(
  pkg: ChannelPackage,
  at: string,
  attemptKey: string,
): Readonly<{ package: ChannelPackage; intents: readonly PackageWriteBackIntent[] }> {
  if (!pkg.label) fail("label-required", "A package needs an attached label before dispatch.");
  if (pkg.label.mode === "test") fail("test-label-not-dispatchable", "Test labels never mark an order shipped.");
  if (pkg.packing !== "packed") fail("lines-not-packed", "Every line in the package must be packed before dispatch.");
  if (pkg.dispatchedAt) return { package: pkg, intents: [] };
  const label = pkg.label;
  const trackingIdentifier = label.trackingIdentifier;
  if (pkg.members.some((member) => member.trackingEligible && !trackingIdentifier?.trim()))
    fail("tracking-required", "Every tracked order needs the package tracking identifier.");
  const intents: PackageWriteBackIntent[] = [];
  const members = pkg.members.map((member) => {
    if (!member.trackingEligible) {
      if (hasHistory(member, label.labelReference)) return member;
      const reason =
        member.providerKey !== "tcgplayer"
          ? "connector-capability-unavailable"
          : member.mailpieceClass !== "letter"
            ? "mailpiece-class-unavailable"
            : member.orderValueCents === null || member.orderValueCents === undefined
              ? "order-value-unavailable"
              : member.orderValueCents >= 5000
                ? "letter-value-limit"
                : undefined;
      if (reason) {
        return {
          ...member,
          writeBackHistory: [
            ...(member.writeBackHistory ?? []),
            {
              kind: "shipped-no-tracking" as const,
              labelReference: label.labelReference,
              attemptKey: `${attemptKey}:${member.recordId}`,
              state: "not-sent" as const,
              at,
              reason,
            },
          ],
        };
      }
      intents.push({
        kind: "shipped-no-tracking",
        packageId: pkg.packageId,
        recordId: member.recordId,
        externalOrderReference: member.externalOrderReference,
        connectionId: member.connectionId,
        providerKey: member.providerKey,
        labelReference: label.labelReference,
        attemptKey: `${attemptKey}:${member.recordId}`,
        state: "pending",
      });
      return {
        ...member,
        writeBackHistory: [
          ...(member.writeBackHistory ?? []),
          {
            kind: "shipped-no-tracking" as const,
            labelReference: label.labelReference,
            attemptKey: `${attemptKey}:${member.recordId}`,
            state: "queued" as const,
            at,
          },
        ],
      };
    }
    if (hasHistory(member, label.labelReference)) return member;
    if (!trackingIdentifier) fail("tracking-required", "Every tracked order needs the package tracking identifier.");
    const reason =
      !member.connectionId || !isTrackedChannel(member.providerKey)
        ? "connector-capability-unavailable"
        : !label.carrierName
          ? "carrier-unavailable"
          : !["USPS", "UPS", "FedEx"].includes(label.carrierName)
            ? "carrier-not-supported"
            : undefined;
    if (reason) {
      return {
        ...member,
        writeBackHistory: [
          ...(member.writeBackHistory ?? []),
          {
            kind: "tracking" as const,
            labelReference: label.labelReference,
            attemptKey: `${attemptKey}:${member.recordId}`,
            state: "not-sent" as const,
            at,
            reason,
          },
        ],
      };
    }
    intents.push({
      kind: "tracking",
      packageId: pkg.packageId,
      recordId: member.recordId,
      externalOrderReference: member.externalOrderReference,
      connectionId: member.connectionId,
      providerKey: member.providerKey,
      labelReference: label.labelReference,
      trackingIdentifier,
      ...(label.publicTrackingUrl !== undefined ? { publicTrackingUrl: label.publicTrackingUrl } : {}),
      attemptKey: `${attemptKey}:${member.recordId}`,
      state: "pending",
    });
    return {
      ...member,
      writeBackHistory: [
        ...(member.writeBackHistory ?? []),
        {
          kind: "tracking",
          labelReference: label.labelReference,
          attemptKey: `${attemptKey}:${member.recordId}`,
          state: "queued",
          at,
        } satisfies PackageWriteBackHistory,
      ],
    };
  });
  return { package: { ...pkg, members, dispatchedAt: at }, intents };
}

/** Records a connector result without allowing a replay to duplicate history. */
export function recordPackageWriteBack(
  pkg: ChannelPackage,
  input: Readonly<{
    recordId: string;
    labelReference: string;
    attemptKey: string;
    kind?: PackageWriteBackKind;
    state: "applied" | "rejected" | "unknown";
    at: string;
    reason?: string;
  }>,
): ChannelPackage {
  const member = pkg.members.find((candidate) => candidate.recordId === input.recordId);
  if (!member || !pkg.label || pkg.label.labelReference !== input.labelReference)
    fail("member-identity-mismatch", "The write-back result does not belong to this package label.");
  const history = member.writeBackHistory ?? [];
  const existing = history.find(
    (entry) =>
      entry.kind === (input.kind ?? "tracking") &&
      entry.labelReference === input.labelReference &&
      entry.attemptKey === input.attemptKey,
  );
  if (!existing) return pkg;
  if (existing.state === input.state) return pkg;
  const members = pkg.members.map((candidate) =>
    candidate.recordId !== input.recordId
      ? candidate
      : {
          ...candidate,
          writeBackHistory: history.map((entry) =>
            entry === existing
              ? { ...entry, state: input.state, at: input.at, ...(input.reason ? { reason: input.reason } : {}) }
              : entry,
          ),
        },
  );
  return { ...pkg, members };
}

/**
 * Requeues only a proven rejected write-back. Unknown outcomes are
 * deliberately terminal until an operator can establish what the connector
 * did; a retry must never create a shipped-message operation.
 */
export function retryRejectedTrackingWriteBack(
  pkg: ChannelPackage,
  input: Readonly<{ recordId: string; attemptKey: string; at: string }>,
): Readonly<{ package: ChannelPackage; intent: PackageWriteBackIntent | null }> {
  const member = pkg.members.find((candidate) => candidate.recordId === input.recordId);
  if (!member || !pkg.label || !pkg.dispatchedAt)
    fail("write-back-retry-not-allowed", "Tracking write-back retry is unavailable.");
  const history = member.writeBackHistory ?? [];
  if (history.some((entry) => entry.attemptKey === input.attemptKey)) return { package: pkg, intent: null };
  const rejected = [...history].reverse().find((entry) => entry.labelReference === pkg.label!.labelReference);
  if (!rejected || rejected.state !== "rejected")
    fail("write-back-retry-not-allowed", "Only a proven rejected tracking write-back can be retried.");
  if (
    rejected.kind === "tracking" &&
    (!pkg.label.trackingIdentifier?.trim() ||
      !pkg.label.carrierName ||
      !["USPS", "UPS", "FedEx"].includes(pkg.label.carrierName) ||
      !member.connectionId ||
      !isTrackedChannel(member.providerKey))
  )
    fail("tracking-required", "A tracking retry needs the existing label identifier and carrier.");
  const nextHistory: PackageWriteBackHistory = {
    kind: rejected.kind,
    labelReference: pkg.label.labelReference,
    attemptKey: input.attemptKey,
    state: "queued",
    at: input.at,
  };
  const nextPackage = {
    ...pkg,
    members: pkg.members.map((candidate) =>
      candidate.recordId === member.recordId
        ? { ...candidate, writeBackHistory: [...history, nextHistory] }
        : candidate,
    ),
  };
  return {
    package: nextPackage,
    intent: {
      kind: rejected.kind,
      packageId: pkg.packageId,
      recordId: member.recordId,
      externalOrderReference: member.externalOrderReference,
      connectionId: member.connectionId,
      providerKey: member.providerKey,
      labelReference: pkg.label.labelReference,
      ...(rejected.kind === "tracking" ? { trackingIdentifier: pkg.label.trackingIdentifier! } : {}),
      ...(rejected.kind === "tracking" && pkg.label.publicTrackingUrl !== undefined
        ? { publicTrackingUrl: pkg.label.publicTrackingUrl }
        : {}),
      ...(rejected.kind === "tracking" && pkg.label.carrierName ? { carrierName: pkg.label.carrierName } : {}),
      attemptKey: input.attemptKey,
      state: "pending",
    },
  };
}

export function packagePackingSlip(pkg: ChannelPackage, packageNumber: number): PackagePackingSlip {
  return {
    packageId: pkg.packageId,
    packageNumber,
    orderReferences: pkg.members.map((member) => member.externalOrderReference),
    lines: pkg.members.flatMap((member) =>
      (member.lines ?? []).map((line) => ({
        orderReference: member.externalOrderReference,
        lineId: line.lineId,
        quantity: line.quantity,
      })),
    ),
    testLabel: pkg.label?.mode === "test",
    labelReference: pkg.label?.labelReference ?? null,
  };
}

/** Blueprint 2.9 default: package work is presented in label order. */
export function packPackagesInLabelOrder(packages: readonly ChannelPackage[]): readonly ChannelPackage[] {
  return packages
    .map((pkg, index) => ({ pkg, index }))
    .sort((a, b) => a.pkg.labelOrder - b.pkg.labelOrder || a.index - b.index)
    .map(({ pkg }) => pkg);
}
