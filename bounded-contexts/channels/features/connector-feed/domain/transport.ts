import type { JsonObject, JsonValue } from "@chase-sets/primitives/json";
import {
  connectorClaimCapabilities,
  type ClaimedSubjectOutcome,
  type ConnectorClaimCapability,
} from "../../outbound-sync/domain/contracts";
import { assertClaimedSubjectOutcome } from "../../outbound-sync/domain/subject-outcome-validation";
import { assertClosedRecord } from "../../connections/domain/validation";
import { assertConnectorRunSettlement, type ConnectorRunSettlement } from "./run-settlement";
import {
  assertDerivedTcgplayerSnapshot,
  type DerivedTcgplayerSnapshot,
} from "../../tcgplayer-csv/domain/derived-snapshot";
import { connectorMaxOperations, type ConnectorPolicy } from "./policy";
import { canaryReservationPrefix } from "../../outbound-sync/domain/ready-to-ship-canary";

export const connectorInboundKinds = ["order", "export", "channel-order-fulfillment-observation/v1"] as const;
export type ConnectorInboundKind = (typeof connectorInboundKinds)[number];
export type ConnectorInbound = Readonly<{ externalReference: string; canaryReservationId?: string }> &
  (
    | Readonly<{
        inboundKind: "order" | "channel-order-fulfillment-observation/v1";
        payload: Readonly<{ version: 1; records: readonly JsonObject[] }>;
      }>
    | Readonly<{ inboundKind: "export"; payload: DerivedTcgplayerSnapshot }>
  );
export type ProviderWindow = Readonly<{
  reservationId: string;
  nonce: string;
  phase: "begin" | "complete";
  cooldownMs?: number;
}>;
export type ConnectorClaim = Readonly<{
  history?: "required" | "granted";
  /** The connector can list only the orders waiting to ship. Older connectors list every order. */
  newOrders?: true;
  /** The connector can say how an order waiting to ship is sent. */
  shipping?: true;
  /** Whether the connector may read TCGplayer product detail for SKU reads. */
  skuReads?: "required" | "granted";
  /** Whether the connector may read TCGplayer market prices for seller market evidence. */
  marketEvidence?: "required" | "granted";
  buyerMessages?: "required" | "granted";
  capabilities?: readonly ConnectorClaimCapability[];
  /** The connector can send a letter's buyer the shipped message. Older connectors get the letter without one. */
  letterMessages?: true;
  /** Sent by installed extensions built before the canary was retired. Accepted, and it asks for nothing. */
  readyToShipCanary?: true;
  providerWindow?: ProviderWindow;
  maxOperations?: number;
}>;
export type ConnectorReport = Readonly<{
  reservationId: string;
  outcomes: readonly ClaimedSubjectOutcome[];
  runSettlement?: ConnectorRunSettlement;
}>;
export class ConnectorTransportError extends Error {
  constructor(readonly code: "invalid-input" | "policy-unavailable") {
    super(code);
  }
}

export function assertConnectorInbound(value: unknown, policy: ConnectorPolicy): asserts value is ConnectorInbound {
  assertClosedRecord(
    value,
    ["inboundKind", "externalReference", "payload", "canaryReservationId"],
    "connector inbound",
  );
  if (
    Object.hasOwn(value, "canaryReservationId") &&
    (value.inboundKind !== "order" ||
      typeof value.canaryReservationId !== "string" ||
      !value.canaryReservationId.startsWith(canaryReservationPrefix) ||
      value.canaryReservationId.length !== 47)
  )
    invalid();
  if (
    typeof value.externalReference !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/.test(value.externalReference)
  )
    invalid();
  if (value.inboundKind === "export") {
    assertDerivedTcgplayerSnapshot(value.payload, {
      maxBytes: policy.maxIngestBytes,
      maxRecords: policy.maxIngestRecords,
    });
  } else if (value.inboundKind === "order" || value.inboundKind === "channel-order-fulfillment-observation/v1") {
    assertClosedRecord(value.payload, ["version", "records"], "opaque order payload");
    if (
      value.payload.version !== 1 ||
      !Array.isArray(value.payload.records) ||
      value.payload.records.length < 1 ||
      value.payload.records.length > policy.maxIngestRecords
    )
      invalid();
    for (const record of value.payload.records) {
      if (!record || typeof record !== "object" || Array.isArray(record)) invalid();
      assertOpaqueJson(record, policy.maxIngestBytes);
    }
  } else invalid();
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > policy.maxIngestBytes) invalid();
}

/** An empty claim is a heartbeat, not permission to reserve work. */
export function assertConnectorClaim(value: unknown): asserts value is ConnectorClaim {
  if (value && typeof value === "object" && Object.hasOwn(value, "providerWindow")) {
    assertClosedRecord(value, ["providerWindow"], "provider control");
    const window = value.providerWindow;
    assertClosedRecord(window, ["reservationId", "nonce", "phase", "cooldownMs"], "provider window");
    text(window.reservationId);
    text(window.nonce);
    if (
      window.reservationId.startsWith(canaryReservationPrefix) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(window.nonce) ||
      (window.phase !== "begin" && window.phase !== "complete") ||
      (Object.hasOwn(window, "cooldownMs") &&
        (typeof window.cooldownMs !== "number" ||
          !Number.isSafeInteger(window.cooldownMs) ||
          window.cooldownMs < 10_000 ||
          window.cooldownMs > 600_000))
    )
      invalid();
    return;
  }
  assertClosedRecord(
    value,
    [
      "capabilities",
      "readyToShipCanary",
      "maxOperations",
      "history",
      "newOrders",
      "shipping",
      "skuReads",
      "marketEvidence",
      "buyerMessages",
      "letterMessages",
    ],
    "connector claim",
  );
  if (Object.hasOwn(value, "history") && value.history !== "required" && value.history !== "granted") invalid();
  for (const ability of ["newOrders", "shipping"])
    if (Object.hasOwn(value, ability) && (value[ability] !== true || value.history !== "granted")) invalid();
  if (Object.hasOwn(value, "skuReads") && value.skuReads !== "required" && value.skuReads !== "granted") invalid();
  if (
    Object.hasOwn(value, "marketEvidence") &&
    value.marketEvidence !== "required" &&
    value.marketEvidence !== "granted"
  )
    invalid();
  if (Object.hasOwn(value, "buyerMessages") && value.buyerMessages !== "required" && value.buyerMessages !== "granted")
    invalid();
  if (
    Object.hasOwn(value, "maxOperations") &&
    (typeof value.maxOperations !== "number" ||
      !Number.isSafeInteger(value.maxOperations) ||
      value.maxOperations < 0 ||
      value.maxOperations > connectorMaxOperations)
  )
    invalid();
  if (Object.hasOwn(value, "readyToShipCanary") && value.readyToShipCanary !== true) invalid();
  if (Object.hasOwn(value, "letterMessages") && value.letterMessages !== true) invalid();
  if (!Object.hasOwn(value, "capabilities")) return;
  const capabilities = value.capabilities;
  if (
    !Array.isArray(capabilities) ||
    capabilities.length > connectorClaimCapabilities.length ||
    new Set(capabilities).size !== capabilities.length ||
    capabilities.some((capability) => !connectorClaimCapabilities.includes(capability))
  )
    invalid();
}

/**
 * A report that binds a connector-composed Staged run before any write; the run grammar is Channels' own.
 * `seller` is the signed-in TCGplayer seller the extension read Staged for, as the connection-salted digest
 * order history and market evidence report. Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export function isConnectorStagedRunBinding(
  value: unknown,
): value is Readonly<{ reservationId: string; seller: string; stagedRun: unknown }> {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(value, "stagedRun"))
    return false;
  assertClosedRecord(value, ["reservationId", "seller", "stagedRun"], "connector staged run binding");
  text(value.reservationId);
  if (typeof value.seller !== "string" || !/^[0-9a-f]{64}$/.test(value.seller)) invalid();
  return true;
}

/**
 * A report that journals a bound run's one Move to Live before the extension sends it; the Staged
 * verdict grammar is Channels' own. Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export function isConnectorLiveMoveAdmission(
  value: unknown,
): value is Readonly<{ reservationId: string; liveMove: Readonly<{ runId: string; stagedReadback: unknown }> }> {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(value, "liveMove"))
    return false;
  assertClosedRecord(value, ["reservationId", "liveMove"], "connector live move admission");
  text(value.reservationId);
  assertClosedRecord(value.liveMove, ["runId", "stagedReadback"], "connector live move");
  text(value.liveMove.runId);
  return true;
}

export function assertConnectorReport(value: unknown): asserts value is ConnectorReport {
  assertClosedRecord(value, ["reservationId", "outcomes", "runSettlement"], "connector report");
  text(value.reservationId);
  if (!Array.isArray(value.outcomes) || value.outcomes.length > connectorMaxOperations) invalid();
  for (const outcome of value.outcomes) {
    assertClaimedSubjectOutcome(outcome);
    assertOpaqueJson(outcome, 16_384);
  }
  if (Object.hasOwn(value, "runSettlement")) assertConnectorRunSettlement(value.runSettlement);
}

function assertOpaqueJson(value: unknown, maxBytes: number, depth = 0): asserts value is JsonValue {
  if (depth > 32) invalid();
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    if (value.length > maxBytes) invalid();
    scalar(value);
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) invalid();
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertOpaqueJson(item, maxBytes, depth + 1);
    return;
  }
  if (typeof value !== "object") invalid();
  for (const [key, item] of Object.entries(value)) {
    if (!key || key.length > 512 || ["__proto__", "prototype", "constructor"].includes(key)) invalid();
    scalar(key);
    assertOpaqueJson(item, maxBytes, depth + 1);
  }
}
function text(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) invalid();
  scalar(value);
}
function scalar(value: string): void {
  for (const character of value) {
    const point = character.codePointAt(0) ?? 0;
    if (point === 0 || (point >= 0xd800 && point <= 0xdfff)) invalid();
  }
}
function invalid(): never {
  throw new ConnectorTransportError("invalid-input");
}
