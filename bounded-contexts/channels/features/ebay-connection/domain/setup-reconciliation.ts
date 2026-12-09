import type { DomainEventCodec } from "@chase-sets/event-core/codec";
import { definePolicy } from "@chase-sets/platform-policy/define-policy";
import { parseIsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import { healthDigest } from "../../connection-health/domain/identity";
import { closed } from "./oauth";
import { EbaySetupError } from "./setup-material";

const tuple = Object.freeze({
  cadenceSeconds: 86400,
  retryBackoffSeconds: Object.freeze([60, 300, 1800, 7200]),
  maxAttempts: 5,
});
export const ebaySellerSetupReconciliationPolicy = definePolicy({
  policyKey: "channels.ebay-seller-setup-reconciliation",
  contextName: "channels",
  schemaSummary: "channels.ebay-seller-setup-reconciliation/v1: fixed cadence, retry backoff and attempt budget",
  defaultValue: tuple,
  decodeValue(raw) {
    closed(raw, ["cadenceSeconds", "retryBackoffSeconds", "maxAttempts"]);
    if (
      raw.cadenceSeconds !== tuple.cadenceSeconds ||
      JSON.stringify(raw.retryBackoffSeconds) !== JSON.stringify(tuple.retryBackoffSeconds) ||
      raw.maxAttempts !== tuple.maxAttempts
    )
      throw new EbaySetupError("invalid-selection");
    return tuple;
  },
});

export const ebaySellerSetupPolicyVersion = 1;
export const ebaySellerSetupSweepIntervalMs = 60_000;
export type SellerSetupResult = "current" | "attention-required" | "unknown";
export type ChannelSellerSetupEligibility = Readonly<{
  schemaVersion: "ChannelSellerSetupEligibility/v1";
  connectionId: string;
  setupGeneration: number;
  scheduleGeneration: number;
  result: SellerSetupResult;
  eligible: boolean;
  observedAt: string;
}>;

export function decodeChannelSellerSetupEligibility(value: unknown): ChannelSellerSetupEligibility {
  closed(value, [
    "schemaVersion",
    "connectionId",
    "setupGeneration",
    "scheduleGeneration",
    "result",
    "eligible",
    "observedAt",
  ]);
  const { schemaVersion, connectionId, setupGeneration, scheduleGeneration, result, eligible, observedAt } = value;
  if (
    schemaVersion !== "ChannelSellerSetupEligibility/v1" ||
    typeof connectionId !== "string" ||
    !connectionId.length ||
    connectionId.length > 256 ||
    /[\u0000-\u001f]/u.test(connectionId) ||
    typeof setupGeneration !== "number" ||
    !Number.isSafeInteger(setupGeneration) ||
    setupGeneration < 1 ||
    typeof scheduleGeneration !== "number" ||
    !Number.isSafeInteger(scheduleGeneration) ||
    scheduleGeneration < 1 ||
    (result !== "current" && result !== "attention-required" && result !== "unknown") ||
    eligible !== (result === "current") ||
    typeof observedAt !== "string"
  )
    throw new EbaySetupError("invalid-selection");
  return {
    schemaVersion,
    connectionId,
    setupGeneration,
    scheduleGeneration,
    result,
    eligible,
    observedAt: parseIsoUtcTimestamp(observedAt),
  };
}

type EligibilityObserved = Readonly<{
  type: "channels.ebay-seller-setup.eligibility-observed";
  data: ChannelSellerSetupEligibility;
}>;
export const channelSellerSetupEligibilityCodec: DomainEventCodec<EligibilityObserved> = {
  encode: (event) => ({ eventType: event.type, payload: decodeChannelSellerSetupEligibility(event.data) }),
  decode: (stored) => {
    if (stored.eventType !== "channels.ebay-seller-setup.eligibility-observed")
      throw new EbaySetupError("invalid-selection");
    return { type: stored.eventType, data: decodeChannelSellerSetupEligibility(stored.payload) };
  },
};

export function sellerSetupWorkId(
  connectionId: string,
  setupGeneration: number,
  policyVersion: number,
  scheduleGeneration: number,
) {
  return healthDigest([
    "ebay-seller-setup",
    connectionId,
    setupGeneration,
    `${ebaySellerSetupReconciliationPolicy.policyKey}/v${policyVersion}`,
    scheduleGeneration,
  ]);
}

export function sellerSetupNextSchedule(result: SellerSetupResult, attempt: number, completedAt: Date) {
  const retry = result === "unknown" && attempt < tuple.maxAttempts;
  return {
    newCycle: !retry,
    dueAt: new Date(
      completedAt.getTime() + 1000 * (retry ? tuple.retryBackoffSeconds[attempt - 1] : tuple.cadenceSeconds),
    ),
  };
}

/** Host approval for one exact Sandbox Connection, separate from OAuth configuration. */
export type EbaySellerSetupReconciliationAdmission = Readonly<{
  environment: "sandbox";
  connectionId: string;
  accountId: string;
}>;
