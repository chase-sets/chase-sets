import type { EbayGrant } from "../domain/configuration";
import { materialFingerprint, policyTypes } from "../domain/setup-material";
import type { SetupSelection } from "../domain/setup-selection";
import type { SellerSetupResult } from "../domain/setup-reconciliation";
import {
  EbaySelectedLocationAbsent,
  EbaySetupAuthenticationDenied,
  readEbaySetupJson,
  readSetupLists,
  selectedLocationUrl,
  type SetupRead,
} from "./setup-listing";

const maxReads = 50;

export async function observeSelectedSetup(
  baseline: SetupSelection,
  grant: EbayGrant,
  read: SetupRead = readEbaySetupJson,
  // The scheduled reader holds credential and Connection locks. Leave 5 s for cancellation and COMMIT
  // before the platform worker's 15 s idle-in-transaction timeout.
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<SellerSetupResult> {
  let remaining = maxReads;
  let authenticationDenied = false;
  const boundedRead: SetupRead = async (url, token, deadline) => {
    deadline.throwIfAborted();
    if (authenticationDenied) throw new EbaySetupAuthenticationDenied();
    if (remaining <= 0) throw new Error("incomplete");
    remaining--;
    try {
      const result = await read(url, token, deadline);
      deadline.throwIfAborted();
      return result;
    } catch (error) {
      if (error instanceof EbaySetupAuthenticationDenied) authenticationDenied = true;
      throw error;
    }
  };
  const lists = await readSetupLists(grant, boundedRead, signal, maxReads - policyTypes.length);
  if (authenticationDenied || signal.aborted || lists.locations.status !== "complete") return "unknown";
  const incomplete = policyTypes.some((type) => lists[type].status !== "complete");
  let drift = false;
  for (const policy of baseline.policies) {
    if (lists[policy.policyType].status !== "complete") continue;
    const item = lists[policy.policyType].items.find(
      (item) => item[`${policy.policyType}PolicyId`] === policy.policyId,
    );
    if (!item || materialFingerprint(item) !== policy.materialFingerprint) drift = true;
  }
  const locations = new Map(lists.locations.items.map((item) => [item.merchantLocationKey, item]));
  const absent = new Set<string>();
  for (const pair of baseline.locationPairs) {
    const item = locations.get(pair.merchantLocationKey);
    if (!item) absent.add(pair.merchantLocationKey);
    if (!item || materialFingerprint(item) !== pair.materialFingerprint) drift = true;
  }
  // An exact-key read distinguishes the captured deletion from a changing or inconsistent list.
  for (const key of absent) {
    try {
      await boundedRead(selectedLocationUrl(grant.environment, key), grant.accessToken, signal);
      return "unknown";
    } catch (error) {
      if (signal.aborted || !(error instanceof EbaySelectedLocationAbsent)) return "unknown";
    }
  }
  return incomplete ? "unknown" : drift ? "attention-required" : "current";
}
