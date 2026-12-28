import type { ChannelHealthObservation, ChannelHealthSnapshot } from "../../connection-health/domain/contracts";
import { healthDigest } from "../../connection-health/domain/identity";
import type { SellerSetupResult } from "../domain/setup-reconciliation";

/**
 * What a setup check tells Connection Health, or nothing.
 *
 * eBay not answering is not a fault of the setup, so it is never reported. A problem is reported
 * once, when it starts: health pauses a Connection after repeated failures, and a setup problem only
 * stops new listings, never the price and stock updates of the ones on eBay. Each problem gets its
 * own fingerprint, so one that starts after another was fixed asks for the seller's attention again.
 */
export function setupHealthAnswer(
  health: ChannelHealthSnapshot,
  connectionId: string,
  result: SellerSetupResult,
  sourceWorkId: string,
): Pick<ChannelHealthObservation, "outcome" | "fingerprint"> | null {
  if (result === "unknown") return null;
  const known = health.reasons.find(({ reasonCode }) => reasonCode === "seller-setup");
  if (result === "current")
    return { outcome: "success", fingerprint: known?.fingerprint ?? healthDigest(["ebay-seller-setup", connectionId]) };
  if (known && known.state !== "closed") return null;
  return { outcome: "failure", fingerprint: healthDigest(["ebay-seller-setup", connectionId, sourceWorkId]) };
}
