import type { ChannelDriftClassification, ChannelDriftObservation, ChannelSourceAuthority } from "./contracts";

/**
 * A complete census collects every row it declares. Present rows are the managed part of one stored snapshot,
 * so they may be fewer than the snapshot holds but never more.
 */
export function localRowCountsAgree(
  authority: Extract<ChannelSourceAuthority, { kind: "complete" | "present-rows" }>,
): boolean {
  const total = authority.kind === "complete" ? authority.authorityTotal : authority.snapshotRowTotal;
  return (
    Number.isSafeInteger(total) &&
    Number.isSafeInteger(authority.collectedCount) &&
    authority.collectedCount >= 0 &&
    (authority.kind === "complete" ? authority.collectedCount === total : authority.collectedCount <= total)
  );
}

export function classifyChannelDrift(observation: ChannelDriftObservation): ChannelDriftClassification {
  const authority = observation.sourceAuthority;
  if (authority.kind !== "complete" && authority.kind !== "present-rows") return "source-unavailable";
  if (!observation.observed.present) return authority.kind === "complete" ? "structural" : "source-unavailable";

  const revisionUnavailable = observation.observed.revision === null;
  if (authority.kind === "present-rows" && !revisionUnavailable) return "source-unavailable";
  if (
    revisionUnavailable &&
    (!observation.expectedMaterialIdentity ||
      observation.observed.materialIdentity !== observation.expectedMaterialIdentity ||
      observation.expectedPrice.currency !== "USD" ||
      observation.observed.price.currency !== "USD" ||
      authority.collectedCount < 1 ||
      !localRowCountsAgree(authority) ||
      !Number.isSafeInteger(observation.observed.price.amountMinor) ||
      observation.observed.price.amountMinor < 0 ||
      !Number.isSafeInteger(observation.observed.quantity) ||
      observation.observed.quantity < 0 ||
      !/^[a-f0-9]{64}$/.test(observation.observed.fingerprint))
  )
    return "source-unavailable";

  const expectedMatches =
    (revisionUnavailable || observation.observed.revision === String(observation.expectedRevision)) &&
    observation.observed.price.amountMinor === observation.expectedPrice.amountMinor &&
    observation.observed.price.currency === observation.expectedPrice.currency &&
    observation.observed.quantity === observation.expectedQuantity &&
    (revisionUnavailable || observation.observed.fingerprint === observation.expectedMaterialFingerprint);
  if (expectedMatches) return "in-sync";

  const accepted = observation.acceptedForeignEdit;
  if (
    accepted !== null &&
    accepted.observedFingerprint === observation.observed.fingerprint &&
    accepted.expectedMaterialFingerprint === observation.expectedMaterialFingerprint
  ) {
    return "in-sync";
  }

  if (observation.lastSent && isOwnChange(observation.observed, observation, observation.lastSent)) return "in-sync";

  return !revisionUnavailable &&
    observation.lastAppliedRevision !== null &&
    observation.observed.revision === String(observation.lastAppliedRevision)
    ? "repairable"
    : "foreign-edit";
}

/**
 * Whether the channel can show this price and quantity with nobody editing the listing there. A value Chase Sets
 * last sent is one it has not replaced yet, and sales on the channel lower the quantity it sent. A quantity below
 * the expected one is a difference, unless Chase Sets still has a larger quantity to send.
 */
function isOwnChange(
  observed: Readonly<{ price: Readonly<{ amountMinor: number }>; quantity: number }>,
  expected: Pick<ChannelDriftObservation, "expectedPrice" | "expectedQuantity">,
  sent: NonNullable<ChannelDriftObservation["lastSent"]>,
): boolean {
  const price = observed.price.amountMinor;
  if (price !== sent.priceAmountMinor && price !== expected.expectedPrice.amountMinor) return false;
  if (observed.quantity >= sent.quantity)
    return observed.quantity === sent.quantity || observed.quantity === expected.expectedQuantity;
  return observed.quantity >= expected.expectedQuantity || expected.expectedQuantity > sent.quantity;
}
