import type { EbayGrant } from "../domain/configuration";
import { policyTypes } from "../domain/setup-material";
import { findSetupProblems, type SetupProblem } from "../domain/setup-problems";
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

export type SetupObservation = Readonly<{ result: SellerSetupResult; problems: readonly SetupProblem[] }>;
const unknown: SetupObservation = { result: "unknown", problems: [] };

export async function observeSelectedSetup(
  baseline: SetupSelection,
  grant: EbayGrant,
  read: SetupRead = readEbaySetupJson,
  // The scheduled reader holds credential and Connection locks. Leave 5 s for cancellation and COMMIT
  // before the platform worker's 15 s idle-in-transaction timeout.
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<SetupObservation> {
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
  if (authenticationDenied || signal.aborted || lists.locations.status !== "complete") return unknown;
  const incomplete = policyTypes.some((type) => lists[type].status !== "complete");
  const problems = findSetupProblems(baseline, lists);
  // An exact-key read distinguishes the captured deletion from a changing or inconsistent list.
  for (const { item, key, reason } of problems) {
    if (item !== "location" || reason !== "missing") continue;
    try {
      await boundedRead(selectedLocationUrl(grant.environment, key), grant.accessToken, signal);
      return unknown;
    } catch (error) {
      if (signal.aborted || !(error instanceof EbaySelectedLocationAbsent)) return unknown;
    }
  }
  if (incomplete) return unknown;
  return { result: problems.length ? "attention-required" : "current", problems };
}
