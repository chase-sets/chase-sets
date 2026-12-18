import { OutboundSyncError } from "./contracts";

export const trackingWriteBackOperationKind = "tcgplayer-tracking-writeback" as const;
export const trackingWriteBackCapability = trackingWriteBackOperationKind;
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
  /** Empty by default; message delivery is intentionally not enabled by this slice. */
  shippedMessage: null;
}>;

export type ClaimedTrackingWriteBackOutcome = Readonly<{
  operationKind: typeof trackingWriteBackOperationKind;
  operationId: string;
  attemptId: string;
  claimGeneration: number;
  recordId: string;
  payloadDigest: string;
  outcome:
    | Readonly<{ kind: "applied"; message: "disabled" | "tracking-url-unavailable" | "sent" }>
    | Readonly<{ kind: "rejected"; reason: "tracking-url-unavailable" | "provider-rejected" | "invalid-tracking" }>
    | Readonly<{ kind: "not-attempted"; reason: "session-unavailable" | "detail-unavailable" | "not-ready" }>
    | Readonly<{ kind: "outcome-unknown"; reason: "interrupted" | "unprovable-response" | "lease-expired" }>;
}>;

export function isClaimedTrackingWriteBackOutcome(value: object): value is ClaimedTrackingWriteBackOutcome {
  return "operationKind" in value && value.operationKind === trackingWriteBackOperationKind;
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
  if (
    !trackingCarriers.includes(row.carrier as TrackingCarrier) ||
    (row.publicUrl !== null && !publicTrackingUrl(row.publicUrl)) ||
    row.shippedMessage !== null
  )
    invalid();
}

export function assertClaimedTrackingWriteBackOutcome(
  value: unknown,
): asserts value is ClaimedTrackingWriteBackOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const row = value as Record<string, unknown>;
  const keys = ["operationKind", "operationId", "attemptId", "claimGeneration", "recordId", "payloadDigest", "outcome"];
  if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) invalid();
  if (row.operationKind !== trackingWriteBackOperationKind) invalid();
  for (const key of ["operationId", "attemptId", "recordId", "payloadDigest"]) text(row[key]);
  if (typeof row.claimGeneration !== "number" || !Number.isSafeInteger(row.claimGeneration) || row.claimGeneration < 1)
    invalid();
  if (!row.outcome || typeof row.outcome !== "object" || Array.isArray(row.outcome)) invalid();
  const outcome = row.outcome as Record<string, unknown>;
  if (outcome.kind === "applied") {
    if (
      Object.keys(outcome).length !== 2 ||
      !["disabled", "tracking-url-unavailable", "sent"].includes(String(outcome.message))
    )
      invalid();
  } else if (outcome.kind === "rejected") {
    if (
      Object.keys(outcome).length !== 2 ||
      !["tracking-url-unavailable", "provider-rejected", "invalid-tracking"].includes(String(outcome.reason))
    )
      invalid();
  } else if (outcome.kind === "outcome-unknown") {
    if (
      Object.keys(outcome).length !== 2 ||
      !["interrupted", "unprovable-response", "lease-expired"].includes(String(outcome.reason))
    )
      invalid();
  } else if (outcome.kind === "not-attempted") {
    if (
      Object.keys(outcome).length !== 2 ||
      !["session-unavailable", "detail-unavailable", "not-ready"].includes(String(outcome.reason))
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
