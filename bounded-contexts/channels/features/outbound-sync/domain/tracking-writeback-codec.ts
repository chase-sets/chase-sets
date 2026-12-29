import { OutboundSyncError } from "./contracts";

export const trackingWriteBackOperationKind = "tcgplayer-tracking-writeback" as const;
export const trackingWriteBackCapability = trackingWriteBackOperationKind;
export const shipWithoutTrackingOperationKind = "tcgplayer-ship-without-tracking" as const;
export const shipWithoutTrackingCapability = shipWithoutTrackingOperationKind;
export const trackingCarriers = ["USPS", "UPS", "FedEx"] as const;
export type TrackingCarrier = (typeof trackingCarriers)[number];

export type TrackingWriteBackPayload = Readonly<{
  kind: "tracking-writeback";
  version: 1;
  connectionId: string;
  packageId: string;
  recordId: string;
  externalOrderReference: string;
  providerKey: "tcgplayer";
  carrier: TrackingCarrier;
  trackingIdentifier: string;
  labelReference: string;
  attemptKey: string;
  /** EasyPost's validated public tracking page, or null when the provider omitted it. */
  publicUrl: string | null;
  /** Plain text rendered server-side, or null when disabled/unavailable. */
  shippedMessage: string | null;
}>;
/** Version 2 can carry the buyer's message. Only a connector that says `letterMessages` is handed one. */
export type ShipWithoutTrackingPayload = Readonly<{
  kind: "ship-without-tracking";
  connectionId: string;
  packageId: string;
  recordId: string;
  externalOrderReference: string;
  providerKey: "tcgplayer";
  labelReference: string;
  attemptKey: string;
}> &
  (
    | Readonly<{ version: 1; shippedMessage: null }>
    | Readonly<{ version: 2; publicUrl: string | null; shippedMessage: string | null }>
  );
export type WriteBackPayload = TrackingWriteBackPayload | ShipWithoutTrackingPayload;

export type ClaimedTrackingWriteBackOutcome = Readonly<{
  operationKind: typeof trackingWriteBackOperationKind;
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  recordId: string;
  payloadDigest: string;
  outcome:
    | Readonly<{
        kind: "applied";
        message: "disabled" | "tracking-url-unavailable" | "sent" | "message-unconfirmed" | "message-not-sent";
      }>
    | Readonly<{ kind: "rejected"; reason: "tracking-url-unavailable" | "provider-rejected" | "invalid-tracking" }>
    | Readonly<{ kind: "not-attempted"; reason: "session-unavailable" | "detail-unavailable" | "not-ready" }>
    | Readonly<{ kind: "outcome-unknown"; reason: "interrupted" | "unprovable-response" | "lease-expired" }>;
}>;
export type ClaimedShipWithoutTrackingOutcome = Omit<ClaimedTrackingWriteBackOutcome, "operationKind"> &
  Readonly<{ operationKind: typeof shipWithoutTrackingOperationKind }>;
export type ClaimedWriteBackOutcome = ClaimedTrackingWriteBackOutcome | ClaimedShipWithoutTrackingOutcome;

export function isClaimedTrackingWriteBackOutcome(value: object): value is ClaimedTrackingWriteBackOutcome {
  return "operationKind" in value && value.operationKind === trackingWriteBackOperationKind;
}
export function isClaimedShipWithoutTrackingOutcome(value: object): value is ClaimedShipWithoutTrackingOutcome {
  return "operationKind" in value && value.operationKind === shipWithoutTrackingOperationKind;
}

export function assertShipWithoutTrackingPayload(value: unknown): asserts value is ShipWithoutTrackingPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const row = value as Record<string, unknown>;
  const keys = [
    "kind",
    "version",
    "connectionId",
    "packageId",
    "recordId",
    "externalOrderReference",
    "providerKey",
    "labelReference",
    "attemptKey",
    "shippedMessage",
    ...(row.version === 2 ? ["publicUrl"] : []),
  ];
  if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) invalid();
  if (row.kind !== "ship-without-tracking" || row.providerKey !== "tcgplayer") invalid();
  if (row.version === 2) assertShippedMessage(row);
  else if (row.version !== 1 || row.shippedMessage !== null) invalid();
  for (const key of ["connectionId", "packageId", "recordId", "externalOrderReference", "labelReference", "attemptKey"])
    text(row[key]);
}

/** The letter as version 1 has it: the same shipment, without its message. */
export function withoutLetterMessage(payload: ShipWithoutTrackingPayload): ShipWithoutTrackingPayload {
  if (payload.version === 1) return payload;
  const { publicUrl: _publicUrl, ...letter } = payload;
  return { ...letter, version: 1, shippedMessage: null };
}

export function assertTrackingWriteBackPayload(value: unknown): asserts value is TrackingWriteBackPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const row = value as Record<string, unknown>;
  const keys = [
    "kind",
    "version",
    "connectionId",
    "packageId",
    "recordId",
    "externalOrderReference",
    "providerKey",
    "carrier",
    "trackingIdentifier",
    "labelReference",
    "attemptKey",
    "publicUrl",
    "shippedMessage",
  ];
  if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) invalid();
  if (row.kind !== "tracking-writeback" || row.version !== 1 || row.providerKey !== "tcgplayer") invalid();
  for (const key of [
    "connectionId",
    "packageId",
    "recordId",
    "externalOrderReference",
    "trackingIdentifier",
    "labelReference",
    "attemptKey",
  ])
    text(row[key]);
  if (!trackingCarriers.includes(row.carrier as TrackingCarrier)) invalid();
  assertShippedMessage(row);
}

function assertShippedMessage(row: Record<string, unknown>): void {
  if (
    (row.publicUrl !== null && !publicTrackingUrl(row.publicUrl)) ||
    (row.shippedMessage !== null &&
      (typeof row.shippedMessage !== "string" ||
        row.shippedMessage.length < 1 ||
        row.shippedMessage.length > 512 ||
        row.shippedMessage.includes("<") ||
        row.shippedMessage.includes(">") ||
        row.publicUrl === null ||
        !row.shippedMessage.includes(row.publicUrl)))
  )
    invalid();
}

export function assertClaimedTrackingWriteBackOutcome(
  value: unknown,
): asserts value is ClaimedTrackingWriteBackOutcome {
  assertClaimedOutcome(value, trackingWriteBackOperationKind);
}

export function assertClaimedShipWithoutTrackingOutcome(
  value: unknown,
): asserts value is ClaimedShipWithoutTrackingOutcome {
  assertClaimedOutcome(value, shipWithoutTrackingOperationKind);
}

export function assertClaimedWriteBackOutcome(value: unknown): asserts value is ClaimedWriteBackOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const kind = (value as Record<string, unknown>).operationKind;
  if (kind === trackingWriteBackOperationKind) assertClaimedTrackingWriteBackOutcome(value);
  else if (kind === shipWithoutTrackingOperationKind) assertClaimedShipWithoutTrackingOutcome(value);
  else invalid();
}

function assertClaimedOutcome(value: unknown, operationKind: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const row = value as Record<string, unknown>;
  const keys = ["operationKind", "operationId", "attemptId", "claimGeneration", "recordId", "payloadDigest", "outcome"];
  if (
    Object.keys(row).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(row, key)) ||
    row.operationKind !== operationKind
  )
    invalid();
  for (const key of ["operationId", "attemptId", "recordId", "payloadDigest"]) text(row[key]);
  if (typeof row.claimGeneration !== "number" || !Number.isSafeInteger(row.claimGeneration) || row.claimGeneration < 1)
    invalid();
  const outcome = row.outcome;
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) invalid();
  const detail = outcome as Record<string, unknown>;
  if (detail.kind === "applied") {
    if (
      Object.keys(detail).length !== 2 ||
      !["disabled", "tracking-url-unavailable", "sent", "message-unconfirmed", "message-not-sent"].includes(
        String(detail.message),
      )
    )
      invalid();
  } else if (detail.kind === "rejected") {
    if (
      Object.keys(detail).length !== 2 ||
      !["tracking-url-unavailable", "provider-rejected", "invalid-tracking"].includes(String(detail.reason))
    )
      invalid();
  } else if (detail.kind === "outcome-unknown") {
    if (
      Object.keys(detail).length !== 2 ||
      !["interrupted", "unprovable-response", "lease-expired"].includes(String(detail.reason))
    )
      invalid();
  } else if (detail.kind === "not-attempted") {
    if (
      Object.keys(detail).length !== 2 ||
      !["session-unavailable", "detail-unavailable", "not-ready"].includes(String(detail.reason))
    )
      invalid();
  } else invalid();
}

function text(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 512) invalid();
}

function publicTrackingUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" && !url.username && !url.password && !url.port && url.hostname === "track.easypost.com"
    );
  } catch {
    return false;
  }
}
function invalid(): never {
  throw new OutboundSyncError("invalid-input", "Invalid tracking write-back payload.");
}
