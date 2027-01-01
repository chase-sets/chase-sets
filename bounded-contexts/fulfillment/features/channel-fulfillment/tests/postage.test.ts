import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildTransportEvent, createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentAcceptedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import {
  PostageLabelProviderError,
  PostageLiveModeError,
  PostageRateChangedError,
  type BoughtPostageLabel,
  type PostageLabelProvider,
  type PostageProviderMode,
  type UspsShipmentRefund,
} from "@chase-sets/postage-labels";
import { defaultPostagePolicy } from "@chase-sets/product-measures";
import type { FulfillmentApiEnv } from "../../../api";
import {
  channelLabelVoidDigest,
  givesUpRefusedLabel,
  type ChannelLabelVoidRequest,
  type ClaimedPostageOperation,
  type PostageOperationAuthority,
} from "../../shipments/read-model/postage-operation-authority";
import { createChannelPackages, type ShippedLabel } from "../api/packages";
import { createChannelPostage, type PostageOperations, type PostageQueue } from "../api/postage";
import {
  createTestModeLabelFunding,
  type ChannelAddressPort,
  type ChannelLabelFunding,
  type LabelFundingHold,
  type PostageBatch,
  type PostageDocuments,
  type PostagePreview,
} from "../api/postage-contract";
import { packageSources } from "../api/package-rules";
import { createChannelPostageRoutes } from "../api/postage-route";
import { labelSheet } from "../api/label-sheets";
import { channelLabelPlan, combineKey, holdsLabelTarget, packageKeyDigest, postageBatchId } from "../domain/postage";
import { identicalShipTo, shipToBasis } from "../domain/ship-to";
import { channelFulfillmentRecordId } from "../domain/record";
import { PackageShippingError } from "../domain/package-shipping";
import type { ChannelShippingPreferences } from "../domain/shipping-preferences";
import { buildChannelObservationHandlers } from "../integrations/observations";
import { channelPackageStream, recordDispatchedEvent } from "../integrations/package-events";
import { readChannelRecordSnapshot } from "../integrations/snapshot";
import { readSlipLines } from "../read-model/card-details";
import { readChannelPackageStates, type ChannelPackagePage } from "../read-model/package-projection";
import type { ChannelRecordEntry } from "../read-model/pick-orders";
import {
  shipToCorrectedType,
  shipToCorrectionEvent,
  shipToCorrectionRemovedType,
  shipToCorrectionStamp,
  shipToCorrectionStream,
  type ShipToCorrection,
  type ShipToCorrections,
} from "../read-model/ship-to-corrections";
import { accepted as fixture, labelPdf, ports } from "./fixtures";

const seller = fixture.accountId;
const actor = {
  accountId: seller,
  tenantId: "tnt_identity",
  sessionId: "sess_1",
  membershipId: "mem_1",
  userId: "usr_1",
  permissions: ["fulfillment.view", "fulfillment.manage"],
  roleKey: "owner",
};
const context = {
  tenantId: actor.tenantId,
  audit: { performedByUserId: actor.userId, forAccountId: seller },
} as EventStoreContext;
const tenant = "tnt_channels_worker";
const acceptedType = "channels.order-fulfillment-observation.accepted";
const recordPrefix = "fulfillment.channel-fulfillment-record-";
const labelType = "fulfillment.channel-fulfillment-record.label-attached";
const confirmedType = "fulfillment.channel-postage-batch.confirmed";
const confirmedInPartsType = "fulfillment.channel-postage-batch.confirmed-in-parts";
const confirmedAnotherType = "fulfillment.channel-postage-batch.confirmed-another";
const confirmedPartType = "fulfillment.channel-postage-batch.confirmed-part";
/**
 * How the API before confirmations in parts (2631ea8a48 `readBatch`) finds a batch's confirmation,
 * pinned: the first `confirmed` event in its stream, read as the whole batch. For a batch it finds
 * none in, its batch, documents, labels and check routes answer 404, its Choose screen skips it, and
 * its buy cannot confirm it again: its routes take at most 100 orders and the stream already exists.
 */
const olderApiConfirmation = (history: readonly { eventType: string; payload: unknown }[]) =>
  (history.find((event) => event.eventType === confirmedType)?.payload ?? null) as {
    recordIds: string[];
    packages: { recordId: string }[];
  } | null;
/** The older API's confirmed event's fields in its order (2631ea8a48 `buy`), and each package's. */
const olderConfirmationKeys = [
  "batch",
  "attempt",
  "digest",
  "recordIds",
  "separate",
  "totalCents",
  "currency",
  "packages",
  "covered",
];
const olderPackageKeys = [
  "recordId",
  "externalOrderReference",
  "tenantId",
  "version",
  "mailpiece",
  "service",
  "amountCents",
  "currency",
  "parcelReasons",
  "signature",
  "inputs",
  "weightOunces",
];
const active = new Set(["reserved", "invoking", "ambiguous", "provider-succeeded", "effect-applied"]);

/** The purchase ledger's rules, in memory: one operation per key and one active label per order. */
function memoryOperations(clock: () => Date, shipped: (packageId: string) => Promise<boolean>) {
  const rows = new Map<string, PostageOperationAuthority>();
  let sequence = 0;
  const save = (row: PostageOperationAuthority) => (rows.set(row.operation_id, row), row);
  const claim = (operation: PostageOperationAuthority, status: string): ClaimedPostageOperation | null => {
    const row = rows.get(operation.operation_id);
    const now = clock().getTime();
    if (
      !row ||
      row.status !== status ||
      row.lifecycle_generation !== operation.lifecycle_generation ||
      (row.claim_token && row.claim_expires_at && new Date(row.claim_expires_at).getTime() > now)
    )
      return null;
    return save({
      ...row,
      claim_token: randomUUID(),
      claim_expires_at: new Date(now + 60_000).toISOString(),
      lifecycle_generation: row.lifecycle_generation + 1,
      updated_at: new Date(now).toISOString(),
    }) as ClaimedPostageOperation;
  };
  /** Closes a label's purchase and the holds of the orders it was combined with. */
  const giveUp = (request: ChannelLabelVoidRequest, lead: string, at: string) => {
    for (const row of rows.values()) {
      const held = row.request_json as { batch?: string; combinedInto?: string };
      const member =
        request.recordIds.slice(1).includes(row.subject_id) &&
        held.batch === request.batch &&
        held.combinedInto === lead;
      const given = row.operation_id === request.purchaseOperationId && row.status === "effect-applied";
      if (given || (member && active.has(row.status)))
        save({ ...row, status: "failed-safe", closed_reason: "label-voided", completed_at: at });
    }
  };
  const operations: PostageOperations = {
    async reserve(input) {
      const existing = [...rows.values()].find(
        (row) =>
          row.tenant_id === input.tenantId &&
          row.seller_account_id === input.sellerAccountId &&
          row.key_digest === input.keyDigest,
      );
      if (existing) {
        if (existing.request_hash !== input.requestHash) throw new Error("Idempotency key reused for another command.");
        return {
          operation: existing,
          created: false,
          targetConflict: existing.closed_reason === "active-target-conflict",
        };
      }
      const conflict = [...rows.values()].some(
        (row) => row.subject_id === input.subjectId && row.target_key === input.targetKey && active.has(row.status),
      );
      const at = input.now ?? clock().toISOString();
      const row = save({
        operation_key: `postage-operation/v1:${input.keyDigest}`,
        operation_id: `pop_${++sequence}`,
        operation_kind: input.operationKind,
        subject_kind: input.subjectKind,
        subject_id: input.subjectId,
        tenant_id: input.tenantId,
        seller_account_id: input.sellerAccountId,
        key_digest: input.keyDigest,
        request_hash: input.requestHash,
        target_key: input.targetKey,
        provider_name: input.providerName,
        provider_mode: input.providerMode,
        provider_idempotency_key: conflict ? null : `cs_ful_${input.keyDigest.slice(0, 16)}`,
        provider_result_json: null,
        request_json: input.request,
        status: conflict ? "failed-safe" : "reserved",
        lifecycle_generation: 0,
        claim_token: null,
        claim_expires_at: null,
        closed_reason: conflict ? "active-target-conflict" : null,
        provider_invoked: false,
        provider_shipment_id: null,
        provider_label_id: null,
        tracking_identifier: null,
        created_at: at,
        updated_at: at,
        completed_at: conflict ? at : null,
      });
      return { operation: row, created: true, targetConflict: conflict };
    },
    claimReserved: async (operation) => claim(operation, "reserved"),
    claimFinalization: async (operation) => claim(operation, "provider-succeeded"),
    claimAmbiguous: async (operation) => claim(operation, "ambiguous"),
    async release(held) {
      const row = rows.get(held.operation_id);
      if (row?.claim_token === held.claim_token && row.lifecycle_generation === held.lifecycle_generation)
        save({ ...row, claim_token: null, claim_expires_at: null, updated_at: clock().toISOString() });
    },
    async transition(input) {
      const row = rows.get(input.claim.operation_id);
      if (
        !row ||
        row.claim_token !== input.claim.claim_token ||
        row.lifecycle_generation !== input.claim.lifecycle_generation ||
        row.status !== input.from ||
        new Date(row.claim_expires_at!).getTime() <= clock().getTime()
      )
        return null;
      return save({
        ...row,
        status: input.to,
        provider_invoked: input.providerInvoked ?? row.provider_invoked,
        provider_shipment_id: input.providerShipmentId ?? row.provider_shipment_id,
        provider_label_id: input.providerLabelId ?? row.provider_label_id,
        tracking_identifier: input.trackingIdentifier ?? row.tracking_identifier,
        provider_result_json: input.providerResult ?? row.provider_result_json,
        closed_reason: input.closedReason ?? row.closed_reason,
        completed_at: input.completedAt ?? row.completed_at,
        updated_at: clock().toISOString(),
      });
    },
    async expireInvoking(operationId) {
      const row = rows.get(operationId);
      if (!row || row.status !== "invoking" || new Date(row.claim_expires_at!).getTime() > clock().getTime())
        return null;
      return save({
        ...row,
        status: "ambiguous",
        closed_reason: "invocation-outcome-unknown",
        claim_token: null,
        claim_expires_at: null,
        updated_at: clock().toISOString(),
      });
    },
    byDigests: async ({ tenantId, sellerAccountId, keyDigests }) =>
      [...rows.values()].filter(
        (row) =>
          row.tenant_id === tenantId &&
          row.seller_account_id === sellerAccountId &&
          keyDigests.includes(row.key_digest),
      ),
    active: async ({ sellerAccountId, subjectIds }) =>
      [...rows.values()].filter(
        (row) =>
          row.seller_account_id === sellerAccountId &&
          row.operation_kind === "purchase-usps-label" &&
          subjectIds.includes(row.subject_id) &&
          active.has(row.status),
      ),
    async standsUnshipped({ tenantId, sellerAccountId, purchaseOperationId }) {
      const purchase = rows.get(purchaseOperationId);
      if (
        !purchase ||
        purchase.tenant_id !== tenantId ||
        purchase.seller_account_id !== sellerAccountId ||
        purchase.status !== "effect-applied"
      )
        return false;
      return !(await shipped((purchase.request_json as { packageId?: string }).packageId ?? purchase.subject_id));
    },
    async startVoid({ tenantId, request, now }) {
      const purchase = rows.get(request.purchaseOperationId);
      if (!purchase || purchase.tenant_id !== tenantId || purchase.status !== "effect-applied") return null;
      // Another label for an order names the package it ships as.
      if (await shipped((purchase.request_json as { packageId?: string }).packageId ?? purchase.subject_id))
        return null;
      const keyDigest = channelLabelVoidDigest(purchase.operation_id);
      const { operation } = await operations.reserve({
        tenantId,
        sellerAccountId: purchase.seller_account_id,
        subjectKind: purchase.subject_kind,
        subjectId: purchase.subject_id,
        keyDigest,
        requestHash: keyDigest,
        targetKey: `void:${purchase.operation_id}`,
        operationKind: "void-label",
        providerName: purchase.provider_name,
        providerMode: purchase.provider_mode,
        request,
        now,
      });
      if (operation.status === "failed-safe" && givesUpRefusedLabel(operation.provider_mode, request))
        giveUp(request, operation.subject_id, now);
      return operation;
    },
    async recordVoided({ claim, refused, providerResult, now }) {
      const voided = await operations.transition({
        claim,
        from: "reserved",
        to: refused ? "failed-safe" : "provider-succeeded",
        providerInvoked: true,
        providerResult,
        ...(refused ? { closedReason: "provider-refund-rejected", completedAt: now } : {}),
      });
      if (!voided) return null;
      giveUp(claim.request_json as ChannelLabelVoidRequest, claim.subject_id, now);
      return voided as ClaimedPostageOperation;
    },
    async giveBackUncharged({ claim, from, providerLabelId, closedReason, request, now }) {
      const closing = await operations.transition({
        claim,
        from,
        to: "reserved",
        providerInvoked: true,
        providerLabelId,
        closedReason,
      });
      if (!closing) return null;
      const keyDigest = channelLabelVoidDigest(closing.operation_id);
      const { operation } = await operations.reserve({
        tenantId: closing.tenant_id,
        sellerAccountId: closing.seller_account_id,
        subjectKind: closing.subject_kind,
        subjectId: closing.subject_id,
        keyDigest,
        requestHash: keyDigest,
        targetKey: `void:${closing.operation_id}`,
        operationKind: "void-label",
        providerName: closing.provider_name,
        providerMode: closing.provider_mode,
        request,
        now,
      });
      return operation;
    },
    openVoids: async ({ providerName, providerMode, limit }) =>
      [...rows.values()]
        .filter(
          (row) =>
            row.operation_kind === "void-label" &&
            row.provider_name === providerName &&
            row.provider_mode === providerMode &&
            (row.status === "reserved" || row.status === "provider-succeeded"),
        )
        .slice(0, limit),
    /** Like the ledger query: what each status waits before it is listed, longest untouched first. */
    async unfinishedPurchases({ providerName, providerMode, limit }) {
      const now = clock().getTime();
      const since = (at: string | null) => (at ? now - new Date(at).getTime() : 0);
      const minutes = 60_000;
      return [...rows.values()]
        .filter(
          (row) =>
            row.subject_kind === "channel-fulfillment-record" &&
            row.operation_kind === "purchase-usps-label" &&
            row.provider_name === providerName &&
            row.provider_mode === providerMode &&
            (((row.status === "provider-succeeded" || row.status === "ambiguous") &&
              since(row.updated_at) > (since(row.created_at) < 24 * 60 * minutes ? 5 : 6 * 60) * minutes) ||
              (row.status === "invoking" && since(row.claim_expires_at) > 5 * minutes) ||
              (row.status === "reserved" && row.closed_reason !== null && since(row.updated_at) > 5 * minutes) ||
              (row.status === "reserved" &&
                row.closed_reason === null &&
                (row.request_json as { another?: unknown } | null)?.another !== undefined &&
                since(row.created_at) > 15 * minutes &&
                (!row.claim_expires_at || since(row.claim_expires_at) > 0))),
        )
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.operation_id.localeCompare(b.operation_id))
        .slice(0, limit);
    },
  };
  return {
    operations,
    rows,
    at: (subjectId: string) => [...rows.values()].filter((row) => row.subject_id === subjectId),
    /**
     * Whether a package's label may ship: bought, not voided or being voided, and not named by a
     * purchase that replaces it, bought or not yet settled.
     */
    shippable({ tenantId, sellerAccountId, keyDigest }: ShippedLabel) {
      const find = (digest: string) =>
        [...rows.values()].find(
          (row) => row.tenant_id === tenantId && row.seller_account_id === sellerAccountId && row.key_digest === digest,
        );
      const purchase = find(keyDigest);
      if (purchase?.status !== "effect-applied") return false;
      const voided = find(channelLabelVoidDigest(purchase.operation_id));
      if (voided && voided.status !== "failed-safe") return false;
      return ![...rows.values()].some(
        (row) =>
          row.operation_kind === "purchase-usps-label" &&
          row.subject_id === purchase.subject_id &&
          active.has(row.status) &&
          (row.request_json as { replaces?: string } | null)?.replaces === purchase.operation_id,
      );
    },
  };
}

/**
 * The corrections table's rules, in memory: one row per order, saved together with the record of
 * the change, and refused while a purchase holds the order's label target.
 */
function memoryCorrections(
  ledger: ReturnType<typeof memoryOperations>,
  append: (input: ReturnType<typeof shipToCorrectionEvent>) => Promise<unknown>,
) {
  const rows = new Map<string, ShipToCorrection & { sellerAccountId: string; originalReceivedAt: string }>();
  // The record of each order's last change, which stays when its row is deleted.
  const last = new Map<string, boolean>();
  let down = false;
  const corrections: ShipToCorrections = {
    async read({ sellerAccountId, recordIds }) {
      if (down) throw new Error("corrections unavailable");
      return new Map(
        recordIds.flatMap((id) => {
          const row = rows.get(id);
          return row && row.sellerAccountId === sellerAccountId ? [[id, row] as const] : [];
        }),
      );
    },
    async change(input) {
      if (down) throw new Error("corrections unavailable");
      const existing = rows.get(input.recordId) ?? null;
      if (existing && existing.sellerAccountId !== input.sellerAccountId) return { outcome: "stale", correction: null };
      if (existing?.attempt === input.attempt)
        return { outcome: identicalShipTo(existing.shipTo, input.shipTo) ? "saved" : "stale", correction: existing };
      if ((existing?.revision ?? 0) !== input.expectedRevision) return { outcome: "stale", correction: existing };
      if (
        ledger
          .at(input.recordId)
          .some(
            (row) =>
              (row.target_key === input.targetKey || row.target_key.startsWith(`${input.targetKey}:another:`)) &&
              active.has(row.status),
          )
      )
        return { outcome: "busy", correction: existing };
      const revision = input.expectedRevision + 1;
      const saved = {
        recordId: input.recordId,
        sellerAccountId: input.sellerAccountId,
        revision,
        basis: input.basis,
        shipTo: input.shipTo,
        attempt: input.attempt,
        correctedByUserId: input.context.audit.performedByUserId,
        correctedAt: input.now,
        originalReceivedAt: input.originalReceivedAt,
      };
      rows.set(input.recordId, saved);
      last.set(input.recordId, input.shipTo !== null);
      await append(shipToCorrectionEvent(input, revision));
      return { outcome: "saved", correction: saved };
    },
    async lapsed({ recordIds }) {
      if (down) throw new Error("corrections unavailable");
      return new Set(recordIds.filter((id) => last.get(id) && !rows.has(id)));
    },
    async unchanged({ stamps }) {
      if (down) throw new Error("corrections unavailable");
      return [...stamps].every(([id, stamp]) => shipToCorrectionStamp(rows.get(id)) === stamp);
    },
    async renew({ sellerAccountId, recordId, stamp, originalReceivedAt }) {
      if (down) throw new Error("corrections unavailable");
      const row = rows.get(recordId);
      if (
        row?.shipTo &&
        row.sellerAccountId === sellerAccountId &&
        shipToCorrectionStamp(row) === stamp &&
        row.originalReceivedAt < originalReceivedAt
      )
        rows.set(recordId, { ...row, originalReceivedAt });
    },
  };
  return {
    corrections,
    rows,
    setDown: (next: boolean) => void (down = next),
    /** What the retention sweep does: the row goes, and the record of the change stays. */
    sweep: (recordId: string) => rows.delete(recordId),
  };
}

type Outcome = "buy" | "lost" | "dropped" | "slow" | "refuse-rate" | "lost-tracking" | Promise<"buy">;

/** How the carrier answers a refund: an unanswered request says nothing either way. */
type Refund = UspsShipmentRefund["status"] | "unanswered";

type FakeShipment = {
  id: string;
  subjectId: string;
  serviceLevel: string;
  mode: PostageProviderMode;
  label: BoughtPostageLabel | null;
  buying: boolean;
  /** Its label was sold without the insurance asked for. */
  uninsured?: boolean;
};

/**
 * A provider that behaves like EasyPost: a shipment is created without buying, and a shipment is
 * bought at most once. Buying a bought shipment answers with its label; buying one whose purchase is
 * still running is refused. Every label it ever makes is a charge. A live one sells only where live
 * labels are turned on.
 */
function fakeProvider(mode: PostageProviderMode = "test", liveShipments = false) {
  const rates: Record<string, number> = { First: 73, GroundAdvantage: 499, Priority: 1045 };
  const shipments = new Map<string, FakeShipment>();
  const charges: string[] = [];
  const buys: string[] = [];
  const finishing: (() => void)[] = [];
  let shipmentMode: PostageProviderMode = mode;
  let sellsLive = liveShipments;
  let behavior: (subjectId: string) => Outcome = () => "buy";
  let retrieveDown = false;
  let insures = true;
  let documentsDown = false;
  const documentReads: string[] = [];
  let refund: Refund = "refunded";
  /** How the carrier says a bought label's refund stands when the shipment is read; none by default. */
  let standing: UspsShipmentRefund["status"] | undefined;
  const refundAsks: string[] = [];
  /** A label's whole price: its rate, and 1% of what it insures. */
  const price = (serviceLevel: string, insuranceAmount?: string | null) =>
    rates[serviceLevel]! + Number(insuranceAmount ?? 0);
  const charge = (shipment: FakeShipment, insuranceAmount?: string | null, tracking = true) => {
    charges.push(shipment.subjectId);
    shipment.uninsured = Boolean(insuranceAmount) && !insures;
    shipment.label = {
      providerName: "sandbox-usps",
      providerMode: shipment.mode,
      providerShipmentId: shipment.id,
      providerLabelId: `pl_${shipment.id}`,
      carrierName: "USPS",
      serviceLevel: shipment.serviceLevel,
      labelDocumentUrl: `https://sandbox.chasesets.test/labels/${shipment.id}.pdf`,
      trackingIdentifier: tracking ? `9400${String(charges.length).padStart(18, "0")}` : null,
      postageAmountCents: price(shipment.serviceLevel, insuranceAmount),
      postageCurrency: "USD",
      purchasedAt: "2026-12-14T12:00:00.000Z",
    };
    return shipment.label;
  };
  /** Its label, unless that came without its insurance: then only the label's name, to give it back by. */
  const answer = (shipment: FakeShipment) => {
    if (!shipment.uninsured) return shipment.label!;
    const { providerShipmentId, providerLabelId, trackingIdentifier } = shipment.label!;
    throw new PostageLabelProviderError({
      kind: "capability",
      capability: "insurance",
      message: "Not insured.",
      boughtLabel: { providerShipmentId, providerLabelId, trackingIdentifier },
    });
  };
  const provider: PostageLabelProvider = {
    providerName: "sandbox-usps",
    providerMode: mode,
    liveShipments,
    quoteUspsLabel: vi.fn(async (request) => ({
      providerName: "sandbox-usps",
      providerMode: mode,
      carrierName: "USPS",
      serviceLevel: request.serviceLevel,
      postageAmountCents: price(request.serviceLevel, request.insuranceAmount),
      postageCurrency: "USD",
    })),
    createUspsShipment: vi.fn(async (request) => {
      if (mode !== "test" && !sellsLive) throw new PostageLiveModeError({ message: "Live key." });
      const id = `shp_${shipments.size + 1}`;
      shipments.set(id, {
        id,
        subjectId: request.subjectId,
        serviceLevel: request.serviceLevel,
        mode: shipmentMode,
        label: null,
        buying: false,
      });
      return { providerName: "sandbox-usps", providerMode: mode, providerShipmentId: id };
    }),
    buyUspsShipment: vi.fn(async (request) => {
      buys.push(request.providerShipmentId);
      const shipment = shipments.get(request.providerShipmentId);
      if (!shipment) throw new PostageLabelProviderError({ kind: "provider", message: "Not found" });
      if (shipment.mode !== mode) throw new PostageLiveModeError({ message: "A shipment in another mode." });
      if (shipment.label) return answer(shipment);
      if (mode !== "test" && !sellsLive) throw new PostageLiveModeError({ message: "Live key." });
      if (shipment.buying)
        throw new PostageLabelProviderError({ kind: "provider", message: "SHIPMENT.PURCHASE.IN_PROGRESS" });
      const outcome = behavior(shipment.subjectId);
      if (
        outcome === "refuse-rate" ||
        price(shipment.serviceLevel, request.insuranceAmount) > request.maxPostage.amountCents
      )
        throw new PostageRateChangedError({
          message: "Rate went up.",
          quotedAmountCents: request.maxPostage.amountCents,
          currentAmountCents: request.maxPostage.amountCents + 50,
        });
      if (outcome === "buy") {
        charge(shipment, request.insuranceAmount);
        return answer(shipment);
      }
      if (outcome === "dropped") throw new Error("connect ECONNREFUSED");
      if (outcome === "lost") {
        charge(shipment, request.insuranceAmount);
        throw new Error("socket hang up");
      }
      if (outcome === "lost-tracking") {
        charge(shipment, request.insuranceAmount, false);
        throw new Error("socket hang up");
      }
      shipment.buying = true;
      if (outcome === "slow") {
        // The request gives up; the provider finishes the purchase later.
        finishing.push(() => {
          shipment.buying = false;
          charge(shipment, request.insuranceAmount);
        });
        throw new Error("request timed out");
      }
      await outcome;
      shipment.buying = false;
      charge(shipment, request.insuranceAmount);
      return answer(shipment);
    }),
    retrieveUspsShipment: vi.fn(async ({ providerShipmentId, insuranceAmount }) => {
      const shipment = shipments.get(providerShipmentId);
      if (retrieveDown || !shipment) throw new PostageLabelProviderError({ kind: "provider", message: "Unavailable" });
      return (
        shipment.label && {
          ...shipment.label,
          ...(standing ? { refund: standing } : {}),
          ...(insuranceAmount && shipment.uninsured ? { lacksInsurance: true as const } : {}),
        }
      );
    }),
    readLabelDocument: vi.fn(async ({ providerShipmentId, labelDocumentUrl, maxBytes }) => {
      documentReads.push(providerShipmentId);
      const shipment = shipments.get(providerShipmentId);
      if (documentsDown || !shipment?.label || shipment.label.labelDocumentUrl !== labelDocumentUrl)
        throw new PostageLabelProviderError({ kind: "provider", message: "Unavailable" });
      const bytes = labelPdf(providerShipmentId);
      // As the contract asks: a document over the caller's allowance is refused, never returned.
      if (maxBytes !== undefined && bytes.byteLength > maxBytes)
        throw new PostageLabelProviderError({ kind: "provider", message: "Too large" });
      return { contentType: "application/pdf" as const, bytes };
    }),
    purchaseUspsLabel: vi.fn(async () => {
      throw new Error("Channel postage never buys through purchaseUspsLabel.");
    }),
    voidLabel: vi.fn(),
    refundUspsShipment: vi.fn(async ({ providerShipmentId }) => {
      refundAsks.push(providerShipmentId);
      if (refund === "unanswered") throw new Error("request timed out");
      return { status: refund, refundReference: `re_${providerShipmentId}` };
    }),
  };
  return {
    provider,
    refundAsks,
    setRefund: (next: Refund) => void (refund = next),
    rates,
    shipments,
    charges,
    buys,
    chargesFor: (subjectId: string) => charges.filter((id) => id === subjectId).length,
    shipmentsFor: (subjectId: string) => [...shipments.values()].filter((s) => s.subjectId === subjectId).length,
    setBehavior: (next: (subjectId: string) => Outcome) => void (behavior = next),
    setRetrieveDown: (down: boolean) => void (retrieveDown = down),
    setInsures: (next: boolean) => void (insures = next),
    setStandingRefund: (next: UspsShipmentRefund["status"] | undefined) => void (standing = next),
    setDocumentsDown: (down: boolean) => void (documentsDown = down),
    documentReads,
    setShipmentMode: (next: PostageProviderMode) => void (shipmentMode = next),
    setSellsLive: (next: boolean) => void (sellsLive = next),
    finishSlow: () => finishing.splice(0).forEach((finish) => finish()),
  };
}

/** A wallet fake: holds are keyed by operation, so a repeated hold, charge or release counts once. */
function wallet(availableCents: number) {
  const holds = new Map<string, LabelFundingHold>();
  const settled = new Map<string, number>();
  const released = new Set<string>();
  const refunded = new Map<string, number>();
  let available = availableCents;
  const funding: ChannelLabelFunding = {
    source: async () => ({ kind: "wallet", availableCents: available, currency: "USD" }),
    async reserve(hold) {
      if (holds.has(hold.operationId)) return "held";
      if (hold.amountCents > available) return "insufficient";
      available -= hold.amountCents;
      holds.set(hold.operationId, hold);
      return "held";
    },
    async settle(hold, label) {
      if (!settled.has(hold.operationId)) settled.set(hold.operationId, label.postageAmountCents ?? hold.amountCents);
    },
    async release(hold) {
      if (!holds.has(hold.operationId) || released.has(hold.operationId)) return;
      released.add(hold.operationId);
      available += hold.amountCents;
    },
    async refund({ operationId }) {
      const paid = settled.get(operationId);
      if (paid === undefined || refunded.has(operationId)) return;
      refunded.set(operationId, paid);
      available += paid;
    },
  };
  return {
    funding,
    holds,
    settled,
    refunded,
    released,
    available: () => available,
    add: (cents: number) => void (available += cents),
  };
}

function setup(
  options: {
    mode?: PostageProviderMode;
    /** Turns on real labels, for a provider in production mode. */
    liveShipments?: boolean;
    funding?: ChannelLabelFunding;
    budgetMs?: number;
    quoteBudgetMs?: number;
    concurrency?: number;
    labelSheetBytes?: number;
    /** Plan shared packages, so orders to one address on one connection combine. */
    combine?: boolean;
    /** Reads the addresses a channel keeps. */
    shipTo?: ChannelAddressPort["channelShipToResolver"];
    /** Reads when a channel's kept address was received. */
    shipToKept?: ChannelAddressPort["channelKeptShipToResolver"];
    /** Lets the seller correct where an order ships. */
    corrections?: boolean;
    packageState?: (packageIds: readonly string[]) => Promise<ReadonlyMap<string, ChannelPackagePage>>;
    /** Says what each card is, for the packing slips. */
    cards?: Parameters<typeof readSlipLines>[2];
  } = {},
) {
  const { eventStore: store } = createInMemoryEventStore();
  let now = new Date("2026-12-14T12:00:00.000Z");
  const clock = () => now;
  const resolvers = ports();
  resolvers.productMeasureResolver.mockImplementation(async (ids) =>
    ids.map((productId) => ({
      product_id: productId,
      measure_snapshot: {
        productId,
        catalogItemId: "cat_1",
        measureVersion: "v1",
        selectedOptions: [],
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.01,
        unitWeightOunces: 0.1,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-height",
        source: "profile",
        confidence: "measured",
      },
    })),
  );
  const receive = buildChannelObservationHandlers(store, store.appendToStream, resolvers);
  const unavailable = new Set<string>();
  /** Orders changed outside this flow since they were read: their version moved on. */
  const changed = new Map<string, number>();
  /** Stock locations whose address changed after their orders arrived. No order gets a new version. */
  const moved = new Set<string>();
  /** Orders read in another tenant. */
  const tenants = new Map<string, string>();
  /** Orders that can no longer be read at all, even for printing. */
  const gone = new Set<string>();
  const history = async (id: string) => (await store.readAll()).filter((event) => event.streamId === recordPrefix + id);
  const read = async (ids: readonly string[], ready: boolean, includeDispatched = false) => {
    const entries: ChannelRecordEntry[] = [];
    for (const id of ids) {
      const events = await history(id);
      if (
        !events.length ||
        (ready && unavailable.has(id)) ||
        (!includeDispatched &&
          events.some((event) => event.eventType === "fulfillment.channel-fulfillment-record.dispatched"))
      )
        continue;
      const record = readChannelRecordSnapshot(events) as ChannelFulfillmentRecordSnapshot;
      entries.push({
        record,
        tenantId: tenants.get(id) ?? tenant,
        version: events.at(-1)!.streamVersion + (changed.get(id) ?? 0),
        labeled: events.some((event) => event.eventType === labelType),
        dispatched: events.some((event) => event.eventType === "fulfillment.channel-fulfillment-record.dispatched"),
      });
    }
    return entries;
  };
  const records = vi.fn(
    async (_access: unknown, ids: readonly string[]): Promise<ChannelRecordEntry[] | null> => read(ids, true),
  );
  /** Records for printing, in any state, within the caller's scope. */
  const entries = async (
    access: { locationScope?: readonly string[] },
    ids: readonly string[],
    includeDispatched = false,
  ) =>
    (await read(ids, false, includeDispatched)).filter(
      ({ record }) =>
        !gone.has(record.channelFulfillmentRecordId) &&
        (!access.locationScope || record.lines.every((line) => access.locationScope!.includes(line.storageLocationId))),
    );
  /** The seller's records whose every line is inside the caller's scope, in any state. */
  const visible = async (access: { accountId: string; locationScope?: readonly string[] }, ids: readonly string[]) => {
    const seen = new Set<string>();
    for (const id of ids) {
      const record = readChannelRecordSnapshot(await history(id)) as ChannelFulfillmentRecordSnapshot | undefined;
      if (
        record?.sellerAccountId === access.accountId &&
        (!access.locationScope || record.lines.every((line) => access.locationScope!.includes(line.storageLocationId)))
      )
        seen.add(id);
    }
    return seen;
  };
  /** Package states from the store's own events, as the SQL reads them. */
  const packageState = (ids: readonly string[]) =>
    readChannelPackageStates(
      {
        query: async (_sql: string, [streams]: [string[]]) => ({
          rows: (await store.readAll())
            .filter((event) => streams.includes(event.streamId))
            .map((event) => ({ stream_id: event.streamId, event_type: event.eventType, payload: event.payload })),
        }),
      } as never,
      ids,
    );
  /**
   * Like the ledger query: confirmed batches with a package, in the confirmation or any of its
   * parts, whose purchase is not closed or whose real label is not on a shipped package, newest first.
   */
  const unfinishedBatches = async ({
    tenantId,
    accountId,
    limit,
  }: {
    tenantId: string;
    accountId: string;
    limit: number;
  }) => {
    const events = await store.readAll();
    const dispatched = new Set(
      events
        .filter((event) => event.eventType === "fulfillment.channel-package.dispatched")
        .map((event) => (event.payload as { packageId: string }).packageId),
    );
    const toShipCount = (batch: string) =>
      [...ledger.rows.values()].filter((row) => {
        const request = row.request_json as { batch?: string; combinedInto?: string; packageId?: string };
        return (
          request.batch === batch &&
          !request.combinedInto &&
          row.operation_kind === "purchase-usps-label" &&
          row.status === "effect-applied" &&
          row.provider_mode === "production" &&
          !dispatched.has(request.packageId ?? row.subject_id) &&
          // A label that a later, still standing label replaced is not one to ship.
          ![...ledger.rows.values()].some(
            (other) =>
              other.operation_kind === "purchase-usps-label" &&
              other.status === "effect-applied" &&
              (other.request_json as { replaces?: string }).replaces === row.operation_id,
          )
        );
      }).length;
    return events
      .filter(
        (event) =>
          (event.eventType === confirmedType ||
            event.eventType === confirmedInPartsType ||
            event.eventType === confirmedAnotherType) &&
          event.tenantId === tenantId &&
          event.forAccountId === accountId,
      )
      .filter((event) => {
        const payload = event.payload as { batch: string };
        const packages = events
          .filter(
            (part) =>
              part.streamId === event.streamId &&
              (part.eventType === confirmedType ||
                part.eventType === confirmedInPartsType ||
                part.eventType === confirmedAnotherType ||
                part.eventType === confirmedPartType),
          )
          .flatMap((part) => (part.payload as { packages: { recordId: string }[] }).packages);
        return (
          toShipCount(payload.batch) > 0 ||
          packages.some(
            (pkg) =>
              !ledger
                .at(pkg.recordId)
                .some(
                  (row) =>
                    (row.request_json as { batch?: string }).batch === payload.batch &&
                    (row.status === "effect-applied" || row.status === "failed-safe"),
                ),
          )
        );
      })
      .reverse()
      .slice(0, limit)
      .map((event) => {
        const id = event.streamId.replace("fulfillment.channel-postage-batch-", "");
        return { id, toShipCount: toShipCount(id) };
      });
  };
  /** Like the ledger count: real labels not on a shipped package. */
  const unshipped = async (accountId: string) =>
    (await unfinishedBatches({ tenantId: actor.tenantId, accountId, limit: 100 })).reduce(
      (total, batch) => total + batch.toShipCount,
      0,
    );
  const accepted: string[] = [];
  /** The pick queue, in acceptance order, fifty to a page. */
  const queue: PostageQueue = async (_access, cursor, exclude) => {
    const skipped = await exclude(accepted);
    const left = accepted.filter((id) => !skipped.has(id) && !unavailable.has(id));
    const start = cursor ? Number(cursor) : 0;
    const items = left.slice(start, start + 50).map((recordId) => ({ recordId }));
    return {
      orderCount: left.length,
      readyCount: left.length,
      blockedCount: 0,
      items,
      nextCursor: start + 50 < left.length ? String(start + 50) : null,
    };
  };
  const provider = fakeProvider(options.mode, options.liveShipments);
  const ledger = memoryOperations(clock, async (packageId) =>
    (await store.readAll()).some(
      (event) =>
        event.streamId === channelPackageStream(packageId) &&
        event.eventType === "fulfillment.channel-package.dispatched",
    ),
  );
  const corrected = memoryCorrections(ledger, (input) => store.appendToStream(input));
  let preferences: ChannelShippingPreferences | undefined;
  const postage = createChannelPostage({
    store,
    records,
    visible,
    unfinishedBatches,
    queue,
    unshipped,
    ...(options.corrections ? { corrections: corrected.corrections } : {}),
    operations: ledger.operations,
    provider: provider.provider,
    funding: options.funding ?? createTestModeLabelFunding(provider.provider),
    entries,
    slipLines: (accountId, records) => readSlipLines(records, accountId, options.cards ?? {}),
    shipTo: options.shipTo,
    shipToKept: options.shipToKept,
    sources: () => {
      const { plan, ...reads } = packageSources({
        ...resolvers,
        storageLocationShipFromResolver: async (id, account) => {
          const location = await resolvers.storageLocationShipFromResolver(id, account);
          return location && moved.has(id)
            ? { ...location, ship_from_address: { ...location.ship_from_address, line1: "5 New St" } }
            : location;
        },
      });
      return options.combine ? { ...reads, plan } : reads;
    },
    preferences: async () => preferences,
    now: clock,
    budgetMs: options.budgetMs,
    quoteBudgetMs: options.quoteBudgetMs,
    concurrency: options.concurrency,
    labelSheetBytes: options.labelSheetBytes,
    packageState: options.packageState ?? packageState,
  });
  const packages = createChannelPackages({
    store,
    batch: postage.batch,
    records: (access, ids) => entries(access, ids, true),
    appendShipped: async (label, inputs) => {
      if (!ledger.shippable(label)) throw new PackageShippingError("label-required", "The label was voided.");
      return store.appendToStreams!(inputs);
    },
  });
  let orders = 0;
  /** A small order ships as a letter; a valuable one must ship as a parcel. */
  const accept = async (
    kind: "letter" | "parcel" = "letter",
    {
      storageLocationId,
      quantity = 2,
      providerKey = fixture.providerKey,
      ...value
    }: Partial<
      Pick<
        ChannelOrderFulfillmentAcceptedPayload,
        | "productAmount"
        | "currencyCode"
        | "shipTo"
        | "connectionId"
        | "externalOrderReference"
        | "providerKey"
        | "label"
        | "shippingOption"
      > & { storageLocationId: string; quantity: number }
    > = {},
  ) => {
    const line = fixture.lines[0]!;
    const reference = `order-${++orders}`;
    const data: ChannelOrderFulfillmentAcceptedPayload = {
      ...fixture,
      providerKey,
      externalOrderReference: reference,
      lines: [
        {
          ...line,
          saleKey: { ...line.saleKey, providerKey, orderLineIdentity: reference },
          quantity,
          unitPriceAmount: kind === "letter" ? "1.50" : line.unitPriceAmount,
          ...(storageLocationId ? { storageLocationId } : {}),
        },
      ],
      productAmount: kind === "letter" ? "3.00" : fixture.productAmount,
      ...value,
    };
    await receive[acceptedType]!(
      buildTransportEvent(acceptedType, data, {
        tenantId: tenant,
        audit: { performedByUserId: "usr_worker", forAccountId: seller },
      }),
    );
    const id = channelFulfillmentRecordId(data);
    accepted.push(id);
    return id;
  };
  const labels = async (id?: string) =>
    (await store.readAll()).filter(
      (event) => event.eventType === labelType && (!id || event.streamId === recordPrefix + id),
    );
  const confirm = async (recordIds: string[]) => {
    const preview = (await postage.preview(actor, context, recordIds)) as PostagePreview;
    return { preview, input: { recordIds, attempt: preview.attempt, digest: preview.digest } };
  };
  const buyAll = async (recordIds: string[]) => {
    const { preview, input } = await confirm(recordIds);
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    return { preview, batch, input };
  };
  /** Buys labels and treats them as real ones: a live key is never used here. */
  const buyReal = async (recordIds: string[]) => {
    const bought = await buyAll(recordIds);
    for (const id of recordIds)
      for (const row of ledger.at(id)) ledger.rows.set(row.operation_id, { ...row, provider_mode: "production" });
    return bought;
  };
  /** Buys real labels, and reads every later answer from the live provider that sold them. */
  const buyLive = async (recordIds: string[]) => {
    const bought = await buyReal(recordIds);
    (provider.provider as { providerMode: PostageProviderMode }).providerMode = "production";
    return bought;
  };
  const check = async (attempt: string, recordId: string) =>
    (await postage.check(actor, context, attempt, recordId)) as PostageBatch;
  return {
    store,
    postage,
    packages,
    provider,
    ledger,
    corrected,
    records,
    unavailable,
    changed,
    moved,
    tenants,
    gone,
    resolvers,
    accept,
    labels,
    confirm,
    buyAll,
    buyReal,
    buyLive,
    check,
    /** What the seller saved, or nothing when they never did. */
    prefer: (next: ChannelShippingPreferences | undefined) => void (preferences = next),
    advance: (ms: number) => void (now = new Date(now.getTime() + ms)),
  };
}

describe("seller batch postage", () => {
  it("reviews one letter with its service, price and total, then buys exactly one test label", async () => {
    const { accept, postage, provider, labels, buyAll } = setup();
    const id = await accept("letter");
    const preview = (await postage.preview(actor, context, [id])) as PostagePreview;
    expect(preview).toMatchObject({
      packageCount: 1,
      totalCents: 73,
      currency: "USD",
      canBuy: true,
      funding: { kind: "test" },
      excluded: [],
      byService: [{ service: "First", count: 1, totalCents: 73 }],
    });
    expect(preview.packages[0]).toMatchObject({ recordId: id, mailpiece: "letter", service: "First", amountCents: 73 });
    expect(JSON.stringify(preview)).not.toContain("1 Test St");
    expect(provider.shipments.size).toBe(0);

    const { batch } = await buyAll([id]);
    expect(batch).toMatchObject({ packageCount: 1, boughtCount: 1, paidCents: 73, done: true, notices: [] });
    expect(batch.packages[0]).toMatchObject({ state: "bought", labelUrl: expect.stringContaining("shp_1") });
    // A letter's barcode is never shown as tracking.
    expect(batch.packages[0]).not.toHaveProperty("trackingIdentifier");
    expect(provider.provider.createUspsShipment).toHaveBeenCalledWith(
      expect.objectContaining({ serviceLevel: "First", labelSize: "7x3" }),
    );
    expect(provider.buys).toEqual(["shp_1"]);
    expect(provider.provider.buyUspsShipment).toHaveBeenCalledWith(
      expect.objectContaining({ providerShipmentId: "shp_1", maxPostage: { amountCents: 73, currency: "USD" } }),
    );
    expect(provider.charges).toEqual([id]);
    // A test label stays on the purchase ledger and the batch; the order's record never carries it.
    expect(await labels(id)).toHaveLength(0);

    const again = (await postage.preview(actor, context, [id])) as PostagePreview;
    expect(again).toMatchObject({ packageCount: 0, canBuy: false, excluded: [{ recordId: id, code: "labeled" }] });
  });

  it("defaults each package to its plan's service, shows parcel tracking and says why it is a parcel", async () => {
    const { accept, postage, buyAll } = setup();
    const letter = await accept("letter");
    const parcel = await accept("parcel");
    const preview = (await postage.preview(actor, context, [letter, parcel])) as PostagePreview;
    expect(preview.packages.map((pkg) => [pkg.mailpiece, pkg.service, pkg.amountCents])).toEqual([
      ["letter", "First", 73],
      ["parcel", "GroundAdvantage", 499 + 500],
    ]);
    expect(preview.totalCents).toBe(1_072);
    expect(preview.packages[1]!.notes).toContain("Order order-2 is worth too much for a letter, so it ships tracked.");
    const { batch } = await buyAll([letter, parcel]);
    expect(batch).toMatchObject({ boughtCount: 2, paidCents: 1_072, done: true });
    expect(batch.packages[1]!.trackingIdentifier).toMatch(/^9400/);
  });

  it.each([
    ["USD 49.99", { productAmount: "49.99", currencyCode: "USD" }, "letter", null],
    [
      "USD 50.00",
      { productAmount: "50.00", currencyCode: "USD" },
      "parcel",
      "is worth too much for a letter, so it ships tracked.",
    ],
    ["CAD 3.00", { productAmount: "3.00", currencyCode: "CAD" }, "parcel", "its value could not be verified."],
    ["USD 3.005", { productAmount: "3.005", currencyCode: "USD" }, "parcel", "its value could not be verified."],
    ["USD 3", { productAmount: "3", currencyCode: "USD" }, "letter", null],
    ["no currency", { productAmount: "3.00", currencyCode: "" }, "parcel", "its value could not be verified."],
    ["no amount", { productAmount: undefined, currencyCode: "USD" }, "parcel", "its value could not be verified."],
  ] as const)("ships %s untracked only below a verified USD 50.00", async (_name, value, mailpiece, note) => {
    const { accept, postage } = setup();
    const id = await accept("letter", value);
    const preview = (await postage.preview(actor, context, [id])) as PostagePreview;
    expect(preview.packages[0]).toMatchObject({
      mailpiece,
      service: mailpiece === "letter" ? "First" : "GroundAdvantage",
    });
    if (note) expect(preview.packages[0]!.notes.join(" ")).toContain(note);
    else expect(preview.packages[0]!.notes).toEqual([]);
  });

  it("buys five hundred packages from one confirmation over several requests, four at a time, and refuses more", async () => {
    const { accept, provider, confirm, postage, store, advance } = setup({ budgetMs: 2_000 });
    const ids: string[] = [];
    // Each to its own address, so each package is quoted on its own.
    for (let index = 0; index < 500; index++)
      ids.push(
        await accept(index % 10 ? "letter" : "parcel", { shipTo: { ...fixture.shipTo, line1: `${index} Main St` } }),
      );
    const { preview, input } = await confirm(ids);
    expect(preview).toMatchObject({ packageCount: 500, canBuy: true });
    expect(preview).not.toHaveProperty("quoting");
    const quotes = vi.mocked(provider.provider.quoteUspsLabel!);
    expect(quotes).toHaveBeenCalledTimes(500);
    // Each purchase takes a tenth of a second of its request's time.
    const buy = vi.mocked(provider.provider.buyUspsShipment!);
    const original = buy.getMockImplementation()!;
    let buying = 0;
    let most = 0;
    buy.mockImplementation(async (request) => {
      most = Math.max(most, ++buying);
      await new Promise((resolve) => setTimeout(resolve, 0));
      advance(100);
      try {
        return await original(request);
      } finally {
        buying--;
      }
    });
    const requests: PostageBatch[] = [];
    do requests.push((await postage.buy(actor, context, input)) as PostageBatch);
    while (!requests.at(-1)!.done && requests.length < 100);
    const batch = requests.at(-1)!;
    // No request stays open for every package: each answers with progress and the next continues.
    expect(requests.length).toBeGreaterThan(5);
    expect(requests[0]).toMatchObject({ done: false, packageCount: 500 });
    expect(requests[0]!.boughtCount).toBeLessThan(500);
    expect(requests[0]!.waitingCount + requests[0]!.buyingCount).toBeGreaterThan(0);
    expect(batch).toMatchObject({ packageCount: 500, boughtCount: 500, done: true });
    expect(most).toBeLessThanOrEqual(4);
    expect(new Set(provider.charges).size).toBe(500);
    expect(provider.charges).toHaveLength(500);
    expect(provider.shipments.size).toBe(500);
    // The confirmation bought at the review's rates without quoting them again.
    expect(quotes).toHaveBeenCalledTimes(500);
    // It is recorded in parts, each within the event payload limit, and read back whole and in order.
    const recorded = await readCompleteStream(store, { streamId: `fulfillment.channel-postage-batch-${batch.batch}` });
    expect(recorded[0]!.eventType).toBe(confirmedInPartsType);
    expect(recorded.length).toBeGreaterThan(1);
    // An older API finds no confirmation in it, so it can neither show a part of it as the batch nor buy.
    expect(olderApiConfirmation(recorded)).toBeNull();
    expect(recorded.slice(1).every((event) => event.eventType === confirmedPartType)).toBe(true);
    expect(recorded.every((event) => Buffer.byteLength(JSON.stringify(event.payload)) <= 60 * 1024)).toBe(true);
    expect(batch.recordIds).toEqual(ids);
    expect(batch.packages.map((pkg) => pkg.recordId)).toEqual(ids);

    const app = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", actor);
        c.set("context", context as never);
        await next();
      })
      .route("/p", createChannelPostageRoutes(postage));
    const tooMany = await app.request("/p/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recordIds: [...ids, "cfr_" + "f".repeat(64)] }),
    });
    expect(tooMany.status).toBe(400);
    const buyTooMany = await app.request("/p/buy", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, recordIds: [...ids, "cfr_" + "f".repeat(64)] }),
    });
    expect(buyTooMany.status).toBe(400);
    expect(provider.charges).toHaveLength(500);
  }, 30_000);

  it("records a confirmation of up to a hundred orders exactly as the older API does, in one event", async () => {
    const { accept, store, buyAll } = setup();
    const ids = [await accept("letter"), await accept("parcel"), await accept("letter")];
    const { batch } = await buyAll(ids);
    expect(batch).toMatchObject({ packageCount: 3, boughtCount: 3, done: true });
    const recorded = await readCompleteStream(store, { streamId: `fulfillment.channel-postage-batch-${batch.batch}` });
    expect(recorded.map((event) => event.eventType)).toEqual([confirmedType]);
    // The older API's event byte for byte: its fields in its order, no parts, each package without its orders.
    const payload = JSON.parse(JSON.stringify(recorded[0]!.payload)) as Record<string, unknown> & {
      packages: Record<string, unknown>[];
    };
    expect(Object.keys(payload)).toEqual(olderConfirmationKeys);
    expect(payload.packages.map((pkg) => Object.keys(pkg))).toEqual(ids.map(() => olderPackageKeys));
    // So the older API reads it whole after a rollback or during a rolling deploy.
    const older = olderApiConfirmation(recorded)!;
    expect(older.recordIds).toEqual(ids);
    expect(older.packages.map((pkg) => pkg.recordId)).toEqual(ids);
  });

  it("confirms more than a hundred orders under a head an older API cannot mistake, and stops one missing a part", async () => {
    const { accept, store, postage, provider, confirm, buyAll } = setup();
    const ids: string[] = [];
    for (let index = 0; index < 101; index++) ids.push(await accept());
    const { input, preview } = await confirm(ids);
    expect(preview).toMatchObject({ packageCount: 101, canBuy: true });
    // The store loses a part of the confirmation: its head announces one more part than it holds.
    const append = store.appendToStream.bind(store);
    (store as { appendToStream: typeof append }).appendToStream = (request) =>
      append(
        request.events[0]?.eventType === confirmedInPartsType
          ? {
              ...request,
              events: request.events.map((event, index) =>
                index
                  ? event
                  : {
                      ...event,
                      payload: { ...(event.payload as object), parts: (event.payload as { parts: number }).parts + 1 },
                    },
              ),
            }
          : request,
      );
    await expect(postage.buy(actor, context, input)).rejects.toThrow("missing a part");
    const recorded = await readCompleteStream(store, {
      streamId: `fulfillment.channel-postage-batch-${postageBatchId(seller, preview.attempt)}`,
    });
    expect(recorded[0]!.eventType).toBe(confirmedInPartsType);
    expect(olderApiConfirmation(recorded)).toBeNull();
    // Nothing is bought or shown from a batch that cannot be read whole, on any later request either.
    await expect(postage.buy(actor, context, input)).rejects.toThrow("missing a part");
    await expect(postage.batch(actor, context, preview.attempt)).rejects.toThrow("missing a part");
    await expect(postage.documents(actor, context, preview.attempt)).rejects.toThrow("missing a part");
    expect(provider.charges).toHaveLength(0);
    expect(provider.shipments.size).toBe(0);
    // Its attempt is never reviewed again as unconfirmed.
    const again = (await postage.preview(actor, context, ids, [], {}, preview.attempt)) as PostagePreview;
    expect(again.attempt).not.toBe(preview.attempt);
    // It is not offered to continue, and it does not keep the seller's other batches from being listed.
    const other = await accept();
    provider.setBehavior(() => "lost");
    const { preview: otherPreview } = await buyAll([other]);
    const ready = (await postage.ready(actor, context)) as { unfinished: { attempt: string }[] };
    expect(ready.unfinished.map((batch) => batch.attempt)).toEqual([otherPreview.attempt]);
  }, 30_000);

  it("gets the rates of hundreds of packages over several review requests and quotes each once", async () => {
    const { accept, provider, postage, advance } = setup({ quoteBudgetMs: 1_000 });
    const ids: string[] = [];
    for (let index = 0; index < 250; index++)
      ids.push(await accept("letter", { shipTo: { ...fixture.shipTo, line1: `${index} Main St` } }));
    // Each quote takes a twentieth of a second of its request's time.
    const quotes = vi.mocked(provider.provider.quoteUspsLabel!);
    const original = quotes.getMockImplementation()!;
    quotes.mockImplementation(async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      advance(50);
      return original(request);
    });
    let preview = (await postage.preview(actor, context, ids)) as PostagePreview;
    expect(preview).toMatchObject({ canBuy: false, packages: [], packageCount: 0 });
    expect(preview.quoting).toMatchObject({ packageCount: 250 });
    expect(preview.quoting!.quotedCount).toBeGreaterThan(0);
    expect(preview.quoting!.quotedCount).toBeLessThan(250);
    const { attempt } = preview;
    let turns = 1;
    while (preview.quoting && turns < 50) {
      const before = preview.quoting.quotedCount;
      preview = (await postage.preview(actor, context, ids, [], {}, attempt)) as PostagePreview;
      turns++;
      expect(preview.attempt).toBe(attempt);
      if (preview.quoting) expect(preview.quoting.quotedCount).toBeGreaterThan(before);
    }
    expect(turns).toBeGreaterThan(2);
    expect(preview).toMatchObject({ packageCount: 250, totalCents: 250 * 73, canBuy: true });
    expect(quotes).toHaveBeenCalledTimes(250);
    // Confirming before the rates expire buys at them, quoting nothing again.
    const input = { recordIds: ids, attempt, digest: preview.digest };
    let batch = (await postage.buy(actor, context, input)) as PostageBatch;
    while (!batch.done) batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch).toMatchObject({ boughtCount: 250, paidCents: 250 * 73 });
    expect(quotes).toHaveBeenCalledTimes(250);
    expect(provider.charges).toHaveLength(250);
    // A confirmed attempt is never reviewed again: a new review starts its own.
    const again = (await postage.preview(actor, context, ids, [], {}, attempt)) as PostagePreview;
    expect(again.attempt).not.toBe(attempt);
  });

  it("confirms a review still getting rates only once it has them all, and shows it instead", async () => {
    const { accept, provider, postage, advance } = setup({ quoteBudgetMs: 100 });
    const ids: string[] = [];
    for (let index = 0; index < 4; index++)
      ids.push(await accept("letter", { shipTo: { ...fixture.shipTo, line1: `${index} Main St` } }));
    const quotes = vi.mocked(provider.provider.quoteUspsLabel!);
    const original = quotes.getMockImplementation()!;
    quotes.mockImplementation(async (request) => {
      advance(200);
      return original(request);
    });
    const partial = (await postage.preview(actor, context, ids)) as PostagePreview;
    expect(partial.quoting).toBeDefined();
    const result = await postage.buy(actor, context, {
      recordIds: ids,
      attempt: partial.attempt,
      digest: partial.digest,
    });
    expect(result).toMatchObject({ error: "rates_changed", preview: { attempt: partial.attempt, canBuy: false } });
    expect(provider.shipments.size).toBe(0);
  });

  it("never buys twice when the same confirmation is sent again, at the same time or later", async () => {
    const { accept, postage, provider, confirm } = setup();
    const ids = [await accept(), await accept(), await accept("parcel")];
    const { input } = await confirm(ids);
    const [first, second] = (await Promise.all([
      postage.buy(actor, context, input),
      postage.buy(actor, context, input),
    ])) as PostageBatch[];
    const third = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(provider.charges).toHaveLength(3);
    expect(provider.shipments.size).toBe(3);
    expect(third).toMatchObject({ boughtCount: 3, done: true });
    expect([first!.batch, second!.batch, third.batch].every((batch) => batch === third.batch)).toBe(true);

    // A second review of the same orders cannot buy them again either.
    const fresh = (await postage.preview(actor, context, ids)) as PostagePreview;
    expect(fresh.canBuy).toBe(false);
    expect(fresh.excluded.map((exclusion) => exclusion.code)).toEqual(["labeled", "labeled", "labeled"]);
  });

  it("quotes an expired review again, refuses it when a rate changed, and confirms it when none did", async () => {
    const { accept, postage, provider, confirm, advance } = setup();
    const id = await accept();
    const { input } = await confirm([id]);
    provider.rates.First = 78;
    advance(16 * 60_000);
    const result = await postage.buy(actor, context, input);
    expect(result).toMatchObject({ error: "rates_changed", preview: { totalCents: 78 } });
    expect(provider.shipments.size).toBe(0);

    const other = await accept();
    const second = await confirm([other]);
    advance(16 * 60_000);
    const quoted = vi.mocked(provider.provider.quoteUspsLabel!).mock.calls.length;
    const batch = (await postage.buy(actor, context, second.input)) as PostageBatch;
    expect(vi.mocked(provider.provider.quoteUspsLabel!).mock.calls.length).toBe(quoted + 1);
    expect(batch).toMatchObject({ boughtCount: 1, paidCents: 78, done: true });
  });

  it("quotes identical shipments once in a review and buys each as its own label", async () => {
    const { accept, postage, provider, buyAll } = setup();
    const ids = [await accept(), await accept(), await accept()];
    const { preview, batch } = await buyAll(ids);
    expect(preview).toMatchObject({ packageCount: 3, totalCents: 3 * 73 });
    expect(provider.provider.quoteUspsLabel).toHaveBeenCalledTimes(1);
    expect(batch).toMatchObject({ boughtCount: 3, done: true });
    expect(provider.shipments.size).toBe(3);
  });

  it("never pays more than the reviewed rate when it rises while the review stands", async () => {
    const { accept, postage, provider, confirm } = setup();
    const id = await accept();
    const { input } = await confirm([id]);
    provider.rates.First = 78;
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages.map((pkg) => [pkg.state, pkg.reason])).toEqual([["not-bought", "rate-changed"]]);
    expect(provider.charges).toEqual([]);
    expect(provider.provider.buyUspsShipment).toHaveBeenCalledWith(
      expect.objectContaining({ maxPostage: { amountCents: 73, currency: "USD" } }),
    );
  });

  it("does not buy a package whose rate rose after confirmation and releases its hold", async () => {
    const money = wallet(10_000);
    const { accept, postage, provider, confirm } = setup({ funding: money.funding });
    const ids = [await accept(), await accept()];
    const { input } = await confirm(ids);
    provider.setBehavior((subjectId) => (subjectId === ids[1] ? "refuse-rate" : "buy"));
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages.map((pkg) => [pkg.state, pkg.reason])).toEqual([
      ["bought", undefined],
      ["not-bought", "rate-changed"],
    ]);
    expect(batch.notices).toEqual([expect.objectContaining({ code: "rate-changed" })]);
    expect(money.settled.size).toBe(1);
    expect(money.released.size).toBe(1);
    expect(money.available()).toBe(10_000 - 73);
  });

  it("returns a refused purchase's money on the next request when the wallet did not answer", async () => {
    const money = wallet(10_000);
    let down = true;
    const release = vi.fn(async (hold: LabelFundingHold) => {
      if (down) throw new Error("wallet unavailable");
      await money.funding.release(hold);
    });
    const { accept, postage, provider, confirm, records } = setup({ funding: { ...money.funding, release } });
    const { input } = await confirm([await accept()]);
    provider.setBehavior(() => "refuse-rate");
    // The money is still held, so the purchase is not closed: closing it would leave nothing to return it.
    const held = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(held).toMatchObject({ done: false, packages: [{ state: "buying" }] });
    expect(money.available()).toBe(10_000 - 73);

    // Returning it needs nothing about the order, which cannot be read or planned right now.
    down = false;
    records.mockResolvedValue(null);
    const closed = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(closed).toMatchObject({ done: true, packages: [{ state: "not-bought", reason: "rate-changed" }] });
    expect(money.available()).toBe(10_000);
    expect(money.settled.size).toBe(0);
    expect(provider.shipments.size).toBe(1);
    expect(provider.charges).toEqual([]);
    expect(release).toHaveBeenLastCalledWith(expect.objectContaining({ context }));
  });

  it("closes a refused purchase even when the carrier answers after the claim lapsed", async () => {
    const money = wallet(10_000);
    const { accept, postage, provider, confirm, advance } = setup({ funding: money.funding });
    const { input } = await confirm([await accept()]);
    provider.setBehavior(() => {
      advance(61_000);
      return "refuse-rate";
    });
    const refused = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(refused).toMatchObject({ done: true, packages: [{ state: "not-bought", reason: "rate-changed" }] });
    expect(money.available()).toBe(10_000);

    provider.setBehavior(() => "buy");
    await postage.buy(actor, context, input);
    expect(provider.buys).toHaveLength(1);
    expect(provider.charges).toEqual([]);
  });

  it("never buys a label on money a slower request is still returning", async () => {
    const money = wallet(10_000);
    let answer: () => void = () => {};
    const release = vi.fn(async (hold: LabelFundingHold) => {
      if (release.mock.calls.length === 1) await new Promise<void>((resolve) => (answer = resolve));
      await money.funding.release(hold);
    });
    const { accept, postage, provider, confirm, advance } = setup({ funding: { ...money.funding, release } });
    const { input } = await confirm([await accept()]);
    provider.setBehavior(() => "refuse-rate");
    const slow = postage.buy(actor, context, input);
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));

    // The first request's claim lapses while the wallet is slow, and the rate is acceptable again.
    advance(61_000);
    provider.setBehavior(() => "buy");
    const resumed = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(resumed).toMatchObject({ done: true, packages: [{ state: "not-bought", reason: "rate-changed" }] });
    answer();
    await slow;
    expect(provider.charges).toEqual([]);
    expect(provider.buys).toHaveLength(1);
    expect(money.settled.size).toBe(0);
    expect(money.available()).toBe(10_000);
  });

  it("buys what the wallet covers, in order, and says how many it covered", async () => {
    const money = wallet(160);
    const { accept, postage, provider, confirm } = setup({ funding: money.funding });
    const ids = [await accept(), await accept(), await accept()];
    const { preview, input } = await confirm(ids);
    expect(preview.funding).toEqual({
      kind: "wallet",
      availableCents: 160,
      balanceAfterCents: 160 - 219,
      coversCount: 2,
      coversCents: 146,
      shortfallCents: 219 - 160,
    });
    expect(preview.canBuy).toBe(true);
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch).toMatchObject({ boughtCount: 2, notBoughtCount: 1, done: true });
    expect(batch.packages[2]).toMatchObject({ state: "not-bought", reason: "funding-insufficient" });
    expect(batch.notices[0]).toMatchObject({
      code: "funding-insufficient",
      message: "Your wallet covered 2 of 3 labels.",
      amountCents: 73,
    });
    expect(provider.charges).toHaveLength(2);
  });

  it("buys only the packages the review said the wallet covers, even when a later one would fit", async () => {
    const money = wallet(150);
    const { accept, postage, provider, confirm } = setup({ funding: money.funding, concurrency: 1 });
    const ids = [await accept(), await accept("parcel"), await accept()];
    const { preview, input } = await confirm(ids);
    expect(preview.funding).toMatchObject({ coversCount: 1, coversCents: 73 });
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages.map((pkg) => [pkg.state, pkg.reason])).toEqual([
      ["bought", undefined],
      ["not-bought", "funding-insufficient"],
      ["not-bought", "funding-insufficient"],
    ]);
    // Sending the confirmation again buys nothing more: the third letter fits the 77 cents left,
    // but the seller was promised one label.
    await postage.buy(actor, context, input);
    expect(provider.charges).toHaveLength(1);
    expect(money.available()).toBe(150 - 73);
  });

  it("asks for a new review when the wallet grows after a review that covered fewer labels", async () => {
    const money = wallet(73);
    const { accept, postage, provider, confirm } = setup({ funding: money.funding });
    const { preview, input } = await confirm([await accept(), await accept()]);
    expect(preview.funding).toMatchObject({ coversCount: 1 });
    money.add(73);
    expect(await postage.buy(actor, context, input)).toMatchObject({
      error: "rates_changed",
      preview: { funding: { kind: "wallet", availableCents: 146 } },
    });
    expect(provider.charges).toHaveLength(0);
  });

  it("buys nothing and says what to add when the wallet covers no label", async () => {
    const money = wallet(50);
    const { accept, postage, provider, confirm } = setup({ funding: money.funding });
    const { preview, input } = await confirm([await accept(), await accept()]);
    expect(preview.funding).toMatchObject({ coversCount: 0, coversCents: 0, shortfallCents: 146 - 50 });
    expect(preview).toMatchObject({ canBuy: false });
    expect(preview.blocker).toBeUndefined();
    expect(await postage.buy(actor, context, input)).toMatchObject({ error: "cannot_buy" });
    expect(provider.charges).toHaveLength(0);
  });

  it("keeps a review the wallet cannot cover, so it is found again after funds were added", async () => {
    const money = wallet(73);
    const { accept, postage, provider } = setup({ funding: money.funding, combine: true });
    const [a, b] = [await accept(), await accept()];
    const short = (await postage.preview(actor, context, [a, b], [a], { [b]: 2.5 })) as PostagePreview;
    expect(short.funding).toMatchObject({ coversCount: 1 });
    money.add(500);
    const again = (await postage.resume(actor, context, short.attempt)) as PostagePreview;
    expect(again).toMatchObject({ attempt: short.attempt, recordIds: [a, b], separate: [a, b], packageCount: 2 });
    expect(again.packages[1]).toMatchObject({ recordId: b, weighed: true, weightOunces: 2.5 });
    expect(again.funding).not.toHaveProperty("shortfallCents");
    expect(
      await postage.buy(actor, context, {
        recordIds: again.recordIds,
        attempt: again.attempt,
        digest: again.digest,
        separate: again.separate,
        weights: { [b]: 2.5 },
      }),
    ).toMatchObject({ boughtCount: 2, done: true });
    expect(provider.charges).toHaveLength(2);
    // Another account cannot name it, and a review the wallet covered was never kept.
    expect(await postage.resume({ ...actor, accountId: "acc_other" as never }, context, short.attempt)).toBeNull();
    const covered = (await postage.preview(actor, context, [await accept()])) as PostagePreview;
    expect(await postage.resume(actor, context, covered.attempt)).toBeNull();
  });

  it("keeps the services chosen in a review the wallet cannot cover, each for its own order", async () => {
    const money = wallet(73);
    const { accept, postage, provider } = setup({ funding: money.funding, combine: true });
    const [a, b] = [await accept(), await accept("letter", { shipTo: { ...fixture.shipTo, line1: "9 Main St" } })];
    const services = { [b]: "Priority" as const };
    const short = (await postage.preview(actor, context, [a, b], [], {}, undefined, services)) as PostagePreview;
    expect(short.funding).toHaveProperty("shortfallCents");
    money.add(5000);
    const again = (await postage.resume(actor, context, short.attempt)) as PostagePreview;
    expect(again.packages).toMatchObject([
      { recordId: a, service: "First" },
      { recordId: b, service: "Priority", chosen: true },
    ]);
    expect(again.packages[0]).not.toHaveProperty("chosen");
    const input = { recordIds: again.recordIds, attempt: again.attempt, digest: again.digest };
    expect(await postage.buy(actor, context, { ...input, services })).toMatchObject({ boughtCount: 2, done: true });
    expect([...provider.shipments.values()].map(({ serviceLevel }) => serviceLevel).sort()).toEqual([
      "First",
      "Priority",
    ]);
  });

  it("keeps the most orders a review takes in one event", () => {
    const recordIds = Array.from({ length: 500 }, (_, index) => `cfr_${index.toString(16).padStart(64, "0")}`);
    const largest = {
      recordIds,
      separate: recordIds.map((_, index) => index),
      weights: recordIds.map((_, index) => [index, 1119.9]),
      services: recordIds.map((_, index) => [index, "GroundAdvantage"]),
    };
    expect(Buffer.byteLength(JSON.stringify(largest))).toBeLessThan(60 * 1024);
  });

  it("refuses an order cancelled before confirmation and skips one cancelled after it", async () => {
    const { accept, postage, provider, unavailable, confirm } = setup({ concurrency: 1 });
    const ids = [await accept(), await accept()];
    const { input } = await confirm(ids);
    unavailable.add(ids[1]!);
    expect(await postage.buy(actor, context, input)).toEqual({ error: "selection_unavailable" });

    unavailable.clear();
    const second = await confirm(ids);
    provider.setBehavior((subjectId) => {
      if (subjectId === ids[0]) unavailable.add(ids[1]!);
      return "buy";
    });
    const batch = (await postage.buy(actor, context, second.input)) as PostageBatch;
    expect(batch.packages.map((pkg) => pkg.state)).toEqual(["bought", "not-bought"]);
    expect(batch.packages[1]).toMatchObject({ reason: "unavailable" });
    expect(provider.charges).toEqual([ids[0]]);
  });

  it("keeps a lost answer checking, never rebuys it, and records the label the provider bought", async () => {
    const money = wallet(10_000);
    const { accept, postage, provider, buyAll, check } = setup({ funding: money.funding });
    const ids = [await accept(), await accept()];
    provider.setBehavior((subjectId) => (subjectId === ids[0] ? "lost" : "buy"));
    const { batch, input, preview } = await buyAll(ids);
    expect(batch.packages[0]).toMatchObject({ state: "checking", nextAction: "Check the label." });
    expect(batch.notices).toEqual([
      expect.objectContaining({
        code: "checking",
        message: "1 label purchase could not be confirmed. You have not been charged twice.",
        nextAction: "Check each one below. Checking never buys a second label.",
      }),
    ]);
    expect(batch.done).toBe(true);

    const resumed = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(resumed.packages[0]!.state).toBe("checking");
    expect(provider.shipmentsFor(ids[0]!)).toBe(1);
    expect(money.released.size).toBe(0);

    // The provider is unreachable: nothing changes.
    provider.setRetrieveDown(true);
    expect((await check(preview.attempt, ids[0]!)).packages[0]!.state).toBe("checking");
    // The provider did buy it: record and charge it once, without buying again.
    provider.setRetrieveDown(false);
    const checked = await check(preview.attempt, ids[0]!);
    expect(checked.packages[0]).toMatchObject({ state: "bought" });
    expect(checked).toMatchObject({ boughtCount: 2, checkingCount: 0, notices: [] });
    await check(preview.attempt, ids[0]!);
    expect(money.settled.size).toBe(2);
    expect(provider.chargesFor(ids[0]!)).toBe(1);
    expect(provider.buys.filter((id) => id === "shp_1")).toHaveLength(1);
  });

  it("waits out a slow purchase on its one shipment, however long it takes, and charges it once", async () => {
    const money = wallet(10_000);
    const { accept, postage, provider, buyAll, check, advance } = setup({ funding: money.funding });
    const id = await accept("parcel");
    provider.setBehavior(() => "slow");
    const { batch, preview } = await buyAll([id]);
    expect(batch.packages[0]!.state).toBe("checking");
    // Still being bought: buying that shipment again is refused, so it keeps checking.
    expect((await check(preview.attempt, id)).packages[0]!.state).toBe("checking");
    advance(6 * 60 * 60_000);
    expect((await check(preview.attempt, id)).packages[0]!.state).toBe("checking");
    // A fresh review cannot buy it again while it is checking.
    expect(((await postage.preview(actor, context, [id])) as PostagePreview).excluded).toEqual([
      expect.objectContaining({ code: "busy" }),
    ]);
    provider.finishSlow();
    const done = await check(preview.attempt, id);
    expect(done.packages[0]).toMatchObject({ state: "bought", trackingIdentifier: expect.stringMatching(/^9400/) });
    expect(provider.charges).toEqual([id]);
    expect(provider.shipments.size).toBe(1);
    expect(money.released.size).toBe(0);
    expect(money.settled.size).toBe(1);
  });

  it("buys the same shipment again when the first request never reached the provider", async () => {
    const { accept, provider, buyAll, check } = setup();
    const id = await accept();
    provider.setBehavior(() => "dropped");
    const { batch, preview } = await buyAll([id]);
    expect(batch.packages[0]!.state).toBe("checking");
    provider.setBehavior(() => "buy");
    expect((await check(preview.attempt, id)).packages[0]!.state).toBe("bought");
    expect(provider.buys).toEqual(["shp_1", "shp_1"]);
    expect(provider.charges).toEqual([id]);
  });

  it("buys an unconfirmed label later only on money held for it", async () => {
    const money = wallet(100);
    // The wallet shows enough money throughout; only an answer that it is held allows the purchase.
    let answer: "held" | "insufficient" | "unavailable" | "down" = "held";
    const funding: ChannelLabelFunding = {
      ...money.funding,
      source: async () => ({ kind: "wallet", availableCents: 100, currency: "USD" }),
      reserve: async (hold) => {
        if (answer === "down") throw new Error("wallet unavailable");
        return answer === "held" ? money.funding.reserve(hold) : answer;
      },
    };
    const { accept, provider, buyAll, check } = setup({ funding });
    const id = await accept();
    provider.setBehavior(() => "dropped");
    const { preview } = await buyAll([id]);
    provider.setBehavior(() => "buy");
    for (answer of ["insufficient", "unavailable", "down"] as const) {
      expect((await check(preview.attempt, id)).packages[0]!.state).toBe("checking");
      expect(provider.buys).toHaveLength(1);
    }

    answer = "held";
    expect((await check(preview.attempt, id)).packages[0]!.state).toBe("bought");
    expect(provider.charges).toEqual([id]);
    expect(money.settled.size).toBe(1);
  });

  it("never records or charges a label the provider answers with for another shipment", async () => {
    const money = wallet(10_000);
    const { accept, provider, buyAll, check } = setup({ funding: money.funding });
    const id = await accept();
    const buy = vi.mocked(provider.provider.buyUspsShipment!);
    const real = buy.getMockImplementation()!;
    buy.mockImplementationOnce(async (request) => ({ ...(await real(request)), providerShipmentId: "shp_other" }));
    const { batch, preview } = await buyAll([id]);
    expect(batch.packages[0]!.state).toBe("checking");
    expect(money.settled.size).toBe(0);
    // Checking finds the label on the shipment that was asked for.
    expect((await check(preview.attempt, id)).packages[0]!.state).toBe("bought");
    expect(money.settled.size).toBe(1);
    expect(provider.charges).toEqual([id]);
  });

  it("counts a label whose tracking has not come back as bought", async () => {
    const { accept, provider, buyAll, check } = setup();
    const id = await accept("parcel");
    provider.setBehavior(() => "lost-tracking");
    const { preview } = await buyAll([id]);
    const checked = await check(preview.attempt, id);
    expect(checked.packages[0]).toMatchObject({ state: "bought", labelUrl: expect.stringContaining("shp_1") });
    expect(checked.packages[0]).not.toHaveProperty("trackingIdentifier");
    expect(provider.buys).toEqual(["shp_1"]);
    expect(provider.charges).toEqual([id]);
  });

  it("resumes after a crash mid-purchase without a second shipment or a second charge", async () => {
    const { accept, postage, provider, ledger, advance, confirm, check } = setup();
    const ids = [await accept(), await accept()];
    const { input, preview } = await confirm(ids);
    // The process stops while the provider call for the first package is in flight.
    let stop: () => void = () => {};
    provider.setBehavior((subjectId) =>
      subjectId === ids[0] ? new Promise<"buy">((resolve) => (stop = () => resolve("buy"))) : "buy",
    );
    const pending = postage.buy(actor, context, input);
    await vi.waitFor(() => expect(provider.charges).toHaveLength(1));
    const during = (await postage.batch(actor, context, preview.attempt)) as PostageBatch;
    expect(during.packages[0]!.state).toBe("buying");
    // After the purchase claim lapses, the package is checked rather than bought again.
    advance(61_000);
    const resumed = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(resumed.packages[0]!.state).toBe("checking");
    expect((await check(preview.attempt, ids[0]!)).packages[0]!.state).toBe("checking");
    stop();
    await pending;
    expect((await check(preview.attempt, ids[0]!)).packages[0]!.state).toBe("bought");
    expect(provider.chargesFor(ids[0]!)).toBe(1);
    expect(provider.shipmentsFor(ids[0]!)).toBe(1);
    expect([...ledger.rows.values()].every((row) => row.status === "effect-applied")).toBe(true);
  });

  it("resumes three hundred packages after lost answers and a failed request, charging each once", async () => {
    const { accept, postage, provider, ledger, advance, confirm, check } = setup({ budgetMs: 1_000 });
    const ids: string[] = [];
    for (let index = 0; index < 300; index++) ids.push(await accept());
    const { input, preview } = await confirm(ids);
    // Every twentieth package is bought but its answer is lost on the way back.
    const lost = new Set(ids.filter((_, index) => index % 20 === 0));
    provider.setBehavior((subjectId) => (lost.has(subjectId) ? "lost" : "buy"));
    const buy = vi.mocked(provider.provider.buyUspsShipment!);
    const original = buy.getMockImplementation()!;
    buy.mockImplementation(async (request) => {
      advance(100);
      return original(request);
    });
    const first = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(first.done).toBe(false);
    // The batch can be found again from the Choose screen while it is unfinished.
    const ready = (await postage.ready(actor, context)) as { unfinished: { attempt: string; packageCount: number }[] };
    expect(ready.unfinished).toEqual([expect.objectContaining({ attempt: preview.attempt, packageCount: 300 })]);
    // The next request fails partway: the ledger cannot record one purchase as started.
    const transition = ledger.operations.transition;
    let failed = false;
    (ledger.operations as { transition: typeof transition }).transition = async (request) => {
      if (!failed && request.to === "invoking") {
        failed = true;
        throw new Error("connection terminated");
      }
      return transition(request);
    };
    await expect(postage.buy(actor, context, input)).rejects.toThrow("connection terminated");
    // Sending the confirmation again continues. A purchase whose request died is picked up once its
    // claim lapses, on the shipment it already has.
    let batch = first;
    for (let turn = 0; turn < 200 && !batch.done; turn++) {
      const before = batch.boughtCount + batch.checkingCount;
      batch = (await postage.buy(actor, context, input)) as PostageBatch;
      if (batch.boughtCount + batch.checkingCount === before) advance(61_000);
    }
    expect(batch).toMatchObject({ done: true, boughtCount: 300 - lost.size, checkingCount: lost.size });
    for (const id of lost) await check(preview.attempt, id);
    const settled = (await postage.batch(actor, context, preview.attempt)) as PostageBatch;
    expect(settled).toMatchObject({ boughtCount: 300, checkingCount: 0, done: true });
    expect(provider.charges).toHaveLength(300);
    expect(ids.every((id) => provider.chargesFor(id) === 1 && provider.shipmentsFor(id) === 1)).toBe(true);
    expect([...ledger.rows.values()].every((row) => row.status === "effect-applied")).toBe(true);
    expect(((await postage.ready(actor, context)) as { unfinished: unknown[] }).unfinished).toEqual([]);

    // The labels print in sheets of a hundred packages, each the same packages every time.
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(documents.sheets).toEqual(
      [1, 2, 3].map((part) => ({
        size: "7x3",
        mode: "test",
        count: 100,
        testCount: 100,
        part,
        firstPackage: part * 100 - 99,
        lastPackage: part * 100,
      })),
    );
    const shipment = (id: string) => [...provider.shipments.values()].find((s) => s.subjectId === id)!.id;
    provider.documentReads.splice(0);
    const second = await postage.labels(actor, context, preview.attempt, "7x3", "test", 2);
    expect(second).toMatchObject({ count: 100 });
    expect((await PDFDocument.load((second as { pdf: Uint8Array }).pdf)).getPageCount()).toBe(100);
    expect(provider.documentReads).toEqual(ids.slice(100, 200).map(shipment));
    expect(await postage.labels(actor, context, preview.attempt, "7x3", "test", 4)).toEqual({ error: "no_labels" });
    expect(provider.charges).toHaveLength(300);
  }, 30_000);

  it("stops starting purchases for the whole batch when the ledger cannot confirm a write", async () => {
    const { accept, postage, provider, ledger, confirm } = setup({ concurrency: 2 });
    const ids = [await accept(), await accept(), await accept(), await accept()];
    const { input } = await confirm(ids);
    const reserve = ledger.operations.reserve;
    let failed = false;
    (ledger.operations as { reserve: typeof reserve }).reserve = async (request) => {
      if (request.subjectId === ids[1] && !failed) {
        failed = true;
        throw new Error("connection terminated");
      }
      return reserve(request);
    };
    await expect(postage.buy(actor, context, input)).rejects.toThrow("connection terminated");
    // The failure came before any buy began, so nothing was bought and no other purchase started.
    expect(provider.charges).toEqual([]);
    expect(ledger.at(ids[2]!)).toEqual([]);
    expect(ledger.at(ids[3]!)).toEqual([]);
    const finished = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(finished).toMatchObject({ boughtCount: 4, done: true });
    expect([...provider.charges].sort()).toEqual([...ids].sort());
  });

  it.each(["readiness read", "reservation", "shipment", "purchase start"] as const)(
    "starts nothing new after another worker halts the batch during the %s",
    async (point) => {
      const { accept, postage, provider, ledger, records, confirm } = setup({ concurrency: 2 });
      const [a, b] = [await accept(), await accept()];
      const { input } = await confirm([a, b]);
      let failed: () => void = () => {};
      let parked: () => void = () => {};
      let halted = false;
      const aFailed = new Promise<void>((resolve) => (failed = resolve));
      const bParked = new Promise<void>((resolve) => (parked = resolve));
      // Worker B waits at the chosen point; worker A's ledger write fails meanwhile and halts the
      // batch; only then does B resume.
      const afterHalt = async () => {
        parked();
        await aFailed;
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      const reserve = ledger.operations.reserve;
      (ledger.operations as { reserve: typeof reserve }).reserve = async (request) => {
        if (request.subjectId === a && !halted) {
          halted = true;
          await bParked;
          failed();
          throw new Error("connection terminated");
        }
        const reserved = await reserve(request);
        if (point === "reservation") await afterHalt();
        return reserved;
      };
      const read = records.getMockImplementation()!;
      records.mockImplementation(async (access, ids) => {
        const found = await read(access, ids);
        if (point === "readiness read" && ids.length === 1 && ids[0] === b) await afterHalt();
        return found;
      });
      const create = provider.provider.createUspsShipment!;
      provider.provider.createUspsShipment = async (request) => {
        const created = await create(request);
        if (point === "shipment") await afterHalt();
        return created;
      };
      const transition = ledger.operations.transition;
      (ledger.operations as { transition: typeof transition }).transition = async (request) => {
        const saved = await transition(request);
        if (point === "purchase start" && request.to === "invoking" && request.claim.subject_id === b)
          await afterHalt();
        return saved;
      };
      await expect(postage.buy(actor, context, input)).rejects.toThrow("connection terminated");
      // A call already made may finish; nothing after it starts.
      expect(provider.buys).toEqual([]);
      expect(ledger.at(b).map((row) => row.status)).toEqual(point === "readiness read" ? [] : ["reserved"]);
      expect(provider.shipmentsFor(b)).toBe(point === "shipment" || point === "purchase start" ? 1 : 0);
      const finished = (await postage.buy(actor, context, input)) as PostageBatch;
      expect(finished).toMatchObject({ boughtCount: 2, done: true });
      expect([provider.chargesFor(a), provider.chargesFor(b)]).toEqual([1, 1]);
      expect(provider.shipmentsFor(b)).toBe(1);
    },
  );

  it.each([
    ["the shipment it recorded", { from: "reserved", to: "reserved" }],
    ["the purchase it started", { from: "reserved", to: "invoking" }],
  ] as const)("never buys again after a lost acknowledgement of %s", async (_name, lost) => {
    const { accept, postage, provider, ledger, advance, confirm, check } = setup();
    const id = await accept();
    const { input, preview } = await confirm([id]);
    const transition = ledger.operations.transition;
    let dropped = false;
    (ledger.operations as { transition: typeof transition }).transition = async (request) => {
      const saved = await transition(request);
      if (!dropped && request.from === lost.from && request.to === lost.to) {
        dropped = true;
        throw new Error("connection reset after commit");
      }
      return saved;
    };
    await expect(postage.buy(actor, context, input)).rejects.toThrow("connection reset after commit");
    expect(provider.buys).toEqual([]);
    advance(61_000);
    const resumed = (await postage.buy(actor, context, input)) as PostageBatch;
    const settled = resumed.packages[0]!.state === "checking" ? await check(preview.attempt, id) : resumed;
    expect(settled.packages[0]!.state).toBe("bought");
    expect(provider.shipments.size).toBe(1);
    expect(provider.charges).toEqual([id]);
  });

  it("refuses live postage: a live provider before any quote, and a live shipment before buying", async () => {
    const live = setup({ mode: "production" });
    const id = await live.accept();
    const preview = (await live.postage.preview(actor, context, [id])) as PostagePreview;
    expect(preview).toMatchObject({ canBuy: false, blocker: { code: "test-only" }, packageCount: 0 });
    // A quote creates a provider shipment, so a live provider is never asked for one.
    expect(live.provider.provider.quoteUspsLabel).not.toHaveBeenCalled();
    const result = await live.postage.buy(actor, context, {
      recordIds: [id],
      attempt: preview.attempt,
      digest: preview.digest,
    });
    expect(result).toMatchObject({ error: "cannot_buy" });
    expect(live.provider.shipments.size).toBe(0);
    expect(live.provider.provider.quoteUspsLabel).not.toHaveBeenCalled();

    const money = wallet(10_000);
    const test = setup({ funding: money.funding });
    const order = await test.accept();
    test.provider.setShipmentMode("production");
    const { batch } = await test.buyAll([order]);
    expect(batch.packages[0]).toMatchObject({ state: "not-bought", reason: "test-only" });
    expect(test.provider.charges).toEqual([]);
    expect(money.released.size).toBe(1);
  });

  it("buys real labels from the seller's wallet where they are turned on, each once at its reviewed price", async () => {
    const money = wallet(2_000);
    const { accept, postage, packages, provider, confirm } = setup({
      mode: "production",
      liveShipments: true,
      funding: money.funding,
    });
    const ids = [await accept("letter"), await accept("parcel")];
    const { preview, input } = await confirm(ids);
    expect(preview).toMatchObject({
      canBuy: true,
      totalCents: 1_072,
      funding: { kind: "wallet", availableCents: 2_000, balanceAfterCents: 2_000 - 1_072 },
    });
    // A review spends and holds nothing.
    expect(money.available()).toBe(2_000);
    expect(provider.charges).toEqual([]);

    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch).toMatchObject({ boughtCount: 2, paidCents: 1_072, done: true, notices: [] });
    await postage.buy(actor, context, input);
    expect(provider.charges).toHaveLength(2);
    expect([...money.settled.values()].sort((a, b) => a - b)).toEqual([73, 999]);
    expect(money.available()).toBe(2_000 - 1_072);
    // Unlike a test label, each one ships its package.
    expect(await packages.ship(actor, context, { attempt: preview.attempt, packageIds: ids })).toMatchObject({
      shipped: 2,
    });
  });

  it("charges an insured real label its insurance too, once, also when the answer was lost", async () => {
    const money = wallet(5_000);
    const { accept, provider, buyAll, check } = setup({
      mode: "production",
      liveShipments: true,
      funding: money.funding,
    });
    const id = await accept("parcel", { productAmount: "600.00" });
    provider.setBehavior(() => "lost");
    const { preview, batch } = await buyAll([id]);
    const insured = 499 + 600;
    expect(preview).toMatchObject({ canBuy: true, totalCents: insured });
    expect(batch.packages[0]).toMatchObject({ state: "checking" });
    expect([...money.holds.values()]).toMatchObject([{ amountCents: insured }]);
    expect(money.settled.size).toBe(0);

    expect((await check(preview.attempt, id)).packages[0]).toMatchObject({ state: "bought" });
    await check(preview.attempt, id);
    expect(provider.charges).toEqual([id]);
    expect([...money.settled.values()]).toEqual([insured]);
    expect(money.available()).toBe(5_000 - insured);
  });

  it("buys nothing for a review made before real labels were turned off, and gives the money back", async () => {
    const money = wallet(1_000);
    const { accept, postage, provider, confirm } = setup({
      mode: "production",
      liveShipments: true,
      funding: money.funding,
    });
    const { preview, input } = await confirm([await accept()]);
    expect(preview.canBuy).toBe(true);
    provider.setSellsLive(false);
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages[0]).toMatchObject({ state: "not-bought", reason: "test-only" });
    expect(provider.charges).toEqual([]);
    expect(money.settled.size).toBe(0);
    expect(money.available()).toBe(1_000);
  });

  it("neither quotes nor buys a real label without a wallet to pay from", async () => {
    const { accept, postage, provider, confirm } = setup({ mode: "production", liveShipments: true });
    const { preview, input } = await confirm([await accept()]);
    expect(preview).toMatchObject({ canBuy: false, blocker: { code: "funding-unavailable" }, packageCount: 0 });
    expect(await postage.buy(actor, context, input)).toMatchObject({ error: "cannot_buy" });
    expect(provider.provider.quoteUspsLabel).not.toHaveBeenCalled();
    expect(provider.shipments.size).toBe(0);
  });

  it("buys no real label the wallet cannot pay for, and gives back the money of one that is refused", async () => {
    const money = wallet(50);
    const { accept, postage, provider, confirm, buyAll } = setup({
      mode: "production",
      liveShipments: true,
      funding: money.funding,
    });
    const id = await accept();
    const short = await confirm([id]);
    expect(short.preview).toMatchObject({ canBuy: false, funding: { shortfallCents: 23, coversCount: 0 } });
    expect(await postage.buy(actor, context, short.input)).toMatchObject({ error: "cannot_buy" });

    money.add(50);
    provider.setBehavior(() => "refuse-rate");
    const { batch } = await buyAll([id]);
    expect(batch.packages[0]).toMatchObject({ state: "not-bought" });
    expect(provider.charges).toEqual([]);
    expect(money.settled.size).toBe(0);
    expect(money.available()).toBe(100);
  });

  it("shows a batch, its labels and its checks only to a caller who may still see every order", async () => {
    const { accept, postage, buyAll, provider } = setup();
    const id = await accept();
    provider.setBehavior(() => "lost");
    const { input, preview } = await buyAll([id]);
    const scoped = { ...actor, locationScope: ["loc_other"] };
    expect(await postage.batch(scoped, context, preview.attempt)).toBeNull();
    expect(await postage.check(scoped, context, preview.attempt, id)).toBeNull();
    expect(await postage.buy(scoped, context, input)).toEqual({ error: "selection_unavailable" });
    expect(provider.provider.retrieveUspsShipment).not.toHaveBeenCalled();
    const inScope = { ...actor, locationScope: ["loc_1"] };
    expect(await postage.batch(inScope, context, preview.attempt)).toMatchObject({ checkingCount: 1 });
  });

  it("chooses from ready orders without a label and finds an unfinished batch again", async () => {
    const { accept, postage, provider, buyAll } = setup();
    const ids: string[] = [];
    for (let index = 0; index < 53; index++) ids.push(await accept());
    provider.setBehavior((subjectId) => (subjectId === ids[1] ? "lost" : "buy"));
    const { preview } = await buyAll([ids[0]!, ids[1]!]);
    const first = (await postage.ready(actor, context)) as {
      orderCount: number;
      items: { recordId: string }[];
      nextCursor: string | null;
      unfinished: unknown[];
    };
    expect(first.orderCount).toBe(51);
    expect(first.items).toHaveLength(50);
    expect(first.items.map((item) => item.recordId)).not.toContain(ids[0]);
    expect(first.items.map((item) => item.recordId)).not.toContain(ids[1]);
    expect(first.unfinished).toEqual([
      {
        attempt: preview.attempt,
        packageCount: 2,
        boughtCount: 1,
        checkingCount: 1,
        toShipCount: 0,
        orders: ["order-1", "order-2"],
      },
    ]);
    const next = (await postage.ready(actor, context, first.nextCursor!)) as typeof first;
    expect(next.items.map((item) => item.recordId)).toEqual([ids[52]]);
  });

  it("still finds a batch being checked after many later batches finished", async () => {
    const { accept, postage, provider, buyAll } = setup();
    const lost = await accept();
    provider.setBehavior((subjectId) => (subjectId === lost ? "lost" : "buy"));
    const { preview } = await buyAll([lost]);
    for (let index = 0; index < 6; index++) await buyAll([await accept()]);
    const ready = (await postage.ready(actor, context)) as { unfinished: { attempt: string; checkingCount: number }[] };
    expect(ready.unfinished).toEqual([expect.objectContaining({ attempt: preview.attempt, checkingCount: 1 })]);
  });

  it("lets only managers buy and only the confirming seller read a batch", async () => {
    const { accept, postage } = setup();
    const id = await accept();
    const app = (current: typeof actor) =>
      new Hono<FulfillmentApiEnv>()
        .use("*", async (c, next) => {
          c.set("actor", current);
          c.set("context", {
            tenantId: current.tenantId,
            audit: { performedByUserId: current.userId, forAccountId: current.accountId },
          } as never);
          await next();
        })
        .route("/p", createChannelPostageRoutes(postage));
    const post = (current: typeof actor, path: string, body: unknown) =>
      app(current).request("/p" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const viewer = { ...actor, permissions: ["fulfillment.view"] };
    const ready = await post(viewer, "/ready", {});
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ orderCount: 1, unfinished: [] });
    expect((await post(viewer, "/ready", { cursor: "nope" })).status).toBe(400);
    const reviewed = await post(viewer, "/preview", { recordIds: [id] });
    expect(reviewed.status).toBe(200);
    expect(reviewed.headers.get("Cache-Control")).toContain("no-store");
    const preview = (await reviewed.json()) as PostagePreview;
    const confirmation = { recordIds: [id], attempt: preview.attempt, digest: preview.digest };
    expect((await post(viewer, "/buy", confirmation)).status).toBe(403);
    expect((await post(actor, "/buy", { ...confirmation, extra: 1 })).status).toBe(400);
    const bought = await post(actor, "/buy", confirmation);
    expect(bought.status).toBe(200);
    expect(((await bought.json()) as PostageBatch).boughtCount).toBe(1);
    expect((await post(actor, "/batch", { attempt: preview.attempt })).status).toBe(200);
    expect((await post({ ...actor, accountId: "acc_other" }, "/batch", { attempt: preview.attempt })).status).toBe(404);
    // A new attempt with the old review is refused: the order now has its label.
    const stale = await post(actor, "/buy", { ...confirmation, attempt: randomUUID() });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: { code: "rates_changed" },
      preview: { canBuy: false, excluded: [{ code: "labeled" }] },
    });
  });
});

describe("combined packages and batch documents", () => {
  it("combines orders to one address on one connection into one package and buys one label", async () => {
    const { accept, postage, provider, ledger, store, buyAll } = setup({ combine: true });
    const a = await accept();
    const b = await accept();
    const preview = (await postage.preview(actor, context, [a, b])) as PostagePreview;
    expect(preview).toMatchObject({
      packageCount: 1,
      combinedPackageCount: 1,
      combinedOrderCount: 2,
      totalCents: 73,
      separate: [],
    });
    expect(preview.packages[0]).toMatchObject({
      recordId: a,
      combined: true,
      mailpiece: "letter",
      orders: [
        { recordId: a, externalOrderReference: "order-1" },
        { recordId: b, externalOrderReference: "order-2" },
      ],
    });

    const { batch } = await buyAll([a, b]);
    expect(batch).toMatchObject({ packageCount: 1, boughtCount: 1, done: true });
    expect(provider.shipments.size).toBe(1);
    expect(provider.charges).toEqual([a]);
    // The package's one shipment carries both orders' lines: four cards and an envelope, not two.
    expect(provider.provider.createUspsShipment).toHaveBeenCalledTimes(1);
    expect(provider.provider.createUspsShipment).toHaveBeenCalledWith(
      expect.objectContaining({ subjectId: a, package: expect.objectContaining({ weightOunces: 0.8 }) }),
    );
    expect(ledger.at(b)).toMatchObject([{ status: "effect-applied", request_json: { combinedInto: a } }]);
    // The confirmation names the package's first order once; reading it back restores every order.
    const [confirmed] = (await store.readAll()).filter((event) => event.eventType === confirmedType);
    const stored = (confirmed!.payload as { packages: Record<string, unknown>[] }).packages[0]!;
    expect(stored).not.toHaveProperty("orders");
    expect(stored.others).toEqual([{ recordId: b, externalOrderReference: "order-2", version: 1 }]);
    expect(batch.packages[0]!.orders).toEqual([
      { recordId: a, externalOrderReference: "order-1" },
      { recordId: b, externalOrderReference: "order-2" },
    ]);
    // Neither order can get another label.
    const again = (await postage.preview(actor, context, [a, b])) as PostagePreview;
    expect(again.excluded.map((item) => item.code)).toEqual(["labeled", "labeled"]);
  });

  it("never combines another suite, connection, recipient or an unverified value, and ships apart on request", async () => {
    const { accept, postage } = setup({ combine: true });
    const a = await accept();
    const suite = await accept("letter", { shipTo: { ...fixture.shipTo, line2: "Apt 2" } });
    const connection = await accept("letter", { connectionId: "con_2" });
    const recipient = await accept("letter", { shipTo: { ...fixture.shipTo, name: "Another Recipient" } });
    const unverified = await accept("letter", { currencyCode: "CAD" });
    // Spacing and case are not differences.
    const same = await accept("letter", { shipTo: { ...fixture.shipTo, line1: "  1 test  st ", city: "chicago" } });
    const ids = [a, suite, connection, recipient, unverified, same];
    const preview = (await postage.preview(actor, context, ids)) as PostagePreview;
    expect(preview.packages.map((pkg) => pkg.orders.map((order) => order.recordId))).toEqual([
      [a, same],
      [suite],
      [connection],
      [recipient],
      [unverified],
    ]);
    expect(preview).toMatchObject({ packageCount: 5, combinedPackageCount: 1, combinedOrderCount: 2 });

    // Shipping one order of a package on its own ships every order of that package on its own.
    const apart = (await postage.preview(actor, context, ids, [a])) as PostagePreview;
    expect(apart).toMatchObject({ packageCount: 6, combinedPackageCount: 0, separate: [a, same] });
    expect(apart.digest).not.toBe(preview.digest);
    const both = (await postage.preview(actor, context, ids, [same, a])) as PostagePreview;
    expect(both).toMatchObject({ packageCount: 6, separate: [a, same] });
  });

  it("names every order of a combined package when it ships as a parcel", async () => {
    const { accept, postage } = setup({ combine: true });
    const a = await accept("letter", { productAmount: "30.00" });
    const b = await accept("letter", { productAmount: "25.00" });
    const preview = (await postage.preview(actor, context, [a, b])) as PostagePreview;
    // Each order is under $50.00, but together they are not, so the package ships tracked.
    expect(preview.packages[0]).toMatchObject({
      combined: true,
      mailpiece: "parcel",
      notes: ["Order order-1 (with order-2) is worth too much for a letter, so it ships tracked."],
    });
  });

  it("fences every order of a combined package, so another batch never buys a second label for one", async () => {
    const test = setup({ combine: true });
    const a = await test.accept();
    const b = await test.accept();
    const together = await test.confirm([a, b]);
    const alone = await test.confirm([b]);
    const real = test.records.getMockImplementation()!;
    // Both batches are confirmed while nothing holds either order, then neither starts buying.
    for (const input of [together.input, alone.input]) {
      test.records.mockImplementationOnce(real).mockImplementationOnce(async () => null);
      expect(await test.postage.buy(actor, context, input)).toMatchObject({ boughtCount: 0, waitingCount: 1 });
    }
    // The single order is bought first; the package that also holds it is then refused.
    expect(await test.postage.buy(actor, context, alone.input)).toMatchObject({ boughtCount: 1 });
    const refused = (await test.postage.buy(actor, context, together.input)) as PostageBatch;
    expect(refused.packages[0]).toMatchObject({ state: "not-bought", reason: "elsewhere" });
    expect(test.provider.charges).toEqual([b]);
    expect(test.provider.shipmentsFor(a)).toBe(0);

    // The other way round: the package is bought first and the single order is refused.
    const second = setup({ combine: true });
    const c = await second.accept();
    const d = await second.accept();
    const both = await second.confirm([c, d]);
    const one = await second.confirm([d]);
    const original = second.records.getMockImplementation()!;
    for (const input of [both.input, one.input]) {
      second.records.mockImplementationOnce(original).mockImplementationOnce(async () => null);
      await second.postage.buy(actor, context, input);
    }
    expect(await second.postage.buy(actor, context, both.input)).toMatchObject({ boughtCount: 1 });
    const late = (await second.postage.buy(actor, context, one.input)) as PostageBatch;
    expect(late.packages[0]).toMatchObject({ state: "not-bought", reason: "elsewhere" });
    expect(second.provider.charges).toEqual([c]);
  });

  it("frees every order of a combined package that was not bought", async () => {
    const { accept, postage, provider, ledger, buyAll } = setup({ combine: true });
    const a = await accept();
    const b = await accept();
    provider.setBehavior(() => "refuse-rate");
    const { batch } = await buyAll([a, b]);
    expect(batch.packages[0]).toMatchObject({ state: "not-bought", reason: "rate-changed" });
    expect(ledger.at(b)).toMatchObject([{ status: "failed-safe", closed_reason: "combined-package-not-bought" }]);
    provider.setBehavior(() => "buy");
    const retry = (await postage.preview(actor, context, [b])) as PostagePreview;
    expect(retry).toMatchObject({ packageCount: 1, excluded: [] });
    expect((await buyAll([b])).batch).toMatchObject({ boughtCount: 1 });
    expect(provider.charges).toEqual([b]);
  });

  it("voids a confirmation for a package whose order changed after review", async () => {
    const test = setup({ combine: true });
    const a = await test.accept();
    const b = await test.accept();
    const c = await test.accept("parcel", { shipTo: { ...fixture.shipTo, line1: "9 Other St" } });
    const { input } = await test.confirm([a, b, c]);
    const real = test.records.getMockImplementation()!;
    // The review is frozen with the versions reviewed; then two orders change before any purchase.
    test.records
      .mockImplementationOnce(real)
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => null);
    await test.postage.buy(actor, context, input);
    test.changed.set(b, 1);
    test.changed.set(c, 1);
    const batch = (await test.postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages.map((pkg) => [pkg.state, pkg.reason])).toEqual([
      ["not-bought", "changed"],
      ["not-bought", "changed"],
    ]);
    expect(batch.packages[0]!.message).toBe(
      "Order order-1 (with order-2) changed after you reviewed it, so its label was not bought.",
    );
    expect(test.provider.shipments.size).toBe(0);
    expect(test.provider.charges).toEqual([]);
  });

  it("prints a batch's slips and labels in package order, one slip listing each combined order, without buying", async () => {
    const { accept, postage, provider, buyAll } = setup({ combine: true });
    const a = await accept();
    const b = await accept();
    const c = await accept("parcel", { shipTo: { ...fixture.shipTo, line1: "9 Other St" } });
    const { preview } = await buyAll([a, b, c]);
    const buys = provider.buys.length;
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    // Every label here is a test label: each is there to print, none counts as ready to ship.
    expect(documents).toMatchObject({
      packageCount: 2,
      labelCount: 0,
      testLabelCount: 2,
      labelsReady: false,
      omittedCount: 0,
    });
    expect(documents.packages.map((pkg) => pkg.number)).toEqual([1, 2]);
    const shipment = (subjectId: string) => [...provider.shipments.values()].find((s) => s.subjectId === subjectId)!.id;
    expect(documents.packages[0]).toMatchObject({
      state: "bought",
      labelUrl: expect.stringContaining(shipment(a)),
      shipTo: { name: "Synthetic Recipient", line1: "1 Test St", city: "Chicago" },
      shipFrom: { line1: "2 Test St" },
      orders: [
        { externalOrderReference: "order-1", lines: [{ itemTitle: "Synthetic item", quantity: 2 }] },
        { externalOrderReference: "order-2", lines: [{ itemTitle: "Synthetic item", quantity: 2 }] },
      ],
    });
    expect(documents.packages[1]).toMatchObject({
      shipTo: { line1: "9 Other St" },
      labelUrl: expect.stringContaining(shipment(c)),
    });
    // Slips carry no prices, and printing never buys.
    expect(JSON.stringify(documents)).not.toMatch(/unitPriceAmount|productAmount|Amount|Cents/);
    expect(provider.buys).toHaveLength(buys);
    expect(await postage.documents({ ...actor, locationScope: ["loc_other"] }, context, preview.attempt)).toBeNull();
    expect(await postage.documents(actor, context, randomUUID())).toBeNull();
  });

  it("says on every slip which card each line is, before and after the package ships", async () => {
    const { accept, postage, packages, buyReal } = setup({
      cards: {
        channelSoldSkuResolver: (_, lines) => lines.map(() => "101"),
        channelPickProductResolver: async (_, products) =>
          products.map((product) => ({
            ...product,
            condition: "Near Mint",
            printing: "Holofoil",
            language: "English",
            setName: "Neo Discovery",
            number: "13/75",
          })),
      },
    });
    const id = await accept();
    const { preview } = await buyReal([id]);
    const lines = async () =>
      ((await postage.documents(actor, context, preview.attempt)) as PostageDocuments).packages[0]!.orders[0]!.lines;
    const card = {
      itemTitle: "Synthetic item",
      setName: "Neo Discovery",
      number: "13/75",
      condition: "Near Mint",
      printing: "Holofoil",
      language: "English",
      quantity: 2,
    };
    expect(await lines()).toEqual([card]);
    expect(await packages.ship(actor, context, { attempt: preview.attempt, packageIds: [id] })).toMatchObject({
      shipped: 1,
    });
    expect(await lines()).toEqual([card]);
  });

  it("still gives the labels and ships them when the card details cannot be read", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { accept, postage, packages, buyReal } = setup({
        cards: {
          channelSoldSkuResolver: (_, lines) => lines.map(() => "101"),
          channelPickProductResolver: () => Promise.reject(new Error("Catalog is unavailable.")),
        },
      });
      const id = await accept();
      const { preview } = await buyReal([id]);
      const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
      expect(documents).toMatchObject({ cardDetailsIncomplete: true, labelsReady: true, labelCount: 1 });
      expect(documents.packages[0]).toMatchObject({ canShip: true, labelUrl: expect.any(String) });
      expect(documents.packages[0]!.orders[0]!.lines).toMatchObject([
        { itemTitle: "Synthetic item", quantity: 2, setName: null, condition: null },
      ]);
      expect(await packages.ship(actor, context, { attempt: preview.attempt, packageIds: [id] })).toMatchObject({
        shipped: 1,
      });
      expect(warned).toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
  });

  it("ships a whole bought batch at once, packed and with every order's channel update, and only once", async () => {
    const { accept, postage, packages, buyReal, store } = setup({ combine: true });
    const letter = await accept();
    const joined = await accept();
    const parcel = await accept("parcel", { shipTo: { ...fixture.shipTo, line1: "9 Other St" } });
    const { preview } = await buyReal([letter, joined, parcel]);
    const read = async () => (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    const unfinished = async () =>
      ((await postage.ready(actor, context)) as { unfinished: { attempt: string; toShipCount: number }[] }).unfinished;
    expect((await read()).packages.map((pkg) => [pkg.packageId, pkg.canShip])).toEqual([
      [letter, true],
      [parcel, true],
    ]);
    // Every label is bought, so the batch stays findable only because it has not shipped.
    expect(await unfinished()).toEqual([expect.objectContaining({ attempt: preview.attempt, toShipCount: 2 })]);
    await accept();
    // An order with a label is a package to ship, not an order still to label.
    expect(await postage.work(actor.accountId)).toEqual({ readyCount: 1, blockedCount: 0, toShipCount: 2 });

    const input = { attempt: preview.attempt, packageIds: [letter, parcel] };
    // A double click ships it once and answers the same both times.
    const answers = await Promise.all([
      packages.ship(actor, context, input),
      packages.ship(actor, context, input),
      packages.ship(actor, context, input),
    ]);
    expect(answers).toEqual(answers.map(() => ({ shipped: 2, left: [] })));
    expect(await packages.ship(actor, context, input)).toEqual({ shipped: 2, left: [] });

    const events = (await store.readAll()).filter((event) =>
      /channel-package\.|record\.dispatched/.test(event.eventType),
    );
    expect(events.map((event) => event.eventType).sort()).toEqual([
      "fulfillment.channel-fulfillment-record.dispatched",
      "fulfillment.channel-fulfillment-record.dispatched",
      "fulfillment.channel-fulfillment-record.dispatched",
      "fulfillment.channel-package.dispatched",
      "fulfillment.channel-package.dispatched",
      "fulfillment.channel-package.packed",
      "fulfillment.channel-package.packed",
    ]);
    const shipped = await read();
    expect(shipped.packages.map((pkg) => [pkg.shipped, pkg.packingState, pkg.canShip])).toEqual([
      [true, "packed", undefined],
      [true, "packed", undefined],
    ]);
    expect(shipped.packages.flatMap((pkg) => pkg.orders.map((order) => order.channel?.state))).toEqual([
      "sending",
      "sending",
      "sending",
    ]);
    expect(await unfinished()).toEqual([]);
  });

  it("ships the rest of a batch and says why each package it left was left", async () => {
    const { accept, postage, packages, buyAll, ledger, store, gone } = setup();
    const ids = [await accept(), await accept(), await accept("parcel"), await accept(), await accept()];
    const [good, test, untracked, short, changed] = ids as [string, string, string, string, string];
    const { preview } = await buyAll(ids);
    for (const id of ids)
      for (const row of ledger.at(id))
        ledger.rows.set(row.operation_id, {
          ...row,
          ...(id === test ? {} : { provider_mode: "production" }),
          ...(id === untracked
            ? { provider_result_json: { ...(row.provider_result_json as object), trackingIdentifier: null } }
            : {}),
        });
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(documents.packages.map((pkg) => pkg.canShip)).toEqual([true, undefined, true, true, true]);
    const lineId = (
      readChannelRecordSnapshot(
        await readCompleteStream(store, { streamId: recordPrefix + short }),
      ) as ChannelFulfillmentRecordSnapshot
    ).lines[0]!.saleKey.orderLineIdentity;
    await packages.pack(actor, context, {
      packageId: short,
      attempt: preview.attempt,
      expectedVersion: 0,
      mode: "line",
      counts: { [lineId]: 1 },
    });
    gone.add(changed);
    const before = (await store.readAll()).length;
    const answer = await packages.ship(actor, context, {
      attempt: preview.attempt,
      packageIds: [...ids, "cfr_elsewhere", good],
    });
    expect(answer.shipped).toBe(1);
    expect(new Map(answer.left.map((left) => [left.packageId, left.reason]))).toEqual(
      new Map([
        [test, "test-label"],
        [untracked, "no-tracking"],
        [short, "short"],
        [changed, "changed"],
        ["cfr_elsewhere", "changed"],
      ]),
    );
    // Only the good package left anything behind: packed, dispatched and its order's dispatch.
    expect((await store.readAll()).length).toBe(before + 3);
  });

  it("ships nothing for another seller's batch or a caller whose location the orders are not in", async () => {
    const { accept, packages, buyReal, store } = setup();
    const id = await accept();
    const { preview } = await buyReal([id]);
    const before = (await store.readAll()).length;
    const left = { shipped: 0, left: [{ packageId: id, reason: "changed" }] };
    const input = { attempt: preview.attempt, packageIds: [id] };
    const elsewhere = { ...actor, locationScope: ["loc_other"] };
    expect(await packages.ship(elsewhere, context, input)).toEqual(left);
    expect(await packages.ship(actor, context, { ...input, attempt: randomUUID() })).toEqual(left);
    expect((await store.readAll()).length).toBe(before);
  });

  it("keeps dispatched orders out of postage selection while documents read them as shipped", async () => {
    const dispatched = new Set<string>();
    let id = "";
    let writeBacks: Pick<ChannelPackagePage["members"][number]["writeBacks"][number], "state" | "reason">[] = [];
    const test = setup({
      packageState: async (packageIds) =>
        new Map(
          packageIds.map((packageId) => [
            packageId,
            {
              batchId: "",
              version: dispatched.has(packageId) ? 2 : 0,
              packing: "packed" as const,
              dispatchedAt: dispatched.has(packageId) ? "2026-12-14T12:01:00.000Z" : null,
              trackingIdentifier: dispatched.has(packageId) ? "9400-dispatched" : null,
              members: [
                {
                  recordId: id,
                  externalOrderReference: "order-1",
                  packedQuantityByLine: {},
                  writeBacks: writeBacks.map((writeBack, index) => ({
                    kind: "tracking" as const,
                    labelReference: "label-dispatched",
                    attemptKey: `try-${index}`,
                    at: "2026-12-14T12:01:00.000Z",
                    ...writeBack,
                  })),
                },
              ],
            },
          ]),
        ),
    });
    id = await test.accept("parcel");
    const { batch, preview } = await test.buyAll([id]);
    const streamId = recordPrefix + id;
    const history = await test.store.readStream({ streamId });
    await test.store.appendToStream({
      streamId,
      expectedVersion: history.at(-1)!.streamVersion,
      context: { ...context, tenantId: tenant },
      events: [
        recordDispatchedEvent({
          recordId: id,
          sellerAccountId: seller,
          packageId: batch.packages[0]!.recordId,
          labelReference: "label-dispatched",
          trackingIdentifier: "9400-dispatched",
          dispatchedAt: "2026-12-14T12:01:00.000Z",
        }),
      ],
    });
    dispatched.add(batch.packages[0]!.recordId);
    expect(await test.postage.preview(actor, context, [id])).toEqual({ error: "selection_unavailable" });
    const documentsResult = await test.postage.documents(actor, context, preview.attempt);
    expect(documentsResult).not.toBeNull();
    const documents = documentsResult as PostageDocuments;
    expect(documents.packages[0]).toMatchObject({
      shipped: true,
      packageVersion: 2,
      trackingNumber: "9400-dispatched",
    });
    expect(documents.packages[0]!.orders[0]).not.toHaveProperty("channel");
    const refused = { state: "rejected" as const, reason: "refused" };
    for (const [tries, state, toMarkShippedCount] of [
      [[{ state: "pending" }], "sending", 0],
      [[refused, { state: "pending" }], "sending", 0],
      [[refused, { state: "applied" }], "sent", 0],
      [[refused], "refused", 1],
      [[{ state: "rejected", reason: "permission-needed" }], "reconnect", 1],
      [[{ state: "rejected", reason: "not-connected" }], "manual", 1],
      [[{ state: "unknown" }], "check", 1],
      [[{ state: "not-sent", reason: "carrier-unavailable" }], "manual", 1],
    ] as const) {
      writeBacks = [...tries];
      const now = (await test.postage.documents(actor, context, preview.attempt)) as PostageDocuments;
      expect(now.toMarkShippedCount, JSON.stringify(tries)).toBe(toMarkShippedCount);
      expect(now.packages[0]!.orders[0]!.channel).toEqual({ recordId: id, providerKey: "tcgplayer", state });
    }
  });

  it("says when labels are still missing and leaves out a slip whose order can no longer be read", async () => {
    const { accept, postage, provider, buyAll, gone, ledger } = setup({ combine: true });
    const a = await accept();
    const b = await accept("parcel", { shipTo: { ...fixture.shipTo, line1: "9 Other St" } });
    provider.setBehavior((subjectId) => (subjectId === b ? "lost" : "buy"));
    const { preview } = await buyAll([a, b]);
    // Treat the bought label as a real one, so only the omission keeps it from counting.
    for (const row of ledger.at(a)) ledger.rows.set(row.operation_id, { ...row, provider_mode: "production" });
    const before = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(before).toMatchObject({ packageCount: 2, labelCount: 1, labelsReady: false, omittedCount: 0 });
    gone.add(a);
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    // The omitted package's label is not counted: only returned slips count.
    expect(documents).toMatchObject({ packageCount: 2, labelCount: 0, labelsReady: false, omittedCount: 1 });
    expect(documents.packages).toHaveLength(1);
    expect(documents.packages[0]).toMatchObject({ number: 2, state: "checking" });
    expect(documents.packages[0]).not.toHaveProperty("labelUrl");
  });

  it("marks test labels as not valid for shipping and never counts them as ready", async () => {
    const { accept, postage, buyAll, ledger } = setup({ combine: true });
    const a = await accept();
    const b = await accept("parcel", { shipTo: { ...fixture.shipTo, line1: "9 Other St" } });
    const { preview } = await buyAll([a, b]);
    const test = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(test).toMatchObject({ packageCount: 2, labelCount: 0, testLabelCount: 2, labelsReady: false });
    expect(test.packages.map((slip) => [slip.testLabel, Boolean(slip.labelUrl)])).toEqual([
      [true, true],
      [true, true],
    ]);
    // The mode comes from the purchase ledger: a real purchase's label is ready to ship.
    for (const row of ledger.at(a)) ledger.rows.set(row.operation_id, { ...row, provider_mode: "production" });
    const mixed = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(mixed).toMatchObject({ labelCount: 1, testLabelCount: 1, labelsReady: false });
    expect(mixed.packages[0]).not.toHaveProperty("testLabel");
    expect(mixed.sheets).toEqual([
      { size: "4x6", mode: "test", count: 1, testCount: 1, part: 1, firstPackage: 2, lastPackage: 2 },
      { size: "7x3", mode: "production", count: 1, testCount: 0, part: 1, firstPackage: 1, lastPackage: 1 },
    ]);
    expect(await postage.labels(actor, context, preview.attempt, "4x6", "production")).toEqual({ error: "no_labels" });
    expect(await postage.labels(actor, context, preview.attempt, "7x3", "production")).toMatchObject({ count: 1 });
  });

  it("keeps each package in the seller's selection order when one order ships apart", async () => {
    const { accept, postage } = setup({ combine: true });
    const a1 = await accept();
    const b = await accept("letter", { shipTo: { ...fixture.shipTo, line1: "9 Other St" } });
    const a2 = await accept();
    const together = (await postage.preview(actor, context, [a1, b, a2])) as PostagePreview;
    expect(together.packages.map((pkg) => pkg.orders.map((order) => order.recordId))).toEqual([[a1, a2], [b]]);
    const apart = (await postage.preview(actor, context, [a1, b, a2], [a1])) as PostagePreview;
    expect(apart.packages.map((pkg) => pkg.recordId)).toEqual([a1, b, a2]);
  });

  it("keeps a split for every order of its package, so orders not bought are reviewed apart again", async () => {
    const { accept, postage, provider } = setup({ combine: true });
    const a = await accept();
    const b = await accept();
    const c = await accept();
    const apart = (await postage.preview(actor, context, [a, b, c], [a])) as PostagePreview;
    expect(apart).toMatchObject({ packageCount: 3, combinedPackageCount: 0, separate: [a, b, c] });
    provider.setBehavior((subjectId) => (subjectId === a ? "buy" : "refuse-rate"));
    const batch = (await postage.buy(actor, context, {
      recordIds: [a, b, c],
      attempt: apart.attempt,
      digest: apart.digest,
      separate: apart.separate,
    })) as PostageBatch;
    expect(batch.separate).toEqual([a, b, c]);
    expect(batch.packages.map((pkg) => pkg.state)).toEqual(["bought", "not-bought", "not-bought"]);
    provider.setBehavior(() => "buy");
    // Track's retry sends the orders not bought with the split choices among them.
    const retry = (await postage.preview(
      actor,
      context,
      [b, c],
      batch.separate.filter((id) => id === b || id === c),
    )) as PostagePreview;
    expect(retry).toMatchObject({ packageCount: 2, combinedPackageCount: 0, separate: [b, c], excluded: [] });
  });

  it("prints each slip's sender from the origin its label was bought from", async () => {
    const { accept, postage, provider, resolvers, buyAll } = setup({ combine: true });
    const a = await accept();
    const b = await accept();
    const c = await accept("letter", { shipTo: { ...fixture.shipTo, line1: "9 Other St" } });
    // The location's address changes after the orders were recorded and before the review.
    const location = (await resolvers.storageLocationShipFromResolver("loc_1", seller))!;
    resolvers.storageLocationShipFromResolver.mockImplementation(async () => ({
      ...location,
      ship_from_address: { ...location.ship_from_address!, line1: "99 Changed Place" },
    }));
    const { preview, batch } = await buyAll([a, b, c]);
    expect(batch).toMatchObject({ packageCount: 2, boughtCount: 2 });
    const sender = (subjectId: string) =>
      vi
        .mocked(provider.provider.createUspsShipment!)
        .mock.calls.find(([request]) => request.subjectId === subjectId)![0].sender.street1;
    expect([sender(a), sender(c)]).toEqual(["99 Changed Place", "99 Changed Place"]);
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(documents.packages.map((pkg) => pkg.shipFrom?.line1)).toEqual(["99 Changed Place", "99 Changed Place"]);
    // Once the address changes again, the sender the label was bought from can no longer be shown,
    // so the slip names none rather than another.
    resolvers.storageLocationShipFromResolver.mockImplementation(async () => location);
    const later = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(later.packages.map((pkg) => pkg.shipFrom?.line1 ?? null)).toEqual([null, null]);
  });

  it("still names the sender of a label bought before its location's address changed", async () => {
    const { accept, postage, moved, buyAll } = setup();
    const { preview } = await buyAll([await accept()]);
    moved.add("loc_1");
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(documents.packages[0]!.shipFrom?.line1).toBe("2 Test St");
  });

  it("buys no label for an order whose stock location is gone", async () => {
    const { accept, postage, resolvers, provider } = setup();
    const id = await accept();
    resolvers.storageLocationShipFromResolver.mockResolvedValue(null);
    expect(await postage.preview(actor, context, [id])).toMatchObject({
      packageCount: 0,
      excluded: [{ recordId: id, nextAction: expect.stringContaining("ship-from") }],
    });
    expect(provider.shipments.size).toBe(0);
  });

  it("reviews and buys nothing while stock locations cannot be read, and still prints", async () => {
    const { accept, postage, resolvers, provider, confirm, buyAll } = setup();
    const { preview: printed } = await buyAll([await accept()]);
    const id = await accept();
    const { input } = await confirm([id]);
    const location = resolvers.storageLocationShipFromResolver.getMockImplementation()!;
    const down = async () => Promise.reject(new Error("connection lost"));
    resolvers.storageLocationShipFromResolver.mockImplementation(down);
    expect(await postage.preview(actor, context, [id])).toEqual({ error: "sources_unavailable" });
    expect(await postage.buy(actor, context, input)).toEqual({ error: "sources_unavailable" });
    const documents = (await postage.documents(actor, context, printed.attempt)) as PostageDocuments;
    expect(documents.packages[0]!.shipFrom?.line1).toBe("2 Test St");
    // The confirmation is reviewed again with the locations read, then its purchase finds them down.
    resolvers.storageLocationShipFromResolver.mockImplementationOnce(location);
    expect(await postage.buy(actor, context, input)).toMatchObject({ waitingCount: 1, boughtCount: 0 });
    expect(provider.shipmentsFor(id)).toBe(0);
    resolvers.storageLocationShipFromResolver.mockImplementation(location);
    expect(await postage.buy(actor, context, input)).toMatchObject({ waitingCount: 0, boughtCount: 1 });
  });

  it("never combines orders whose lines now ship from different addresses", async () => {
    const { accept, postage, resolvers } = setup({ combine: true });
    const a = await accept();
    const b = await accept("letter", { storageLocationId: "loc_2" });
    expect(await postage.preview(actor, context, [a, b])).toMatchObject({ packageCount: 1, combinedPackageCount: 1 });
    const location = (await resolvers.storageLocationShipFromResolver("loc_1", seller))!;
    resolvers.storageLocationShipFromResolver.mockImplementation(async (id) => ({
      ...location,
      ship_from_address: { ...location.ship_from_address!, line1: id === "loc_2" ? "7 Far Rd" : "2 Test St" },
    }));
    const preview = (await postage.preview(actor, context, [a, b])) as PostagePreview;
    expect(preview).toMatchObject({ packageCount: 2, combinedPackageCount: 0, excluded: [] });
    expect(preview.packages.map((pkg) => pkg.orders.map((order) => order.recordId))).toEqual([[a], [b]]);
  });

  it("records a hundred packages with long order references within the confirmation size", async () => {
    const { accept, postage, store, buyAll } = setup({ concurrency: 8 });
    const ids: string[] = [];
    for (let index = 0; index < 100; index++)
      ids.push(await accept("parcel", { externalOrderReference: `TCG-${String(index).padStart(16, "0")}` }));
    const { preview, batch } = await buyAll(ids);
    expect(preview.packageCount).toBe(100);
    expect(batch).toMatchObject({ packageCount: 100, boughtCount: 100, done: true });
    const [confirmed] = (await store.readAll()).filter((event) => event.eventType === confirmedType);
    const stored = confirmed!.payload as { packages: Record<string, unknown>[] };
    expect(stored.packages.every((pkg) => !("orders" in pkg) && !("others" in pkg))).toBe(true);
    const read = (await postage.batch(actor, context, preview.attempt)) as PostageBatch;
    expect(read.packages[99]!.orders).toEqual([{ recordId: ids[99], externalOrderReference: "TCG-0000000000000099" }]);
  });

  it("never combines orders of another tenant or another seller", async () => {
    const { accept, postage, records, tenants } = setup({ combine: true });
    const a = await accept();
    const b = await accept();
    tenants.set(b, "tnt_other");
    const preview = (await postage.preview(actor, context, [a, b])) as PostagePreview;
    expect(preview).toMatchObject({ packageCount: 2, combinedPackageCount: 0 });
    tenants.clear();
    const [entry] = (await records(actor, [a]))!;
    const plan = channelLabelPlan(entry!.record);
    if ("excluded" in plan) throw new Error("The order should have a label plan.");
    const key = combineKey(entry!, plan);
    expect(combineKey({ ...entry!, tenantId: "tnt_other" }, plan)).not.toBe(key);
    expect(combineKey({ ...entry!, record: { ...entry!.record, sellerAccountId: "acc_other" } }, plan)).not.toBe(key);
  });

  it("binds the reviewed addresses, parcel and service, and refuses to buy after a ship-from change", async () => {
    const { accept, postage, provider, moved, records, confirm } = setup({ combine: true });
    const a = await accept("letter", { storageLocationId: "loc_2" });
    const b = await accept("parcel", { shipTo: { ...fixture.shipTo, line1: "9 Other St" } });
    const { preview, input } = await confirm([a, b]);
    // Changed before the confirmation is recorded: it is refused as a changed review.
    moved.add("loc_2");
    expect(((await postage.preview(actor, context, [a, b])) as PostagePreview).digest).not.toBe(preview.digest);
    expect(await postage.buy(actor, context, input)).toMatchObject({ error: "rates_changed" });
    moved.clear();
    // Changed after the confirmation is recorded and before anything is bought.
    const real = records.getMockImplementation()!;
    records
      .mockImplementationOnce(real)
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => null);
    expect(await postage.buy(actor, context, input)).toMatchObject({ waitingCount: 2 });
    moved.add("loc_2");
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages.map((pkg) => [pkg.state, pkg.reason])).toEqual([
      ["not-bought", "changed"],
      ["bought", undefined],
    ]);
    expect(provider.shipmentsFor(a)).toBe(0);
    expect(provider.chargesFor(a)).toBe(0);
  });

  it("recovers a label on Check but buys again only while the package is exactly as reviewed", async () => {
    const { accept, postage, provider, changed, moved, check, confirm } = setup({ combine: true });
    const a = await accept();
    const b = await accept();
    const c = await accept("parcel", {
      shipTo: { ...fixture.shipTo, line1: "9 Other St" },
      storageLocationId: "loc_2",
    });
    provider.setBehavior(() => "dropped");
    const { input, preview } = await confirm([a, b, c]);
    const first = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(first.packages.map((pkg) => pkg.state)).toEqual(["checking", "checking"]);
    provider.setBehavior(() => "buy");
    const buys = provider.buys.length;
    // One order of the combined package changed: nothing new is bought, and it keeps checking.
    changed.set(b, 1);
    expect((await check(preview.attempt, a)).packages[0]!.state).toBe("checking");
    // The other package's sender changed without a new version: nothing new is bought either.
    moved.add("loc_2");
    expect((await check(preview.attempt, c)).packages[1]!.state).toBe("checking");
    expect(provider.buys).toHaveLength(buys);
    changed.clear();
    moved.clear();
    // Exactly as reviewed again: each package's same shipment is bought, once.
    expect((await check(preview.attempt, a)).packages[0]!.state).toBe("bought");
    expect((await check(preview.attempt, c)).packages[1]!.state).toBe("bought");
    expect(provider.shipments.size).toBe(2);
    expect([...provider.charges].sort()).toEqual([a, c].sort());
  });

  it("recovers a label the provider already bought even after the package changed", async () => {
    const { accept, provider, changed, check, buyAll } = setup({ combine: true });
    const a = await accept();
    const b = await accept();
    provider.setBehavior(() => "lost");
    const { preview } = await buyAll([a, b]);
    changed.set(b, 1);
    expect((await check(preview.attempt, a)).packages[0]!.state).toBe("bought");
    expect(provider.charges).toEqual([a]);
  });

  it("reads a batch confirmed before packages could hold several orders, keeping its digest", async () => {
    const { accept, postage, provider, store, ledger } = setup({ combine: true });
    const a = await accept();
    const attempt = randomUUID();
    const batch = postageBatchId(seller, attempt);
    const legacy = {
      batch,
      attempt,
      digest: "legacy-digest",
      recordIds: [a],
      totalCents: 73,
      currency: "USD",
      packages: [
        {
          recordId: a,
          externalOrderReference: "order-1",
          tenantId: tenant,
          version: 1,
          mailpiece: "letter",
          service: "First",
          amountCents: 73,
          currency: "USD",
          parcelReasons: [],
          signature: false,
        },
      ],
    };
    await store.appendToStream({
      streamId: `fulfillment.channel-postage-batch-${batch}`,
      expectedVersion: "no_stream",
      wakeSourceContextName: "fulfillment",
      context,
      events: [{ eventType: confirmedType, payload: legacy }],
    });
    const read = (await postage.batch(actor, context, attempt)) as PostageBatch;
    expect(read).toMatchObject({ digest: "legacy-digest", separate: [], packageCount: 1 });
    expect(read.packages[0]).toMatchObject({
      recordId: a,
      combined: false,
      orders: [{ recordId: a, externalOrderReference: "order-1" }],
      state: "waiting",
    });
    expect(await postage.documents(actor, context, attempt)).toMatchObject({ packageCount: 1, omittedCount: 0 });
    // Without the reviewed shipment inputs nothing new is bought: the seller reviews it again.
    const continued = (await postage.buy(actor, context, {
      recordIds: [a],
      attempt,
      digest: "legacy-digest",
    })) as PostageBatch;
    expect(continued.packages[0]).toMatchObject({ state: "not-bought", reason: "changed" });
    expect(provider.shipments.size).toBe(0);
    expect(ledger.at(a)).toMatchObject([{ status: "failed-safe", closed_reason: "order-changed" }]);
  });

  it("serves documents and Ship separately through the routes", async () => {
    const { accept, postage } = setup({ combine: true });
    const a = await accept();
    const b = await accept();
    const app = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", actor);
        c.set("context", context as never);
        await next();
      })
      .route("/p", createChannelPostageRoutes(postage));
    const post = (path: string, body: unknown) =>
      app.request("/p" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post("/preview", { recordIds: [a, b], separate: ["nope"] })).status).toBe(400);
    expect((await post("/preview", { attempt: "nope" })).status).toBe(400);
    expect((await post("/preview", { attempt: randomUUID() })).status).toBe(404);
    const apart = (await (await post("/preview", { recordIds: [a, b], separate: [b, a] })).json()) as PostagePreview;
    expect(apart).toMatchObject({ packageCount: 2, separate: [a, b] });
    const bought = await post("/buy", {
      recordIds: [a, b],
      attempt: apart.attempt,
      digest: apart.digest,
      separate: apart.separate,
    });
    expect(bought.status).toBe(200);
    expect(await bought.json()).toMatchObject({ packageCount: 2, boughtCount: 2, separate: [a, b] });
    const documents = await post("/documents", { attempt: apart.attempt });
    expect(documents.status).toBe(200);
    expect(await documents.json()).toMatchObject({ packageCount: 2, labelCount: 0, testLabelCount: 2 });
    expect((await post("/documents", { attempt: randomUUID() })).status).toBe(404);
    expect((await post("/documents", { attempt: "nope" })).status).toBe(400);
  });
});

describe("voided labels", () => {
  const slipOf = async (test: ReturnType<typeof setup>, attempt: string) =>
    ((await test.postage.documents(actor, context, attempt)) as PostageDocuments).packages[0]!;

  it("gives a combined package's test label back once, and frees every order it held", async () => {
    const test = setup({ combine: true });
    const { postage, provider, ledger } = test;
    const a = await test.accept();
    const b = await test.accept();
    const { preview } = await test.buyAll([a, b]);
    expect(await slipOf(test, preview.attempt)).toMatchObject({ testLabel: true, canVoid: true });

    const voided = (await postage.void(actor, context, preview.attempt, a)) as PostageBatch;
    expect(voided.packages[0]).toMatchObject({
      state: "not-bought",
      reason: "voided",
      void: "test",
      message: "Order order-1 (with order-2)'s test label was voided. Nothing was charged.",
      nextAction: "Choose the order again to buy a new label.",
    });
    const slip = await slipOf(test, preview.attempt);
    expect(slip.void).toBe("test");
    expect(slip).not.toHaveProperty("labelUrl");
    expect(slip).not.toHaveProperty("canVoid");
    // Asking again reads the same void: the carrier is not asked twice.
    expect(await postage.void(actor, context, preview.attempt, a)).toEqual(voided);
    expect(provider.refundAsks).toHaveLength(1);
    expect(ledger.at(b).map((row) => row.closed_reason)).toEqual(["label-voided"]);

    // Each order can have a new label, alone or together, and the old batch still reads as voided.
    expect((await test.buyAll([b])).batch).toMatchObject({ boughtCount: 1 });
    expect((await test.buyAll([a])).batch).toMatchObject({ boughtCount: 1 });
    expect(provider.charges).toEqual([a, b, a]);
    expect(await slipOf(test, preview.attempt)).toMatchObject({ state: "not-bought", void: "test" });
  });

  it("asks the carrier once for two clicks at the same time", async () => {
    const test = setup();
    const id = await test.accept();
    const { preview } = await test.buyAll([id]);
    await Promise.all([1, 2, 3].map(() => test.postage.void(actor, context, preview.attempt, id)));
    expect(test.provider.refundAsks).toHaveLength(1);
    expect(await slipOf(test, preview.attempt)).toMatchObject({ void: "test" });
  });

  it("neither ships nor gives up a label while the carrier has not answered, then follows it", async () => {
    const test = setup();
    const { postage, packages, provider } = test;
    const id = await test.accept("parcel");
    const { preview } = await test.buyLive([id]);
    const ship = { attempt: preview.attempt, packageIds: [id] };
    provider.setRefund("unanswered");
    expect(await postage.void(actor, context, preview.attempt, id)).toMatchObject({
      packages: [{ state: "bought", void: "asking" }],
    });
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    // There is no way left to print it: not its own link, not a sheet, not the sheet's address.
    expect(documents).toMatchObject({ labelCount: 0, labelsReady: false, sheets: [] });
    expect(documents.packages[0]).not.toHaveProperty("labelUrl");
    expect(await postage.labels(actor, context, preview.attempt, "4x6", "production")).toEqual({ error: "no_labels" });
    expect(documents.packages[0]).toMatchObject({
      void: "asking",
      voidNote: "We have not heard back about voiding order order-1's label. Do not use it. We will keep asking.",
    });
    expect(documents.packages[0]).not.toHaveProperty("canShip");
    expect(await packages.ship(actor, context, ship)).toMatchObject({ shipped: 0, left: [{ packageId: id }] });

    expect(await postage.settleVoids()).toEqual({ checked: 1, failed: 1 });
    provider.setRefund("rejected");
    expect(await postage.settleVoids()).toEqual({ checked: 1, failed: 0 });
    // The carrier kept the label, so it is the seller's to use again, or to give up unpaid.
    const kept = await slipOf(test, preview.attempt);
    expect(kept).toMatchObject({
      state: "bought",
      void: "refused",
      canShip: true,
      canVoid: true,
      voidWithoutRefund: true,
      labelUrl: expect.any(String),
    });
    expect(((await postage.documents(actor, context, preview.attempt)) as PostageDocuments).sheets).toMatchObject([
      { size: "4x6", mode: "production", count: 1 },
    ]);
    expect(kept.voidNote).toBe("USPS did not take back order order-1's label. You can still ship with it.");
    expect(await packages.ship(actor, context, ship)).toEqual({ shipped: 1, left: [] });
    // Once it shipped, nothing gives the label up.
    expect(await postage.void(actor, context, preview.attempt, id, true)).toEqual({ error: "not_voidable" });
    expect(await slipOf(test, preview.attempt)).not.toHaveProperty("canVoid");
    expect(await postage.settleVoids()).toEqual({ checked: 0, failed: 0 });
  });

  it("never voids a shipped package, another seller's label or one that was not bought", async () => {
    const test = setup();
    const { postage, packages, provider } = test;
    const id = await test.accept("parcel");
    const refused = await test.accept("parcel");
    provider.setBehavior((subjectId) => (subjectId === refused ? "refuse-rate" : "buy"));
    const { preview } = await test.buyLive([id, refused]);
    expect(await postage.void(actor, context, preview.attempt, refused)).toEqual({ error: "not_voidable" });
    expect(await postage.void(actor, context, preview.attempt, "cfr_elsewhere")).toEqual({ error: "not_voidable" });
    expect(await postage.void({ ...actor, accountId: "acct_other" }, context, preview.attempt, id)).toBeNull();
    expect(await packages.ship(actor, context, { attempt: preview.attempt, packageIds: [id] })).toMatchObject({
      shipped: 1,
    });
    expect(await postage.void(actor, context, preview.attempt, id)).toEqual({ error: "not_voidable" });
    expect(await slipOf(test, preview.attempt)).not.toHaveProperty("canVoid");
    expect(provider.refundAsks).toEqual([]);
  });

  it("returns a real label's postage once, only when the carrier refunds it", async () => {
    const funds = wallet(10_000);
    const test = setup({ funding: funds.funding });
    const { postage, packages, provider } = test;
    const id = await test.accept("parcel");
    const { preview } = await test.buyLive([id]);
    const paid = 10_000 - funds.available();
    expect(paid).toBeGreaterThan(0);
    // A parcel's postage is refunded, so nothing says it is not.
    const before = await slipOf(test, preview.attempt);
    expect(before.canVoid).toBe(true);
    expect(before).not.toHaveProperty("voidWithoutRefund");
    provider.setRefund("submitted");
    await postage.void(actor, context, preview.attempt, id);
    // The label is gone at once; its money is not back until the carrier decides.
    expect(await slipOf(test, preview.attempt)).toMatchObject({ state: "not-bought", void: "refunding" });
    expect(funds.available()).toBe(10_000 - paid);
    expect(await packages.ship(actor, context, { attempt: preview.attempt, packageIds: [id] })).toMatchObject({
      shipped: 0,
    });
    expect(await postage.settleVoids()).toEqual({ checked: 1, failed: 0 });
    expect(funds.refunded.size).toBe(0);

    provider.setRefund("refunded");
    await postage.settleVoids();
    await postage.settleVoids();
    expect(funds.available()).toBe(10_000);
    const slip = await slipOf(test, preview.attempt);
    expect(slip.void).toBe("refunded");
    expect(slip.voidNote).toBe(
      "Order order-1's label was voided and its postage is back in your wallet. Choose the order again to buy a new label.",
    );
  });

  it("says so when the carrier refuses the refund after taking the label", async () => {
    const funds = wallet(10_000);
    const test = setup({ funding: funds.funding });
    const id = await test.accept("parcel");
    const { preview } = await test.buyLive([id]);
    const left = funds.available();
    test.provider.setRefund("submitted");
    await test.postage.void(actor, context, preview.attempt, id);
    test.provider.setRefund("rejected");
    await test.postage.settleVoids();
    expect(await slipOf(test, preview.attempt)).toMatchObject({ state: "not-bought", void: "not-refunded" });
    expect(funds.available()).toBe(left);
  });

  it("gives up a letter whose postage is not refunded only when the seller agrees to that", async () => {
    const funds = wallet(10_000);
    const test = setup({ funding: funds.funding, combine: true });
    const { postage, packages, provider, ledger } = test;
    const a = await test.accept();
    const b = await test.accept();
    const { preview } = await test.buyLive([a, b]);
    const left = funds.available();
    provider.setRefund("rejected");
    // The seller is told before asking, and asking without agreeing keeps the label.
    expect(await slipOf(test, preview.attempt)).toMatchObject({ canVoid: true, voidWithoutRefund: true });
    await postage.void(actor, context, preview.attempt, a);
    expect(await slipOf(test, preview.attempt)).toMatchObject({
      state: "bought",
      void: "refused",
      canShip: true,
      canVoid: true,
      voidWithoutRefund: true,
    });

    expect(await postage.void(actor, context, preview.attempt, a, true)).toMatchObject({
      packages: [
        {
          state: "not-bought",
          reason: "voided",
          void: "not-refunded",
          message: "Order order-1 (with order-2)'s label was voided, but USPS did not refund its postage.",
          nextAction: "Choose the order again to buy a new label.",
        },
      ],
    });
    // The carrier had answered already, and the money stays spent.
    expect(provider.refundAsks).toHaveLength(1);
    expect(funds.available()).toBe(left);
    expect(ledger.at(b).map((row) => row.closed_reason)).toEqual(["label-voided"]);
    const slip = await slipOf(test, preview.attempt);
    expect(slip).not.toHaveProperty("canVoid");
    expect(slip).not.toHaveProperty("labelUrl");
    expect(await packages.ship(actor, context, { attempt: preview.attempt, packageIds: [a] })).toMatchObject({
      shipped: 0,
    });
    (provider.provider as { providerMode: PostageProviderMode }).providerMode = "test";
    expect((await test.buyAll([a])).batch).toMatchObject({ boughtCount: 1 });
    expect((await test.buyAll([b])).batch).toMatchObject({ boughtCount: 1 });
  });

  it("keeps the seller's agreement until the carrier answers", async () => {
    const test = setup();
    const id = await test.accept();
    const { preview } = await test.buyLive([id]);
    test.provider.setRefund("unanswered");
    await test.postage.void(actor, context, preview.attempt, id, true);
    const asking = await slipOf(test, preview.attempt);
    expect(asking).toMatchObject({ state: "bought", void: "asking" });
    expect(asking).not.toHaveProperty("canVoid");
    test.provider.setRefund("rejected");
    expect(await test.postage.settleVoids()).toEqual({ checked: 1, failed: 0 });
    expect(await slipOf(test, preview.attempt)).toMatchObject({ state: "not-bought", void: "not-refunded" });
    expect(await test.postage.settleVoids()).toEqual({ checked: 0, failed: 0 });
  });

  it("gives up a test label the carrier refuses, because nothing was paid for it", async () => {
    const test = setup();
    const { postage, provider, ledger } = test;
    const id = await test.accept();
    const { preview } = await test.buyAll([id]);
    provider.setRefund("unanswered");
    await postage.void(actor, context, preview.attempt, id);
    // One refused before test labels were given up, and still held.
    const asked = ledger.at(id).find((row) => row.operation_kind === "void-label")!;
    ledger.rows.set(asked.operation_id, {
      ...asked,
      status: "failed-safe",
      closed_reason: "provider-refund-rejected",
      claim_token: null,
      claim_expires_at: null,
    });
    const held = await slipOf(test, preview.attempt);
    expect(held).toMatchObject({ state: "bought", testLabel: true, canVoid: true });
    expect(held).not.toHaveProperty("void");
    expect(held).not.toHaveProperty("voidWithoutRefund");
    await postage.void(actor, context, preview.attempt, id);
    expect(await slipOf(test, preview.attempt)).toMatchObject({ state: "not-bought", void: "test" });

    provider.setRefund("rejected");
    const again = await test.buyAll([id]);
    await postage.void(actor, context, again.preview.attempt, id);
    const slip = await slipOf(test, again.preview.attempt);
    expect(slip.void).toBe("test");
    expect(slip.voidNote).toBe(
      "Order order-1's test label was voided. Nothing was charged. Choose the order again to buy a new label.",
    );
  });

  it("starts packing over when a voided package is bought again with other orders", async () => {
    const test = setup({ combine: true });
    const { packages, postage, provider } = test;
    const a = await test.accept("parcel");
    const b = await test.accept("parcel");
    const { preview } = await test.buyLive([a]);
    const lineId = (
      readChannelRecordSnapshot(
        await readCompleteStream(test.store, { streamId: recordPrefix + a }),
      ) as ChannelFulfillmentRecordSnapshot
    ).lines[0]!.saleKey.orderLineIdentity;
    await packages.pack(actor, context, {
      attempt: preview.attempt,
      packageId: a,
      expectedVersion: 0,
      mode: "line",
      counts: { [lineId]: 1 },
    });
    expect((await slipOf(test, preview.attempt)).packingState).toBe("packing");
    await postage.void(actor, context, preview.attempt, a);

    (provider.provider as { providerMode: PostageProviderMode }).providerMode = "test";
    const again = await test.buyLive([a, b]);
    const slip = await slipOf(test, again.preview.attempt);
    expect(slip).toMatchObject({ packingState: "awaiting-packing", packageVersion: 1, canShip: true });
    expect(await packages.ship(actor, context, { attempt: again.preview.attempt, packageIds: [a] })).toEqual({
      shipped: 1,
      left: [],
    });
    const shipped = await slipOf(test, again.preview.attempt);
    expect(shipped).toMatchObject({ shipped: true, packingState: "packed" });
    expect(shipped.orders.map((order) => order.channel?.recordId)).toEqual([a, b]);
  });

  it("voids through its route for managers only, and says when it no longer can", async () => {
    const { accept, postage, buyAll } = setup();
    const id = await accept();
    const { preview } = await buyAll([id]);
    const post = (body: unknown, permissions = actor.permissions) =>
      new Hono<FulfillmentApiEnv>()
        .use("*", async (c, next) => {
          c.set("actor", { ...actor, permissions });
          c.set("context", context as never);
          await next();
        })
        .route("/p", createChannelPostageRoutes(postage))
        .request("/p/void", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
    const input = { attempt: preview.attempt, recordId: id };
    expect((await post(input, ["fulfillment.view"])).status).toBe(403);
    expect((await post({ ...input, extra: 1 })).status).toBe(400);
    expect((await post({ ...input, withoutRefund: "yes" })).status).toBe(400);
    expect((await post({ ...input, attempt: randomUUID() })).status).toBe(404);
    const unknown = await post({ ...input, recordId: id.slice(0, -1) + (id.endsWith("a") ? "b" : "a") });
    expect(unknown.status).toBe(409);
    expect(await unknown.json()).toMatchObject({
      error: { code: "not_voidable", message: "This label can no longer be voided." },
    });
    const voided = await post({ ...input, withoutRefund: true });
    expect(voided.status).toBe(200);
    expect(await voided.json()).toMatchObject({ packages: [{ recordId: id, void: "test" }] });
    expect((await post(input)).status).toBe(200);
  });
});

describe("orders whose channel keeps the buyer's address", () => {
  const home = { ...fixture.shipTo, name: "Kept Recipient", line1: "77 Channel Way" };
  const order = { providerKey: "ebay", connectionId: "con_ebay", shipTo: null, label: "tracked" } as const;
  type ShipTo = ChannelAddressPort["channelShipToResolver"];
  const channel = () => {
    const at = new Map<string, Awaited<ReturnType<ShipTo>>[number]>();
    const shipTo = vi.fn<ShipTo>(async (_seller, orders) =>
      orders.map(({ externalOrderReference }) => {
        const address = at.get(externalOrderReference);
        return address === undefined ? home : address;
      }),
    );
    return { at, shipTo };
  };

  it("ships one tracked to the address its channel gives, prints it, and records it nowhere", async () => {
    const { shipTo } = channel();
    const { accept, postage, provider, store, ledger, buyAll } = setup({ combine: true, shipTo });
    const id = await accept("letter", order);
    const { preview, batch } = await buyAll([id]);
    expect(preview.packages[0]).toMatchObject({
      mailpiece: "parcel",
      service: "GroundAdvantage",
      notes: ["Order order-1 is from eBay, so it ships tracked."],
    });
    expect(shipTo).toHaveBeenCalledWith(seller, [{ connectionId: "con_ebay", externalOrderReference: "order-1" }]);
    expect(batch).toMatchObject({ boughtCount: 1, done: true });
    expect(provider.provider.createUspsShipment).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: expect.objectContaining({ street1: "77 Channel Way" }) }),
    );
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(documents.packages[0]!.shipTo).toMatchObject({ name: "Kept Recipient", line1: "77 Channel Way" });
    // Neither the events nor the purchase ledger ever hold it.
    expect(JSON.stringify([await store.readAll(), [...ledger.rows.values()]])).not.toMatch(/Kept|Channel Way/i);

    // A slip still prints when the channel cannot be read, without the address its label shows.
    shipTo.mockRejectedValue(new Error("eBay is down"));
    const later = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(later.packages[0]).toMatchObject({ shipTo: null, state: "bought" });
  });

  it("combines orders its channel sends to one address, and asks for every address at once", async () => {
    const { at, shipTo } = channel();
    const { accept, postage } = setup({ combine: true, shipTo });
    const a = await accept("letter", order);
    const b = await accept("letter", order);
    const c = await accept("letter", order);
    at.set("order-3", { ...home, line1: "78 Channel Way" });
    const preview = (await postage.preview(actor, context, [a, b, c])) as PostagePreview;
    expect(preview.packages.map((pkg) => [pkg.mailpiece, pkg.orders.map((item) => item.recordId)])).toEqual([
      ["parcel", [a, b]],
      ["parcel", [c]],
    ]);
    expect(shipTo).toHaveBeenCalledOnce();
  });

  it("leaves out only the orders it cannot label here and says what to do about each", async () => {
    const { at, shipTo } = channel();
    const { accept, postage } = setup({ combine: true, shipTo });
    const own = await accept();
    const ready = await accept("letter", order);
    const held = await accept("letter", order);
    const theirs = await accept("letter", { ...order, label: "channel" });
    at.set("order-3", null);
    const ids = [own, ready, held, theirs];
    const preview = (await postage.preview(actor, context, ids)) as PostagePreview;
    expect(preview.packages.map((pkg) => pkg.recordId)).toEqual([own, ready]);
    expect(preview.excluded.map((item) => [item.recordId, item.code, item.nextAction])).toEqual([
      [held, "on-hold", "Check the order on eBay."],
      [theirs, "channel-label", "Buy its label on eBay."],
    ]);
    // An address nobody could use is never asked for.
    expect(shipTo.mock.calls[0]![1].map((item) => item.externalOrderReference)).toEqual(["order-2", "order-3"]);

    shipTo.mockRejectedValue(new Error("eBay is down"));
    const down = (await postage.preview(actor, context, ids)) as PostagePreview;
    expect(down.packages.map((pkg) => pkg.recordId)).toEqual([own]);
    expect(down.excluded.map((item) => item.code)).toEqual(["address", "address", "channel-label"]);
  });

  it("ships what one channel answers for when another does not, and names the channel that did not", async () => {
    const { shipTo } = channel();
    const { accept, postage } = setup({ combine: true, shipTo });
    const answered = await accept("letter", order);
    const tcgplayer = { shipTo: null, connectionId: "con_tcgplayer" } as const;
    const unanswered = await accept("letter", tcgplayer);
    const theirs = await accept("letter", { ...tcgplayer, label: "channel" });
    const read = shipTo.getMockImplementation()!;
    shipTo.mockImplementation(async (account, orders) => {
      if (orders.some(({ connectionId }) => connectionId === "con_tcgplayer")) throw new Error("not read");
      return read(account, orders);
    });
    const preview = (await postage.preview(actor, context, [answered, unanswered, theirs])) as PostagePreview;
    expect(preview.packages.map((pkg) => pkg.recordId)).toEqual([answered]);
    expect(preview.excluded.map((item) => [item.recordId, item.reason, item.nextAction])).toEqual([
      [unanswered, "We couldn't get the address for order order-2 from TCGplayer.", "Review again in a moment."],
      [theirs, "Order order-3 needs a label from TCGplayer.", "Buy its label on TCGplayer."],
    ]);
  });

  it("waits to buy until the address can be read again, then buys once", async () => {
    const { shipTo } = channel();
    const { accept, postage, provider, ledger, confirm } = setup({ shipTo });
    const id = await accept("letter", order);
    const { input } = await confirm([id]);
    // The confirmation reads the address; the purchase then cannot.
    const read = shipTo.getMockImplementation()!;
    shipTo.mockImplementationOnce(read).mockRejectedValueOnce(new Error("eBay is down"));
    expect(await postage.buy(actor, context, input)).toMatchObject({ waitingCount: 1, boughtCount: 0 });
    expect(ledger.rows.size).toBe(0);
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 1, done: true });
    expect(provider.charges).toEqual([id]);
  });

  it.each([
    ["is no longer ready to ship", null, "unavailable"],
    ["goes to another address", { ...fixture.shipTo, line1: "78 Channel Way" }, "changed"],
  ] as const)("does not buy when the order %s after review", async (_name, next, reason) => {
    const { at, shipTo } = channel();
    const { accept, postage, provider, confirm } = setup({ combine: true, shipTo });
    const a = await accept("letter", order);
    const b = await accept("letter", order);
    const { input } = await confirm([a, b]);
    const read = shipTo.getMockImplementation()!;
    shipTo.mockImplementationOnce(read);
    shipTo.mockImplementationOnce(async (...args) => {
      at.set("order-2", next);
      return read(...args);
    });
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages).toMatchObject([{ state: "not-bought", reason }]);
    expect(provider.shipments.size).toBe(0);
  });
});

describe("weighed packages and label sheets", () => {
  /** The weight each shipment the provider was asked for weighs, in ounces. */
  const shippedWeights = (provider: ReturnType<typeof fakeProvider>) =>
    vi.mocked(provider.provider.createUspsShipment!).mock.calls.map(([request]) => request.package.weightOunces);

  it("buys at what the seller's scale read, and asks for a new review when a weight changes", async () => {
    const { accept, postage, provider } = setup();
    const id = await accept("parcel");
    const planned = (await postage.preview(actor, context, [id])) as PostagePreview;
    expect(planned.packages[0]).toMatchObject({ weighed: false, labelSize: "4x6" });
    const contents = planned.packages[0]!.weightOunces!;
    expect(contents).toBeGreaterThan(0);
    const weighed = (await postage.preview(actor, context, [id], [], { [id]: 12.5 })) as PostagePreview;
    expect(weighed.packages[0]).toMatchObject({ weighed: true, weightOunces: 12.5, service: "GroundAdvantage" });
    expect(weighed.digest).not.toBe(planned.digest);
    expect(vi.mocked(provider.provider.quoteUspsLabel!).mock.calls.at(-1)![0].package.weightOunces).toBe(12.5);
    // A confirmation sent without the weight it was reviewed with buys nothing.
    const input = { recordIds: [id], attempt: weighed.attempt, digest: weighed.digest };
    expect(await postage.buy(actor, context, input)).toMatchObject({ error: "rates_changed" });
    expect(provider.charges).toHaveLength(0);
    const batch = (await postage.buy(actor, context, { ...input, weights: { [id]: 12.5 } })) as PostageBatch;
    expect(batch).toMatchObject({ boughtCount: 1, done: true });
    expect(batch.packages[0]).toMatchObject({ weighed: true, weightOunces: 12.5 });
    expect(shippedWeights(provider)).toEqual([12.5]);
    // Continuing the same confirmation reads the weight it froze.
    expect(await postage.buy(actor, context, { ...input, weights: { [id]: 12.5 } })).toMatchObject({ boughtCount: 1 });
    expect(provider.charges).toHaveLength(1);
  });

  it("keeps the contents' weight for a package the seller did not weigh", async () => {
    const { accept, postage, provider } = setup();
    const [a, b] = [await accept("parcel"), await accept("parcel")];
    const preview = (await postage.preview(actor, context, [a, b], [], { [b]: 20 })) as PostagePreview;
    const contents = preview.packages[0]!.weightOunces!;
    expect(preview.packages.map((pkg) => pkg.weighed)).toEqual([false, true]);
    const batch = (await postage.buy(actor, context, {
      recordIds: [a, b],
      attempt: preview.attempt,
      digest: preview.digest,
      weights: { [b]: 20 },
    })) as PostageBatch;
    expect(batch.boughtCount).toBe(2);
    expect(shippedWeights(provider).sort()).toEqual([contents, 20].sort());
  });

  it("ships a letter weighed over the letter limit as a tracked parcel and says why", async () => {
    const { accept, postage } = setup();
    const id = await accept("letter");
    const letter = (await postage.preview(actor, context, [id])) as PostagePreview;
    expect(letter.packages[0]).toMatchObject({ mailpiece: "letter", service: "First", labelSize: "7x3" });
    const light = (await postage.preview(actor, context, [id], [], { [id]: 3.5 })) as PostagePreview;
    expect(light.packages[0]).toMatchObject({ mailpiece: "letter", weightOunces: 3.5 });
    const heavy = (await postage.preview(actor, context, [id], [], { [id]: 3.6 })) as PostagePreview;
    expect(heavy.packages[0]).toMatchObject({ mailpiece: "parcel", service: "GroundAdvantage", labelSize: "4x6" });
    expect(heavy.packages[0]!.notes).toEqual([
      `Order ${heavy.packages[0]!.externalOrderReference} weighs too much for a letter, so it ships as a parcel.`,
    ]);
    expect(heavy.totalCents).toBe(499);
  });

  it("holds a weighed letter to the postage policy's own limit when it is lower", async () => {
    const { accept, postage, provider, records, resolvers } = setup({ combine: true });
    const allow = (maxLetterWeightOunces: number) =>
      resolvers.postagePolicyResolver.mockImplementation(async () => ({
        ...defaultPostagePolicy,
        maxLetterWeightOunces,
      }));
    const id = await accept();
    const weigh = async (ounces: number) =>
      (await postage.preview(actor, context, [id], [], { [id]: ounces })) as PostagePreview;
    const reviewed = await weigh(3.2);
    expect(reviewed.packages[0]).toMatchObject({ mailpiece: "letter", weightOunces: 3.2 });
    const { attempt, digest } = reviewed;
    const input = { recordIds: [id], attempt, digest, weights: { [id]: 3.2 } };
    // The limit is never guessed while the policy cannot be read.
    resolvers.postagePolicyResolver.mockRejectedValueOnce(new Error("down"));
    expect(await weigh(3.2)).toEqual({ error: "sources_unavailable" });
    // A policy that allows more never lifts the carrier's own limit.
    allow(5);
    expect((await weigh(3.6)).packages[0]).toMatchObject({ mailpiece: "parcel" });
    allow(3);
    expect((await weigh(3)).packages[0]).toMatchObject({ mailpiece: "letter", weightOunces: 3 });
    expect((await weigh(3.2)).packages[0]).toMatchObject({
      mailpiece: "parcel",
      service: "GroundAdvantage",
      serviceChoices: ["GroundAdvantage", "Priority"],
    });
    expect(await postage.buy(actor, context, input)).toMatchObject({ error: "rates_changed" });
    // Lowered after the confirmation is recorded and before anything is bought.
    allow(3.5);
    const ready = records.getMockImplementation()!;
    records.mockImplementationOnce(ready).mockImplementationOnce(async () => null);
    expect(await postage.buy(actor, context, input)).toMatchObject({ waitingCount: 1 });
    allow(3);
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages).toMatchObject([{ state: "not-bought", reason: "changed" }]);
    expect(provider.charges).toHaveLength(0);
  });

  it("uses a weight only for the package its order leads", async () => {
    const { accept, postage } = setup({ combine: true });
    const [a, b] = [await accept(), await accept()];
    const combined = (await postage.preview(actor, context, [a, b], [], { [b]: 9 })) as PostagePreview;
    expect(combined.packages).toHaveLength(1);
    expect(combined.packages[0]).toMatchObject({ recordId: a, weighed: false });
    const together = (await postage.preview(actor, context, [a, b], [], { [a]: 2.2 })) as PostagePreview;
    expect(together.packages[0]).toMatchObject({ recordId: a, weighed: true, weightOunces: 2.2 });
  });

  it("prints every bought label of a size as one PDF in package order, without buying again", async () => {
    const { accept, postage, provider, buyAll } = setup({ concurrency: 1 });
    const ids = [await accept("parcel"), await accept("letter"), await accept("parcel")];
    const { batch } = await buyAll(ids);
    expect(batch.boughtCount).toBe(3);
    const shipment = (id: string) => [...provider.shipments.values()].find((s) => s.subjectId === id)!.id;
    const parcels = await postage.labels(actor, context, batch.attempt, "4x6", "test");
    expect(parcels).toMatchObject({ count: 2 });
    const sheet = await PDFDocument.load((parcels as { pdf: Uint8Array }).pdf);
    expect(sheet.getPages().map((page) => [page.getWidth(), page.getHeight()])).toEqual([
      [288, 432],
      [288, 432],
    ]);
    expect(provider.documentReads).toEqual([shipment(ids[0]!), shipment(ids[2]!)]);
    const letters = await postage.labels(actor, context, batch.attempt, "7x3", "test");
    const envelope = await PDFDocument.load((letters as { pdf: Uint8Array }).pdf);
    expect(envelope.getPages().map((page) => [page.getWidth(), page.getHeight()])).toEqual([[504, 216]]);
    expect(provider.charges).toHaveLength(3);
    const documents = (await postage.documents(actor, context, batch.attempt)) as PostageDocuments;
    expect(documents.sheets).toEqual([
      { size: "4x6", mode: "test", count: 2, testCount: 2, part: 1, firstPackage: 1, lastPackage: 3 },
      { size: "7x3", mode: "test", count: 1, testCount: 1, part: 1, firstPackage: 2, lastPackage: 2 },
    ]);
    expect(documents.packages.map((slip) => slip.labelSize)).toEqual(["4x6", "7x3", "4x6"]);
  });

  it("keeps test and production labels separate even when they share a size", async () => {
    const { accept, postage, provider, ledger, buyAll } = setup({ concurrency: 1 });
    const ids = [
      await accept("parcel"),
      await accept("parcel", { shipTo: { ...fixture.shipTo, line1: "9 Other St" } }),
    ];
    const { batch } = await buyAll(ids);
    for (const row of ledger.at(ids[1]!)) ledger.rows.set(row.operation_id, { ...row, provider_mode: "production" });
    const documents = (await postage.documents(actor, context, batch.attempt)) as PostageDocuments;
    expect(documents.sheets).toEqual([
      { size: "4x6", mode: "production", count: 1, testCount: 0, part: 1, firstPackage: 2, lastPackage: 2 },
      { size: "4x6", mode: "test", count: 1, testCount: 1, part: 1, firstPackage: 1, lastPackage: 1 },
    ]);
    const production = await postage.labels(actor, context, batch.attempt, "4x6", "production");
    expect(production).toMatchObject({ count: 1 });
    const test = await postage.labels(actor, context, batch.attempt, "4x6", "test");
    expect(test).toMatchObject({ count: 1 });
    expect(provider.documentReads).toEqual(["shp_2", "shp_1"]);
  });

  it("refuses a sheet missing any label, and says when a size has none", async () => {
    const { accept, postage, provider, buyAll } = setup();
    const { batch } = await buyAll([await accept("letter")]);
    expect(await postage.labels(actor, context, batch.attempt, "4x6", "test")).toEqual({ error: "no_labels" });
    provider.setDocumentsDown(true);
    expect(await postage.labels(actor, context, batch.attempt, "7x3", "test")).toEqual({ error: "labels_unavailable" });
    provider.setDocumentsDown(false);
    expect(await postage.labels(actor, context, batch.attempt, "7x3", "test")).toMatchObject({ count: 1 });
    expect(await postage.labels(actor, context, randomUUID(), "7x3", "test")).toBeNull();
    expect(
      await postage.labels({ ...actor, accountId: "acct_other" }, context, batch.attempt, "7x3", "test"),
    ).toBeNull();
  });

  it("refuses a sheet with a damaged label image, and makes it once the label is whole", async () => {
    const { accept, postage, provider, buyAll } = setup();
    const { batch } = await buyAll([await accept("parcel")]);
    // A one-pixel PNG without its last chunk.
    const cut = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
      (char) => char.charCodeAt(0),
    ).slice(0, -12);
    vi.mocked(provider.provider.readLabelDocument!).mockResolvedValueOnce({ contentType: "image/png", bytes: cut });
    const app = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", actor);
        c.set("context", context as never);
        await next();
      })
      .route("/p", createChannelPostageRoutes(postage));
    const sheet = () =>
      app.request("/p/labels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attempt: batch.attempt, size: "4x6", mode: "test" }),
      });
    const refused = await sheet();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({
      error: { code: "labels_unavailable", nextAction: expect.stringContaining("open each label") },
    });
    expect((await sheet()).status).toBe(200);
    expect(provider.charges).toHaveLength(1);
  });

  it("holds no more label bytes for a sheet than its budget, across every read", async () => {
    const one = labelPdf("shp_1").byteLength;
    const { accept, postage, provider, buyAll } = setup({ concurrency: 2, labelSheetBytes: one * 2 + one / 2 });
    const { batch } = await buyAll([await accept(), await accept(), await accept()]);
    expect(batch.boughtCount).toBe(3);
    expect(await postage.labels(actor, context, batch.attempt, "7x3", "test")).toEqual({ error: "labels_unavailable" });
    // The first read may use the whole budget; the second waits for it, then gets what it left.
    const allowances = vi.mocked(provider.provider.readLabelDocument!).mock.calls.map(([request]) => request.maxBytes);
    expect(allowances).toEqual([one * 2 + one / 2, one + one / 2, one / 2]);
  });

  it("refuses a sheet with a label document that has no page, or with too many pages", async () => {
    const empty = await (await PDFDocument.create()).save({ addDefaultPage: false });
    const label = { contentType: "application/pdf" as const, bytes: labelPdf("shp_1") };
    await expect(labelSheet("4x6", [label, { contentType: "application/pdf", bytes: empty }])).rejects.toThrow(
      /no page/,
    );
    await expect(labelSheet("4x6", [label, label, label], 2)).rejects.toThrow(/too many pages/);
    await expect(labelSheet("4x6", [label, label], 2)).resolves.toBeInstanceOf(Uint8Array);
  });

  it("lays a label on its sheet's page whatever its shape, an image or a PDF", async () => {
    const wide = await PDFDocument.create();
    wide.addPage([432, 288]).drawRectangle({ x: 10, y: 10, width: 400, height: 260 });
    // A one-pixel PNG.
    const png = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
      (char) => char.charCodeAt(0),
    );
    const pdf = await labelSheet("4x6", [
      { contentType: "application/pdf", bytes: await wide.save() },
      { contentType: "image/png", bytes: png },
      { contentType: "application/pdf", bytes: labelPdf("shp_1") },
    ]);
    const sheet = await PDFDocument.load(pdf);
    expect(sheet.getPageCount()).toBe(3);
    expect(sheet.getPages().every((page) => page.getWidth() === 288 && page.getHeight() === 432)).toBe(true);
    await expect(
      labelSheet("4x6", [{ contentType: "application/pdf", bytes: new TextEncoder().encode("%PDF-broken") }]),
    ).rejects.toThrow();
  });

  it("takes weights and serves a label sheet through the routes", async () => {
    const { accept, postage } = setup();
    const id = await accept("parcel");
    const app = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", actor);
        c.set("context", context as never);
        await next();
      })
      .route("/p", createChannelPostageRoutes(postage));
    const post = (path: string, body: unknown) =>
      app.request("/p" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const weights of [
      { [id]: 0 },
      { [id]: 3.55 },
      { [id]: 1120.1 },
      { [id]: "4" },
      { [id]: null },
      { nope: 4 },
      [4],
    ])
      expect((await post("/preview", { recordIds: [id], weights })).status, JSON.stringify(weights)).toBe(400);
    const preview = (await (
      await post("/preview", { recordIds: [id], weights: { [id]: 1120 } })
    ).json()) as PostagePreview;
    expect(preview.packages[0]).toMatchObject({ weighed: true, weightOunces: 1120 });
    const bought = await post("/buy", {
      recordIds: [id],
      attempt: preview.attempt,
      digest: preview.digest,
      weights: { [id]: 1120 },
    });
    expect(await bought.json()).toMatchObject({ boughtCount: 1 });
    const sheet = await post("/labels", { attempt: preview.attempt, size: "4x6", mode: "test" });
    expect(sheet.status).toBe(200);
    expect(sheet.headers.get("content-type")).toBe("application/pdf");
    expect(sheet.headers.get("content-disposition")).toBe('inline; filename="labels-4x6-test.pdf"');
    expect(sheet.headers.get("cache-control")).toBe("private, no-store");
    expect((await PDFDocument.load(new Uint8Array(await sheet.arrayBuffer()))).getPageCount()).toBe(1);
    const none = await post("/labels", { attempt: preview.attempt, size: "7x3", mode: "test" });
    expect(none.status).toBe(404);
    expect(await none.json()).toMatchObject({ error: { code: "no_labels" } });
    expect((await post("/labels", { attempt: preview.attempt, size: "8x11", mode: "test" })).status).toBe(400);
    expect((await post("/labels", { attempt: randomUUID(), size: "4x6", mode: "test" })).status).toBe(404);
    expect((await post("/labels", { attempt: preview.attempt, size: "4x6", mode: "sandbox" })).status).toBe(400);
    expect((await post("/labels", { attempt: preview.attempt, size: "4x6" })).status).toBe(400);
  });
});

describe("label purchases no request of the seller's finished", () => {
  const minutes = 60_000;
  const hours = 60 * minutes;
  const nothing = { checked: 0, finished: 0, waiting: 0, failed: 0, problems: [] };

  /**
   * A wallet that records each charge it makes, and can fail, answer slowly, lose its answer after
   * charging, or say no hold was left.
   */
  function chargedWallet() {
    const money = wallet(100_000);
    const charges: LabelFundingHold[] = [];
    let asks = 0;
    let fails = (_hold: LabelFundingHold) => false;
    let gate: Promise<void> | undefined;
    let unheld = false;
    let lost = 0;
    const funding: ChannelLabelFunding = {
      ...money.funding,
      async settle(hold, label) {
        asks += 1;
        if (fails(hold)) throw new Error("wallet unavailable");
        await gate;
        if (!money.settled.has(hold.operationId)) {
          charges.push(hold);
          await money.funding.settle(hold, label);
          if (lost > 0) {
            lost -= 1;
            throw new Error("wallet answer lost");
          }
        }
        // As the wallet answers: to the request that charged, and to any that asks again.
        if (unheld) return "unheld";
      },
    };
    return {
      ...money,
      funding,
      charges,
      asks: () => asks,
      failWhen: (next: (hold: LabelFundingHold) => boolean) => void (fails = next),
      endHolds: () => void (unheld = true),
      /** The next charge is made, and its answer never arrives. */
      loseAnswer: () => void (lost += 1),
      /** Makes the wallet wait before it answers, until the returned function is called. */
      wait() {
        let open!: () => void;
        gate = new Promise<void>((resolve) => (open = resolve));
        return open;
      },
    };
  }

  /** A label the carrier sold whose request failed before charging it: bought, and left that way. */
  async function boughtUncharged(test: ReturnType<typeof setup>, money: ReturnType<typeof chargedWallet>) {
    const id = await test.accept();
    const confirmed = await test.confirm([id]);
    money.failWhen(() => true);
    await expect(test.postage.buy(actor, context, confirmed.input)).rejects.toThrow("wallet unavailable");
    money.failWhen(() => false);
    expect(test.ledger.at(id)).toMatchObject([{ status: "provider-succeeded" }]);
    return { id, ...confirmed, operationId: test.ledger.at(id)[0]!.operation_id };
  }

  it("charges a bought label once, as the seller who confirmed it, when no request came back", async () => {
    const money = chargedWallet();
    const test = setup({ funding: money.funding });
    const { postage, provider, ledger, advance } = test;
    const { id, input, operationId } = await boughtUncharged(test, money);

    // Its own request may still be finishing it.
    advance(4 * minutes);
    expect(await postage.settlePurchases()).toEqual(nothing);
    advance(2 * minutes);
    expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
    expect(ledger.at(id)).toMatchObject([{ status: "effect-applied", completed_at: "2026-12-14T12:00:00.000Z" }]);
    expect(money.charges).toEqual([
      {
        context,
        sellerAccountId: seller,
        operationId,
        recordId: id,
        orderReferences: ["order-1"],
        amountCents: 73,
        currency: "USD",
      },
    ]);

    // Nothing is left for the next pass, or for the seller when they do come back.
    advance(10 * minutes);
    expect(await postage.settlePurchases()).toEqual(nothing);
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 1, done: true });
    expect(money.charges).toHaveLength(1);
    expect(provider.buys).toEqual(["shp_1"]);
    expect(provider.charges).toEqual([id]);
    expect(provider.provider.retrieveUspsShipment).not.toHaveBeenCalled();
  });

  it("charges once when the seller comes back while the pass is finishing their purchase", async () => {
    const money = chargedWallet();
    const test = setup({ funding: money.funding });
    const { postage, ledger, advance, check } = test;
    const { id, input, preview } = await boughtUncharged(test, money);
    advance(6 * minutes);
    const answer = money.wait();
    const asked = money.asks();
    const pass = postage.settlePurchases();
    await vi.waitFor(() => expect(money.asks()).toBe(asked + 1));

    // The pass holds the purchase: the seller's requests charge nothing and wait for it.
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 0 });
    expect((await check(preview.attempt, id)).boughtCount).toBe(0);
    expect(money.asks()).toBe(asked + 1);
    expect(money.charges).toEqual([]);
    answer();
    expect(await pass).toEqual({ ...nothing, checked: 1, finished: 1 });
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 1, done: true });
    expect(money.charges).toHaveLength(1);
    expect(ledger.at(id)).toMatchObject([{ status: "effect-applied" }]);
  });

  it("finishes a purchase once when two passes run together", async () => {
    const money = chargedWallet();
    const test = setup({ funding: money.funding });
    await boughtUncharged(test, money);
    test.advance(6 * minutes);
    const passes = await Promise.all([test.postage.settlePurchases(), test.postage.settlePurchases()]);
    expect(passes.map((pass) => pass.finished).sort()).toEqual([0, 1]);
    expect(passes.map((pass) => pass.waiting).sort()).toEqual([0, 1]);
    expect(money.charges).toHaveLength(1);
  });

  it("still charges a label whose hold ended first, and names it", async () => {
    const money = chargedWallet();
    const test = setup({ funding: money.funding });
    const { id, operationId } = await boughtUncharged(test, money);
    test.advance(25 * hours);
    money.endHolds();
    expect(await test.postage.settlePurchases()).toEqual({
      ...nothing,
      checked: 1,
      finished: 1,
      problems: [
        {
          operationId,
          sellerAccountId: seller,
          recordId: id,
          status: "provider-succeeded",
          since: "2026-12-14T12:00:00.000Z",
          problem: "charged-after-hold-ended",
        },
      ],
    });
    expect(money.charges).toHaveLength(1);
    expect(test.ledger.at(id)).toMatchObject([{ status: "effect-applied" }]);
  });

  it("names a label charged after its hold ended on the pass that closes it, when the charging pass stopped", async () => {
    const money = chargedWallet();
    const test = setup({ funding: money.funding });
    const { id } = await boughtUncharged(test, money);
    test.advance(25 * hours);
    money.endHolds();
    // The charge is made, and the pass stops before it hears so or closes the purchase.
    money.loseAnswer();
    expect(await test.postage.settlePurchases()).toMatchObject({
      checked: 1,
      finished: 0,
      failed: 1,
      problems: [{ recordId: id, problem: "error" }],
    });
    expect(money.charges).toHaveLength(1);
    expect(test.ledger.at(id)).toMatchObject([{ status: "provider-succeeded", claim_token: null }]);

    test.advance(7 * hours);
    expect(await test.postage.settlePurchases()).toMatchObject({
      checked: 1,
      finished: 1,
      failed: 0,
      problems: [{ recordId: id, problem: "charged-after-hold-ended" }],
    });
    expect(money.charges).toHaveLength(1);
    expect(test.ledger.at(id)).toMatchObject([{ status: "effect-applied" }]);
  });

  it("does not charge a label the carrier refunded, and closes its purchase as not bought", async () => {
    const money = chargedWallet();
    const { accept, postage, provider, ledger, buyAll, advance } = setup({ funding: money.funding });
    const id = await accept("parcel");
    provider.setBehavior(() => "lost");
    await buyAll([id]);
    expect(ledger.at(id)).toMatchObject([{ status: "ambiguous" }]);
    provider.setStandingRefund("refunded");
    advance(6 * minutes);

    expect(await postage.settlePurchases()).toEqual({
      ...nothing,
      checked: 1,
      finished: 1,
      problems: [expect.objectContaining({ recordId: id, status: "ambiguous", problem: "label-refunded" })],
    });
    expect(ledger.at(id)).toMatchObject([{ status: "failed-safe", closed_reason: "label-refunded-at-provider" }]);
    expect(money.charges).toEqual([]);
    expect(money.released.size).toBe(1);
    expect(provider.buys).toEqual(["shp_1"]);
    advance(10 * minutes);
    expect(await postage.settlePurchases()).toEqual(nothing);
  });

  it("charges nothing while the carrier decides a refund, and charges once when it refuses", async () => {
    const money = chargedWallet();
    const { accept, postage, provider, ledger, buyAll, check, advance } = setup({ funding: money.funding });
    const id = await accept("parcel");
    provider.setBehavior(() => "lost");
    const { preview } = await buyAll([id]);
    provider.setStandingRefund("submitted");
    advance(6 * minutes);

    expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, waiting: 1 });
    expect(ledger.at(id)).toMatchObject([{ status: "ambiguous", claim_token: null }]);
    // The seller's own Check waits as well: it neither charges nor buys the shipment again.
    expect((await check(preview.attempt, id)).packages[0]!.state).toBe("checking");
    expect(money.charges).toEqual([]);
    expect(money.released.size).toBe(0);
    expect(provider.buys).toEqual(["shp_1"]);

    // After a day it is named each time it is asked about.
    advance(24 * hours);
    expect(await postage.settlePurchases()).toEqual({
      ...nothing,
      checked: 1,
      waiting: 1,
      problems: [expect.objectContaining({ recordId: id, status: "ambiguous", problem: "refund-undecided" })],
    });
    expect(money.charges).toEqual([]);

    // The carrier will not take the label back, so it stands and is paid for.
    provider.setStandingRefund("rejected");
    advance(7 * hours);
    expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
    expect(ledger.at(id)).toMatchObject([{ status: "effect-applied" }]);
    expect(ledger.at(id)[0]!.provider_result_json).not.toHaveProperty("refund");
    expect(money.charges).toMatchObject([{ recordId: id, amountCents: 999 }]);
    expect(provider.buys).toEqual(["shp_1"]);
  });

  it("closes a refunded label as not bought on the seller's own Check, without charging or buying", async () => {
    const money = chargedWallet();
    const { accept, provider, ledger, buyAll, check } = setup({ funding: money.funding });
    const id = await accept("parcel");
    provider.setBehavior(() => "lost");
    const { preview } = await buyAll([id]);
    provider.setStandingRefund("refunded");

    expect((await check(preview.attempt, id)).packages[0]).toMatchObject({
      state: "not-bought",
      reason: "not-purchased",
    });
    expect(ledger.at(id)).toMatchObject([{ status: "failed-safe", closed_reason: "label-refunded-at-provider" }]);
    expect(money.charges).toEqual([]);
    expect(money.released.size).toBe(1);
    expect(provider.buys).toEqual(["shp_1"]);
  });

  describe("a label sold without the insurance asked for", () => {
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    /** Real labels, a wallet that records each charge, and a carrier that insures nothing. */
    const uninsured = () => {
      const money = chargedWallet();
      const release = vi.fn(money.funding.release);
      const test = setup({
        funding: { ...money.funding, release },
        mode: "production",
        liveShipments: true,
        combine: true,
      });
      test.provider.setInsures(false);
      return { ...test, money, release };
    };
    const closed = { status: "failed-safe", closed_reason: "label-uninsured", provider_label_id: "pl_shp_1" };
    /** What every one of them comes to: nothing charged, its hold back once and its refund asked for once. */
    const givenBack = ({ money, provider }: ReturnType<typeof uninsured>) => {
      expect(money.charges).toEqual([]);
      expect(money.released.size).toBe(1);
      expect(money.available()).toBe(100_000);
      expect(money.refunded.size).toBe(0);
      expect(provider.buys).toHaveLength(1);
      expect(provider.refundAsks).toEqual(["shp_1"]);
    };

    it("is given back as it is bought: nothing is charged and the order can have another", async () => {
      const test = uninsured();
      const { accept, buyAll, ledger, postage, provider } = test;
      const id = await accept("parcel");
      const { preview, batch } = await buyAll([id]);
      expect(batch.packages[0]).toMatchObject({
        state: "not-bought",
        reason: "uninsured",
        message:
          "Order order-1's label came without the insurance you reviewed, so we gave it back. You were not charged.",
        nextAction: "Review again to buy a new label.",
      });
      expect(batch.packages[0]).not.toHaveProperty("labelUrl");
      expect(batch.packages[0]).not.toHaveProperty("void");
      expect(ledger.at(id)).toMatchObject([closed, { operation_kind: "void-label", status: "effect-applied" }]);
      givenBack(test);
      // Whoever watches the postage account is told which label it was, and nothing about the buyer.
      expect(warn.mock.calls).toEqual([
        [
          "A label was sold without the insurance asked for.",
          { recordId: id, operationId: ledger.at(id)[0]!.operation_id, providerShipmentId: "shp_1" },
        ],
      ]);
      // It is no label of the seller's, so there is nothing of it to print or to void.
      expect(await postage.documents(actor, context, preview.attempt)).toMatchObject({ labelCount: 0 });
      expect(await postage.void(actor, context, preview.attempt, id)).toEqual({ error: "not_voidable" });

      provider.setInsures(true);
      expect((await buyAll([id])).batch).toMatchObject({ boughtCount: 1 });
      expect(test.money.charges).toMatchObject([{ recordId: id, amountCents: 999 }]);
    });

    it.each(["check", "pass"] as const)("is given back when a %s finds it after a lost answer", async (finder) => {
      const test = uninsured();
      const { accept, buyAll, ledger, postage, provider, advance, check } = test;
      const id = await accept("parcel");
      provider.setBehavior(() => "lost");
      const { preview } = await buyAll([id]);
      expect(ledger.at(id)).toMatchObject([{ status: "ambiguous" }]);
      advance(6 * minutes);
      if (finder === "check")
        expect((await check(preview.attempt, id)).packages[0]).toMatchObject({
          state: "not-bought",
          reason: "uninsured",
        });
      else expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
      expect(ledger.at(id)).toMatchObject([closed, { operation_kind: "void-label", status: "effect-applied" }]);
      givenBack(test);
      expect(warn).toHaveBeenCalledTimes(1);
      advance(10 * minutes);
      expect(await postage.settlePurchases()).toEqual(nothing);
    });

    it("is given back when the seller's Check is what buys it", async () => {
      const test = uninsured();
      const { accept, buyAll, ledger, provider, check } = test;
      const id = await accept("parcel");
      provider.setBehavior(() => "dropped");
      const { preview } = await buyAll([id]);
      provider.setBehavior(() => "buy");
      expect((await check(preview.attempt, id)).packages[0]).toMatchObject({
        state: "not-bought",
        reason: "uninsured",
      });
      expect(ledger.at(id)).toMatchObject([closed, { operation_kind: "void-label", status: "effect-applied" }]);
      expect(test.money.charges).toEqual([]);
      expect(test.money.released.size).toBe(1);
      expect(provider.charges).toEqual([id]);
      expect(provider.refundAsks).toEqual(["shp_1"]);
    });

    it("gives its hold back once when two passes and the seller find it together", async () => {
      const test = uninsured();
      const { accept, buyAll, postage, provider, advance, check } = test;
      const id = await accept("parcel");
      provider.setBehavior(() => "lost");
      const { preview } = await buyAll([id]);
      advance(6 * minutes);
      await Promise.all([postage.settlePurchases(), postage.settlePurchases(), check(preview.attempt, id)]);
      givenBack(test);
      expect(test.release).toHaveBeenCalledTimes(1);
    });

    it("finishes closing after the wallet did not answer, without buying, charging or refunding again", async () => {
      const test = uninsured();
      const { accept, buyAll, ledger, postage, advance } = test;
      const id = await accept("parcel");
      test.release.mockRejectedValueOnce(new Error("wallet unavailable"));
      const { batch } = await buyAll([id]);
      // Its money is not back yet, so it is not said to be closed.
      expect(batch.packages[0]).toMatchObject({ state: "buying" });
      expect(ledger.at(id)).toMatchObject([
        { status: "reserved", closed_reason: "label-uninsured", claim_token: null },
        { operation_kind: "void-label", status: "effect-applied" },
      ]);
      advance(6 * minutes);
      expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
      expect(ledger.at(id)[0]).toMatchObject(closed);
      givenBack(test);
    });

    it("stays uncharged while the carrier decides its refund, and when it refuses", async () => {
      const test = uninsured();
      const { accept, buyAll, ledger, postage, provider } = test;
      const id = await accept("parcel");
      provider.setRefund("unanswered");
      const { batch } = await buyAll([id]);
      expect(batch.packages[0]).toMatchObject({ state: "not-bought", reason: "uninsured" });
      expect(ledger.at(id)).toMatchObject([closed, { status: "reserved" }]);
      provider.setRefund("submitted");
      expect(await postage.settleVoids()).toEqual({ checked: 1, failed: 0 });
      expect(ledger.at(id)).toMatchObject([closed, { status: "provider-succeeded" }]);
      provider.setRefund("rejected");
      expect(await postage.settleVoids()).toEqual({ checked: 1, failed: 0 });
      // The platform bears it: the seller was never charged.
      expect(ledger.at(id)).toMatchObject([
        closed,
        { status: "failed-safe", closed_reason: "provider-refund-rejected" },
      ]);
      expect(await postage.settleVoids()).toEqual({ checked: 0, failed: 0 });
      expect(test.money.charges).toEqual([]);
      expect(test.money.available()).toBe(100_000);
    });

    it.each([
      ["refunded", "label-refunded-at-provider"],
      ["submitted", "label-uninsured"],
      ["rejected", "label-uninsured"],
    ] as const)("is never charged when its refund already stands as %s", async (standing, closedReason) => {
      const { accept, buyAll, ledger, postage, provider, advance, money } = uninsured();
      const id = await accept("parcel");
      provider.setBehavior(() => "lost");
      await buyAll([id]);
      provider.setStandingRefund(standing);
      provider.setRefund(standing);
      advance(6 * minutes);
      expect(await postage.settlePurchases()).toMatchObject({ checked: 1, finished: 1, failed: 0 });
      expect(ledger.at(id)[0]).toMatchObject({ status: "failed-safe", closed_reason: closedReason });
      expect(money.charges).toEqual([]);
      expect(money.released.size).toBe(1);
    });

    it("lets every order of a combined package have another label", async () => {
      const test = uninsured();
      const { accept, buyAll, ledger, provider } = test;
      const lead = await accept("parcel");
      const other = await accept("parcel");
      const { batch } = await buyAll([lead, other]);
      expect(batch.packages).toMatchObject([{ state: "not-bought", reason: "uninsured" }]);
      expect(ledger.at(other)).toMatchObject([{ status: "failed-safe", closed_reason: "combined-package-not-bought" }]);
      givenBack(test);
      provider.setInsures(true);
      expect((await buyAll([lead, other])).batch).toMatchObject({ boughtCount: 1 });
      expect(test.money.charges).toHaveLength(1);
    });

    it("charges a label nobody asked to insure", async () => {
      const { accept, buyAll, money } = uninsured();
      expect((await buyAll([await accept()])).batch).toMatchObject({ boughtCount: 1 });
      expect(money.charges).toMatchObject([{ amountCents: 73 }]);
    });
  });

  it("records and charges a label the carrier sold when its answer was lost, without buying", async () => {
    const money = chargedWallet();
    const { accept, postage, provider, ledger, buyAll, advance } = setup({ funding: money.funding });
    const id = await accept("parcel");
    provider.setBehavior(() => "lost");
    await buyAll([id]);
    expect(ledger.at(id)).toMatchObject([{ status: "ambiguous" }]);
    advance(6 * minutes);

    // The carrier cannot be asked: the purchase is left as it is and named.
    provider.setRetrieveDown(true);
    expect(await postage.settlePurchases()).toEqual({
      ...nothing,
      checked: 1,
      failed: 1,
      problems: [
        expect.objectContaining({
          recordId: id,
          status: "ambiguous",
          problem: "error",
          detail: "postage_provider_error",
        }),
      ],
    });
    expect(ledger.at(id)).toMatchObject([{ status: "ambiguous", claim_token: null }]);
    expect(await postage.settlePurchases()).toEqual(nothing);

    provider.setRetrieveDown(false);
    advance(6 * minutes);
    expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
    expect(ledger.at(id)).toMatchObject([
      { status: "effect-applied", provider_shipment_id: "shp_1", tracking_identifier: expect.stringMatching(/^9400/) },
    ]);
    expect(money.charges).toMatchObject([{ recordId: id, amountCents: 999, context }]);
    expect(provider.buys).toEqual(["shp_1"]);
    expect(provider.charges).toEqual([id]);
  });

  it("never buys a label whose first request did not reach the carrier, and names it after a day", async () => {
    const money = chargedWallet();
    const { accept, postage, provider, ledger, buyAll, check, advance } = setup({ funding: money.funding });
    const id = await accept();
    provider.setBehavior(() => "dropped");
    const { preview } = await buyAll([id]);
    // Buying would work now, and the seller's Check would buy. The pass only asks.
    provider.setBehavior(() => "buy");
    advance(6 * minutes);
    expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, waiting: 1 });
    expect(await postage.settlePurchases()).toEqual(nothing);
    expect(ledger.at(id)).toMatchObject([{ status: "ambiguous", claim_token: null }]);

    advance(24 * hours);
    const named = { ...nothing, checked: 1, waiting: 1, problems: [expect.objectContaining({ recordId: id })] };
    expect(await postage.settlePurchases()).toEqual(named);
    expect((await postage.settlePurchases()).problems).toEqual([]);
    // From its second day it is asked about, and named, every six hours.
    advance(5 * hours);
    expect(await postage.settlePurchases()).toEqual(nothing);
    advance(2 * hours);
    const again = await postage.settlePurchases();
    expect(again).toEqual(named);
    expect(again.problems[0]).toMatchObject({ status: "ambiguous", problem: "outcome-unknown" });
    expect(provider.buys).toEqual(["shp_1"]);
    expect(provider.charges).toEqual([]);
    expect(money.charges).toEqual([]);
    expect(money.released.size).toBe(0);

    // It is still the seller's to settle.
    expect((await check(preview.attempt, id)).packages[0]!.state).toBe("bought");
    expect(money.charges).toHaveLength(1);
  });

  it("follows a purchase whose request stopped while the carrier was still buying", async () => {
    const money = chargedWallet();
    const { accept, postage, provider, ledger, confirm, advance } = setup({ funding: money.funding });
    const id = await accept("parcel");
    let sell!: (outcome: "buy") => void;
    provider.setBehavior(() => new Promise<"buy">((resolve) => (sell = resolve)));
    const { input } = await confirm([id]);
    const stopped = postage.buy(actor, context, input);
    await vi.waitFor(() => expect(provider.buys).toEqual(["shp_1"]));
    expect(ledger.at(id)).toMatchObject([{ status: "invoking" }]);

    // Its request may only be slow: it is left alone until well after its claim lapsed.
    advance(5 * minutes);
    expect(await postage.settlePurchases()).toEqual(nothing);
    advance(2 * minutes);
    expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, waiting: 1 });
    expect(ledger.at(id)).toMatchObject([{ status: "ambiguous", claim_token: null }]);

    // The carrier sells it after all. The request that asked can no longer record it.
    sell("buy");
    await stopped;
    expect(ledger.at(id)).toMatchObject([{ status: "ambiguous" }]);
    expect(money.charges).toEqual([]);
    advance(6 * minutes);
    expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
    expect(ledger.at(id)).toMatchObject([{ status: "effect-applied" }]);
    expect(money.charges).toHaveLength(1);
    expect(provider.buys).toEqual(["shp_1"]);
    expect(provider.charges).toEqual([id]);
  });

  it("follows a fixed number each time, the longest untouched first, past one it cannot finish", async () => {
    const money = chargedWallet();
    const test = setup({ funding: money.funding });
    const { postage, ledger, advance } = test;
    const ids: string[] = [];
    for (let index = 0; index < 60; index++) ids.push(await test.accept());
    for (const group of [ids.slice(0, 30), ids.slice(30)])
      expect((await test.buyAll(group)).batch).toMatchObject({ boughtCount: 30 });
    // Every one was bought and none was charged: each was last touched a second after the one before.
    money.settled.clear();
    money.charges.length = 0;
    const operationIds = ids.map((id, index) => {
      const row = ledger.at(id)[0]!;
      ledger.rows.set(row.operation_id, {
        ...row,
        status: "provider-succeeded",
        completed_at: null,
        claim_token: null,
        claim_expires_at: null,
        updated_at: new Date(Date.parse(row.created_at) + index * 1000).toISOString(),
      });
      return row.operation_id;
    });
    advance(10 * minutes);
    money.failWhen((hold) => hold.operationId === operationIds[2]);

    const first = await postage.settlePurchases();
    expect(first).toEqual({
      ...nothing,
      checked: 50,
      finished: 49,
      failed: 1,
      problems: [expect.objectContaining({ operationId: operationIds[2], problem: "error", detail: "Error" })],
    });
    expect(money.charges.map((hold) => hold.operationId).sort()).toEqual(
      operationIds.filter((_, index) => index < 50 && index !== 2).sort(),
    );
    expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 10, finished: 10 });
    expect(await postage.settlePurchases()).toEqual(nothing);

    // The one it could not charge is tried again on a later pass.
    money.failWhen(() => false);
    advance(6 * minutes);
    expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
    expect(money.charges).toHaveLength(60);
    expect(new Set(money.charges.map((hold) => hold.operationId)).size).toBe(60);
    expect(test.provider.charges).toHaveLength(60);
  });

  it("leaves voids, shipments' purchases, another mode's and unreadable ones alone, and charges no one else", async () => {
    const money = chargedWallet();
    const test = setup({ funding: money.funding });
    const { postage, provider, ledger, advance } = test;
    const { id, operationId } = await boughtUncharged(test, money);
    const row = ledger.at(id)[0]!;
    const asked = money.asks();
    for (const other of [
      { operation_id: "pop_void", operation_kind: "void-label" },
      { operation_id: "pop_live", provider_mode: "production" },
      { operation_id: "pop_shipment", subject_kind: "shipment" },
      // Not the seller who confirmed this purchase's batch: it is never charged to them.
      { operation_id: "pop_other", seller_account_id: "acct_other" },
    ] as const)
      ledger.rows.set(other.operation_id, { ...row, claim_token: null, claim_expires_at: null, ...other });
    // Its confirmation cannot be found from what it recorded.
    ledger.rows.set(operationId, { ...row, claim_token: null, claim_expires_at: null, request_json: {} });
    advance(6 * minutes);

    const pass = await postage.settlePurchases();
    expect(pass).toMatchObject({ checked: 2, finished: 0, waiting: 0, failed: 2 });
    expect(pass.problems.map(({ operationId: named, problem }) => [named, problem]).sort()).toEqual([
      [operationId, "confirmation-unreadable"],
      ["pop_other", "confirmation-unreadable"],
    ]);
    expect([...ledger.rows.values()].map((left) => [left.status, left.claim_token])).toEqual(
      Array.from({ length: 5 }, () => ["provider-succeeded", null]),
    );
    expect(money.asks()).toBe(asked);
    expect(provider.buys).toEqual(["shp_1"]);
    expect(provider.provider.retrieveUspsShipment).not.toHaveBeenCalled();
  });

  /** How the seller packs when they review, and what they save before the pass comes. */
  const packed: ChannelShippingPreferences = {
    maxLetterCards: 20,
    envelopeWeightOunces: 0.6,
    parcelPackingWeightOunces: 3,
    expeditedService: "GroundAdvantage",
  };
  const savedLater: ChannelShippingPreferences = {
    maxLetterCards: 1,
    envelopeWeightOunces: 2,
    parcelPackingWeightOunces: 9,
    expeditedService: "Priority",
  };
  /** What a package was reviewed as, and the label that must be recorded and charged for it. */
  const reviewed = [
    {
      name: "a letter the seller weighed and sends Priority",
      quantity: 2,
      preferences: packed,
      service: "Priority",
      ounces: 5,
      label: { service: "Priority", cents: 1045, ounces: 5, tracking: expect.stringMatching(/^9400/) },
    },
    {
      name: "a parcel the seller sends as a letter",
      quantity: 24,
      preferences: packed,
      service: "First",
      label: { service: "First", cents: 73, ounces: 3.01, tracking: null },
    },
    {
      name: "a letter only the seller's own card limit allows",
      quantity: 20,
      preferences: packed,
      label: { service: "First", cents: 73, ounces: 2.6, tracking: null },
    },
    {
      name: "a parcel confirmed before a seller could save or choose anything",
      quantity: 9,
      label: { service: "GroundAdvantage", cents: 499, ounces: 2.9, tracking: expect.stringMatching(/^9400/) },
    },
  ] as const;

  describe.each(["was never charged", "lost its answer", "was answered late"] as const)(
    "a purchase that %s",
    (left) => {
      it.each(reviewed)("is charged once as reviewed for $name", async (pkg) => {
        const money = chargedWallet();
        const test = setup({ funding: money.funding, combine: true });
        const { accept, postage, provider, ledger, resolvers, prefer, moved, advance } = test;
        const id = await accept("letter", { quantity: pkg.quantity });
        prefer("preferences" in pkg ? pkg.preferences : undefined);
        const services = "service" in pkg ? { [id]: pkg.service } : {};
        const weights = "ounces" in pkg ? { [id]: pkg.ounces } : {};
        const preview = (await postage.preview(
          actor,
          context,
          [id],
          [],
          weights,
          undefined,
          services,
        )) as PostagePreview;
        const { service, cents, ounces, tracking } = pkg.label;
        expect(preview.packages).toMatchObject([{ service, amountCents: cents, weightOunces: ounces }]);
        const input = { recordIds: [id], attempt: preview.attempt, digest: preview.digest, services, weights };

        // The seller's request stops, and they change how they pack and where they ship from.
        let sell!: (outcome: "buy") => void;
        if (left === "was never charged") money.failWhen(() => true);
        else if (left === "lost its answer") provider.setBehavior(() => "lost");
        else provider.setBehavior(() => new Promise<"buy">((resolve) => (sell = resolve)));
        const request = Promise.resolve(postage.buy(actor, context, input)).catch(() => {});
        if (left === "was answered late") await vi.waitFor(() => expect(provider.buys).toEqual(["shp_1"]));
        else await request;
        money.failWhen(() => false);
        prefer(savedLater);
        moved.add("loc_1");
        for (const read of [
          resolvers.postagePolicyResolver,
          resolvers.productMeasureResolver,
          resolvers.storageLocationShipFromResolver,
        ])
          read.mockClear().mockRejectedValue(new Error("down"));
        if (left === "was answered late") {
          advance(7 * minutes);
          expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, waiting: 1 });
          sell("buy");
          await request;
        }
        expect(money.charges).toEqual([]);

        advance(6 * minutes);
        expect(await postage.settlePurchases()).toEqual({ ...nothing, checked: 1, finished: 1 });
        advance(6 * minutes);
        expect(await postage.settlePurchases()).toEqual(nothing);

        // One shipment was made and bought, exactly as reviewed, and charged at its price.
        expect(vi.mocked(provider.provider.createUspsShipment!).mock.calls).toMatchObject([
          [{ serviceLevel: service, package: { weightOunces: ounces }, sender: { street1: "2 Test St" } }],
        ]);
        expect(provider.buys).toEqual(["shp_1"]);
        expect(provider.charges).toEqual([id]);
        expect(money.charges).toMatchObject([{ recordId: id, amountCents: cents, currency: "USD", context }]);
        expect([...money.settled.values()]).toEqual([cents]);
        expect(ledger.at(id)).toMatchObject([
          {
            status: "effect-applied",
            tracking_identifier: tracking,
            request_json: { serviceLevel: service, amountCents: cents },
            provider_result_json: { serviceLevel: service, postageAmountCents: cents },
          },
        ]);
        // It needed none of what plans a package now, so nothing changed since could change it.
        expect(resolvers.postagePolicyResolver).not.toHaveBeenCalled();
        expect(resolvers.productMeasureResolver).not.toHaveBeenCalled();
        expect(resolvers.storageLocationShipFromResolver).not.toHaveBeenCalled();

        // The seller who comes back reads what they chose, and pays nothing more.
        const batch = (await postage.buy(actor, context, input)) as PostageBatch;
        expect(batch).toMatchObject({ boughtCount: 1, paidCents: cents, done: true });
        expect(batch.packages).toMatchObject([{ service, amountCents: cents, weightOunces: ounces, state: "bought" }]);
        expect(batch.packages[0]!.chosen).toBe("service" in pkg ? true : undefined);
        expect(batch.preferences).toEqual("preferences" in pkg ? pkg.preferences : undefined);
        expect(money.charges).toHaveLength(1);
        expect(provider.buys).toEqual(["shp_1"]);
      });
    },
  );
});

/** What a seller saved for how their channel orders ship. */
const preferred: ChannelShippingPreferences = {
  maxLetterCards: 20,
  envelopeWeightOunces: 0.6,
  parcelPackingWeightOunces: 3,
  expeditedService: "GroundAdvantage",
};

describe("a ship-to address the seller corrects", () => {
  const fixed = {
    name: "Synthetic Recipient",
    line1: "12 Corrected Ave",
    city: "Chicago",
    state: "IL",
    postalCode: "60601",
    country: "US",
  } as const;
  type Fixed = {
    name: string;
    line1: string;
    line2?: string;
    city: string;
    state: string;
    postalCode: string;
    country: "US";
  };
  /**
   * A change as the page sends it. `basis` names the marketplace address the page showed: the
   * order's first one unless the test read the page again.
   */
  const change = (
    recordId: string,
    revision: number,
    shipTo: Fixed | null = fixed,
    basis = shipToBasis(fixture.shipTo),
  ) => ({ recordId, attempt: randomUUID(), revision, shipTo, basis });
  const moved = { ...fixture.shipTo, line1: "30 Moved Rd" };
  /** Corrects an order's address the way the seller's page does, from the address first shown. */
  const correct = async ({ postage }: Pick<ReturnType<typeof setup>, "postage">, recordId: string) =>
    expect(await postage.correctShipTo(actor, context, change(recordId, 0))).toMatchObject({ state: "corrected" });
  /** The page as the seller has it open. */
  const page = async (postage: ReturnType<typeof setup>["postage"], recordId: string) => {
    const view = await postage.shipTo(actor, recordId);
    if ("error" in view) throw new Error(view.error);
    return view;
  };
  /** A marketplace whose address for an order is read again each time, as the seller's read gives it. */
  const marketplace = () => {
    let address: ChannelOrderFulfillmentAcceptedPayload["shipTo"] = fixture.shipTo;
    const shipTo = vi.fn<ChannelAddressPort["channelShipToResolver"]>(async (_seller, orders) =>
      orders.map(() => address),
    );
    // The seller's read of the order was received a month before these tests' clock.
    let receivedAt = "2026-11-14T12:00:00.000Z";
    const shipToKept = vi.fn<ChannelAddressPort["channelKeptShipToResolver"]>(async () =>
      address ? { shipTo: address, receivedAt } : null,
    );
    return {
      shipTo,
      shipToKept,
      /** Both reads, as the host gives them. */
      ports: { shipTo, shipToKept },
      /** A newer read of the order: another address, or the same one received later. */
      set: (next: ChannelOrderFulfillmentAcceptedPayload["shipTo"], at = receivedAt) => {
        address = next;
        receivedAt = at;
      },
    };
  };
  /** An order whose address is read from the seller's latest read of it, never from its record. */
  const read = { shipTo: null } as const;
  const recipients = (provider: ReturnType<typeof fakeProvider>) =>
    vi.mocked(provider.provider.createUspsShipment!).mock.calls.map(([request]) => request.recipient);
  const waiting = async (
    { records, postage }: Pick<ReturnType<typeof setup>, "records" | "postage">,
    input: Parameters<ReturnType<typeof setup>["postage"]["buy"]>[2],
  ) => {
    // The confirmation reads the orders; the purchase then cannot, so its packages wait unreserved.
    const ready = records.getMockImplementation()!;
    records.mockImplementationOnce(ready).mockResolvedValueOnce(null);
    expect(await postage.buy(actor, context, input)).toMatchObject({ waitingCount: 1, boughtCount: 0 });
  };

  it("keeps the marketplace's address, records who changed it and when, and buys one label to the correction", async () => {
    const { accept, postage, provider, store, ledger, buyAll } = setup({ corrections: true });
    const id = await accept("letter", { shipTo: { ...fixture.shipTo, phone: "3125550100" } });
    const before = await postage.shipTo(actor, id);
    expect(before).toMatchObject({
      externalOrderReference: "order-1",
      state: "marketplace",
      marketplace: { name: "Synthetic Recipient", line1: "1 Test St" },
      revision: 0,
      canCorrect: true,
    });
    expect(before).not.toHaveProperty("correction");

    const sent = change(id, 0);
    expect(await postage.correctShipTo(actor, context, sent)).toMatchObject({
      state: "corrected",
      // The original stays as the marketplace gave it.
      marketplace: { line1: "1 Test St" },
      correction: {
        shipTo: { line1: "12 Corrected Ave", city: "Chicago" },
        correctedByUserId: actor.userId,
        correctedAt: "2026-12-14T12:00:00.000Z",
      },
      revision: 1,
      canCorrect: true,
    });
    // A buyer's phone number is never shown or kept with a correction.
    expect(JSON.stringify(await postage.shipTo(actor, id))).not.toContain("3125550100");

    const { preview, batch } = await buyAll([id]);
    expect(preview.packages[0]!.orders).toEqual([
      { recordId: id, externalOrderReference: "order-1", addressCorrected: true, canCorrectAddress: true },
    ]);
    expect(batch).toMatchObject({ boughtCount: 1, done: true });
    // One label, to the corrected address, with the phone number the marketplace gave.
    expect(recipients(provider)).toEqual([
      expect.objectContaining({ street1: "12 Corrected Ave", city: "Chicago", phone: "3125550100" }),
    ]);
    expect(provider.charges).toEqual([id]);
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(documents.packages[0]!.shipTo).toMatchObject({ line1: "12 Corrected Ave" });

    // The lasting record says who, when and which parts, and never the address.
    const recorded = await readCompleteStream(store, { streamId: shipToCorrectionStream(id) });
    expect(recorded.map((event) => [event.eventType, event.payload])).toEqual([
      [shipToCorrectedType, { channelFulfillmentRecordId: id, revision: 1, attempt: sent.attempt, changed: ["line1"] }],
    ]);
    expect(recorded[0]).toMatchObject({
      performedByUserId: actor.userId,
      forAccountId: seller,
      tenantId: actor.tenantId,
    });
    expect(JSON.stringify([await store.readAll(), [...ledger.rows.values()]])).not.toMatch(/Corrected Ave/i);
  });

  it("buys nothing from a review made before the address was corrected", async () => {
    const { accept, postage, provider, ledger, confirm, buyAll } = setup({ corrections: true });
    const id = await accept();
    const { input } = await confirm([id]);
    expect(await postage.correctShipTo(actor, context, change(id, 0))).toMatchObject({ state: "corrected" });
    // The seller reviewed a label to the old address, so they are shown the new review first.
    const refused = await postage.buy(actor, context, input);
    expect(refused).toMatchObject({ error: "rates_changed", preview: { packageCount: 1 } });
    expect(provider.shipments.size).toBe(0);
    expect(ledger.rows.size).toBe(0);

    expect((await buyAll([id])).batch).toMatchObject({ boughtCount: 1 });
    expect(recipients(provider).map((recipient) => recipient.street1)).toEqual(["12 Corrected Ave"]);
    expect(provider.charges).toEqual([id]);
  });

  it("does not buy a confirmed package whose address was corrected before its purchase started", async () => {
    const test = setup({ corrections: true });
    const { accept, postage, provider, confirm } = test;
    const id = await accept();
    const { input } = await confirm([id]);
    await waiting(test, input);
    expect(await postage.correctShipTo(actor, context, change(id, 0))).toMatchObject({ state: "corrected" });

    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages).toMatchObject([{ state: "not-bought", reason: "changed" }]);
    // Sending the confirmation again never buys it either.
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 0, notBoughtCount: 1, done: true });
    expect(provider.shipments.size).toBe(0);
    expect(provider.charges).toEqual([]);
  });

  it("takes an order out of a shared package once it ships somewhere else", async () => {
    const test = setup({ combine: true, corrections: true });
    const { accept, postage, provider, ledger, confirm } = test;
    const a = await accept();
    const b = await accept();
    const { preview, input } = await confirm([a, b]);
    expect(preview.packages.map((pkg) => pkg.orders.map((order) => order.recordId))).toEqual([[a, b]]);
    await waiting(test, input);

    expect(await postage.correctShipTo(actor, context, change(b, 0))).toMatchObject({ state: "corrected" });
    const apart = (await postage.preview(actor, context, [a, b])) as PostagePreview;
    expect(apart.packages.map((pkg) => pkg.orders.map((order) => order.recordId))).toEqual([[a], [b]]);
    expect(apart.combinedPackageCount).toBe(0);
    expect(apart.packages[0]!.orders[0]).not.toHaveProperty("addressCorrected");
    expect(apart.packages[1]!.orders[0]).toMatchObject({ addressCorrected: true });

    // The package the seller confirmed held both orders at one address: it is not bought.
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages).toMatchObject([{ state: "not-bought", reason: "changed" }]);
    expect(provider.shipments.size).toBe(0);
    // Neither order is left held, so both can be reviewed again.
    expect([...ledger.rows.values()].filter((row) => active.has(row.status))).toEqual([]);

    // Corrected to the same place, they share a package again.
    expect(await postage.correctShipTo(actor, context, change(a, 0))).toMatchObject({ state: "corrected" });
    const together = (await postage.preview(actor, context, [a, b])) as PostagePreview;
    expect(together.packages.map((pkg) => pkg.orders.map((order) => order.recordId))).toEqual([[a, b]]);
  });

  it("keeps the correction when the marketplace order is read again, and shows a change the buyer made there", async () => {
    const market = marketplace();
    const test = setup({ corrections: true, ...market.ports });
    const { accept, postage, provider, confirm } = test;
    const id = await accept("letter", read);
    expect(await postage.correctShipTo(actor, context, change(id, 0))).toMatchObject({ state: "corrected" });

    // Every review reads the marketplace again. While it says what the seller corrected, the correction stands.
    const calls = market.shipTo.mock.calls.length;
    const again = (await postage.preview(actor, context, [id])) as PostagePreview;
    expect(market.shipTo.mock.calls.length).toBeGreaterThan(calls);
    expect(again.packages[0]!.orders[0]).toMatchObject({ addressCorrected: true });
    const { input } = await confirm([id]);
    await waiting(test, input);

    // The buyer changes the address on the marketplace.
    market.set({ ...fixture.shipTo, line1: "30 Moved Rd" });
    expect(await postage.shipTo(actor, id)).toMatchObject({
      state: "marketplace-changed",
      marketplace: { line1: "30 Moved Rd" },
      correction: { shipTo: { line1: "12 Corrected Ave" } },
      revision: 1,
      canCorrect: true,
    });
    const changed = (await postage.preview(actor, context, [id])) as PostagePreview;
    expect(changed).toMatchObject({ packageCount: 0, canBuy: false });
    expect(changed.excluded).toEqual([
      {
        recordId: id,
        externalOrderReference: "order-1",
        code: "address-changed",
        reason: "The address for order order-1 changed on TCGplayer after it was corrected here.",
        nextAction: "Open the order's address and choose which one to ship to.",
        canCorrectAddress: true,
      },
    ]);
    // Neither address is bought to until the seller chooses.
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(batch.packages).toMatchObject([{ state: "not-bought", reason: "changed" }]);
    expect(provider.shipments.size).toBe(0);
  });

  it.each([
    ["their correction", fixed, "corrected", "12 Corrected Ave"],
    ["the marketplace's new address", null, "marketplace", "30 Moved Rd"],
  ] as const)("ships to %s once the seller chooses it", async (_name, chosen, state, street) => {
    const market = marketplace();
    const { accept, postage, provider, store, buyAll } = setup({ corrections: true, ...market.ports });
    const id = await accept("letter", read);
    await postage.correctShipTo(actor, context, change(id, 0));
    market.set(moved);
    const shown = await page(postage, id);
    expect(shown).toMatchObject({ state: "marketplace-changed", marketplace: { line1: "30 Moved Rd" } });

    const decided = await postage.correctShipTo(actor, context, change(id, 1, chosen, shown.basis!));
    expect(decided).toMatchObject({ state, marketplace: { line1: "30 Moved Rd" }, revision: 2 });
    if (!chosen) expect(decided).not.toHaveProperty("correction");
    expect((await buyAll([id])).batch).toMatchObject({ boughtCount: 1 });
    expect(recipients(provider).map((recipient) => recipient.street1)).toEqual([street]);
    const recorded = await readCompleteStream(store, { streamId: shipToCorrectionStream(id) });
    expect(recorded.map((event) => event.eventType)).toEqual([
      shipToCorrectedType,
      chosen ? shipToCorrectedType : shipToCorrectionRemovedType,
    ]);
  });

  it.each([
    ["saves a correction", false, fixed],
    ["keeps their correction", true, fixed],
    ["goes back to the marketplace's address", true, null],
  ] as const)(
    "refuses a seller who %s while looking at an address the marketplace has since replaced",
    async (_name, startsCorrected, chosen) => {
      const market = marketplace();
      const { accept, postage, corrected, store } = setup({ corrections: true, ...market.ports });
      const id = await accept("letter", read);
      if (startsCorrected) {
        await postage.correctShipTo(actor, context, change(id, 0));
        market.set(moved);
      }
      // The page the seller has open names the marketplace address it shows, and never holds it.
      const shown = await page(postage, id);
      expect(shown.basis).toMatch(/^[0-9a-f]{64}$/);
      expect(shown.state).toBe(startsCorrected ? "marketplace-changed" : "marketplace");
      const before = corrected.rows.get(id);
      const recorded = await readCompleteStream(store, { streamId: shipToCorrectionStream(id) });

      // The marketplace gives another address before they press the button.
      market.set({ ...fixture.shipTo, line1: "55 Unseen Blvd" });
      const refused = await postage.correctShipTo(actor, context, change(id, shown.revision, chosen, shown.basis!));
      expect(refused).toMatchObject({
        error: "address_stale",
        shipTo: { marketplace: { line1: "55 Unseen Blvd" }, revision: shown.revision },
      });
      // Nothing was saved: no address they did not see is used, and an order that was held stays held.
      expect(corrected.rows.get(id)).toEqual(before);
      expect(await readCompleteStream(store, { streamId: shipToCorrectionStream(id) })).toHaveLength(recorded.length);
      if (startsCorrected)
        expect(await postage.preview(actor, context, [id])).toMatchObject({
          packageCount: 0,
          excluded: [{ code: "address-changed" }],
        });

      // Having seen it, the same choice is saved.
      const seen = await page(postage, id);
      expect(seen.basis).not.toBe(shown.basis);
      expect(await postage.correctShipTo(actor, context, change(id, seen.revision, chosen, seen.basis!))).toMatchObject(
        { state: chosen ? "corrected" : "marketplace", marketplace: { line1: "55 Unseen Blvd" } },
      );
    },
  );

  it("ships an order whose marketplace address became the corrected one, with nothing left to choose", async () => {
    const market = marketplace();
    const { accept, postage, provider, store, buyAll } = setup({ corrections: true, ...market.ports });
    const id = await accept("letter", read);
    await postage.correctShipTo(actor, context, change(id, 0));
    // The buyer fixes the address on the marketplace, written their own way.
    market.set({ ...fixture.shipTo, line1: "12  corrected ave", phone: "3125550100" });

    const view = await page(postage, id);
    expect(view).toMatchObject({
      state: "marketplace",
      marketplace: { line1: "12  corrected ave" },
      revision: 1,
      canCorrect: true,
    });
    expect(view).not.toHaveProperty("correction");
    // Choosing the marketplace's address changes nothing: it is already the one in use.
    expect(await postage.correctShipTo(actor, context, change(id, 1, null, view.basis!))).toMatchObject({
      state: "marketplace",
      revision: 1,
    });
    expect(await readCompleteStream(store, { streamId: shipToCorrectionStream(id) })).toHaveLength(1);

    const { preview, batch } = await buyAll([id]);
    expect(preview.excluded).toEqual([]);
    expect(preview.packages[0]!.orders[0]).not.toHaveProperty("addressCorrected");
    expect(batch).toMatchObject({ boughtCount: 1, done: true });
    expect(recipients(provider)).toEqual([
      expect.objectContaining({ street1: "12  corrected ave", phone: "3125550100" }),
    ]);
    // A different address there still holds the order for the seller to choose.
    market.set(moved);
    expect(await page(postage, id)).toMatchObject({ state: "marketplace-changed" });
  });

  it("keeps a correction as long as a newer read of the same marketplace address, and no longer", async () => {
    const market = marketplace();
    const { accept, postage, corrected } = setup({ corrections: true, ...market.ports });
    const id = await accept("letter", read);
    await postage.correctShipTo(actor, context, change(id, 0));
    expect(corrected.rows.get(id)).toMatchObject({ originalReceivedAt: "2026-11-14T12:00:00.000Z" });

    // The seller's extension reads the order again: the same address, received later.
    market.set(fixture.shipTo, "2026-12-10T00:00:00.000Z");
    expect(await postage.preview(actor, context, [id])).toMatchObject({ packageCount: 1 });
    expect(corrected.rows.get(id)).toMatchObject({
      originalReceivedAt: "2026-12-10T00:00:00.000Z",
      revision: 1,
      shipTo: { line1: "12 Corrected Ave" },
    });
    // Its time never moves back, and a read that cannot be made leaves it and the review alone.
    market.set(fixture.shipTo, "2026-12-01T00:00:00.000Z");
    await postage.preview(actor, context, [id]);
    market.shipToKept.mockRejectedValueOnce(new Error("channels unavailable"));
    expect(await postage.preview(actor, context, [id])).toMatchObject({ packageCount: 1 });
    expect(corrected.rows.get(id)).toMatchObject({ originalReceivedAt: "2026-12-10T00:00:00.000Z" });

    // A read of another address keeps the correction no longer: the order is held and its time stands.
    market.set(moved, "2026-12-12T00:00:00.000Z");
    expect(await postage.preview(actor, context, [id])).toMatchObject({ excluded: [{ code: "address-changed" }] });
    expect(corrected.rows.get(id)).toMatchObject({ originalReceivedAt: "2026-12-10T00:00:00.000Z" });

    // The marketplace then gives the corrected address itself: the same address, kept as long as that read.
    market.set({ ...fixture.shipTo, line1: "12 Corrected Ave" }, "2026-12-14T06:00:00.000Z");
    expect(await postage.preview(actor, context, [id])).toMatchObject({ packageCount: 1 });
    expect(corrected.rows.get(id)).toMatchObject({ originalReceivedAt: "2026-12-14T06:00:00.000Z", revision: 1 });
    // An address received within the last day is not asked about again.
    const asked = market.shipToKept.mock.calls.length;
    await postage.preview(actor, context, [id]);
    expect(market.shipToKept.mock.calls.length).toBe(asked);
  });

  it.each([
    ["names the sender", "the same phone number", "3125550100", { line1: "2 Test St" }],
    // The label went out with a phone number that is kept nowhere, so its sender cannot be checked.
    ["leaves the sender off rather than guess", "another phone number", "3125550199", null],
    ["leaves the sender off rather than guess", "no phone number", undefined, null],
  ] as const)(
    "%s on the slip of a label bought to a correction when the marketplace then gives another address with %s",
    async (_name, _phones, phone, shipFrom) => {
      const market = marketplace();
      market.set({ ...fixture.shipTo, phone: "3125550100" });
      const { accept, postage, buyAll } = setup({ corrections: true, ...market.ports });
      const id = await accept("letter", read);
      await postage.correctShipTo(actor, context, change(id, 0));
      const { preview } = await buyAll([id]);
      const before = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
      expect(before.packages[0]).toMatchObject({
        shipTo: { line1: "12 Corrected Ave" },
        shipFrom: { line1: "2 Test St" },
      });

      market.set({ ...moved, ...(phone ? { phone } : {}) });
      const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
      expect(documents.packages[0]).toMatchObject({ state: "bought", shipTo: { line1: "12 Corrected Ave" }, shipFrom });
      expect(JSON.stringify(documents)).not.toMatch(/31255501/);
    },
  );

  it("prints the address a label was bought to when the marketplace changes it afterwards", async () => {
    const market = marketplace();
    const { accept, postage, buyAll } = setup({ corrections: true, ...market.ports });
    const id = await accept("letter", read);
    await postage.correctShipTo(actor, context, change(id, 0));
    const { preview } = await buyAll([id]);
    market.set({ ...fixture.shipTo, line1: "30 Moved Rd" });
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    expect(documents.packages[0]).toMatchObject({ state: "bought", shipTo: { line1: "12 Corrected Ave" } });
  });

  it("treats an address the marketplace already gives as no correction", async () => {
    const { accept, postage, store } = setup({ corrections: true });
    const id = await accept();
    const same = { ...fixture.shipTo, line1: " 1 test  st ", city: "chicago", country: "US" } as const;
    expect(await postage.correctShipTo(actor, context, change(id, 0, same))).toMatchObject({
      state: "marketplace",
      revision: 0,
    });
    expect(await readCompleteStream(store, { streamId: shipToCorrectionStream(id) })).toEqual([]);

    await postage.correctShipTo(actor, context, change(id, 0));
    const back = await postage.correctShipTo(actor, context, change(id, 1, same));
    expect(back).toMatchObject({ state: "marketplace", revision: 2 });
    expect(back).not.toHaveProperty("correction");
  });

  it("changes nothing when the same request is sent again, and refuses one made from an older page", async () => {
    const { accept, postage, store, buyAll } = setup({ corrections: true });
    const id = await accept();
    const sent = change(id, 0);
    await postage.correctShipTo(actor, context, sent);
    expect(await postage.correctShipTo(actor, context, sent)).toMatchObject({ state: "corrected", revision: 1 });
    expect(await readCompleteStream(store, { streamId: shipToCorrectionStream(id) })).toHaveLength(1);

    // A second page opened before the first saved names the revision it saw.
    const older = await postage.correctShipTo(actor, context, change(id, 0, { ...fixed, line1: "14 Other Ave" }));
    expect(older).toMatchObject({
      error: "address_stale",
      shipTo: { revision: 1, correction: { shipTo: { line1: "12 Corrected Ave" } } },
    });

    // Replayed after the label was bought, the same request still changes nothing and reports no failure.
    await buyAll([id]);
    expect(await postage.correctShipTo(actor, context, sent)).toMatchObject({ state: "corrected", revision: 1 });
    expect(await readCompleteStream(store, { streamId: shipToCorrectionStream(id) })).toHaveLength(1);
  });

  it("never answers the same attempt as saved when it is sent again with another address", async () => {
    const { accept, postage, store, corrected, buyAll } = setup({ corrections: true });
    const id = await accept();
    const sent = change(id, 0);
    await postage.correctShipTo(actor, context, sent);

    // The first answer was lost and the seller edited the form before sending it again.
    const edited = { ...sent, shipTo: { ...fixed, line1: "14 Other Ave" } };
    expect(await postage.correctShipTo(actor, context, edited)).toMatchObject({
      error: "address_stale",
      shipTo: { state: "corrected", revision: 1, correction: { shipTo: { line1: "12 Corrected Ave" } } },
    });
    // So is one that now goes back to the marketplace's address, or differs only in how it is written.
    expect(await postage.correctShipTo(actor, context, { ...sent, shipTo: null })).toMatchObject({
      error: "address_stale",
    });
    expect(
      await postage.correctShipTo(actor, context, { ...sent, shipTo: { ...fixed, line1: "12 CORRECTED AVE" } }),
    ).toMatchObject({ error: "address_stale" });
    expect(corrected.rows.get(id)).toMatchObject({ revision: 1, shipTo: { line1: "12 Corrected Ave" } });
    expect(await readCompleteStream(store, { streamId: shipToCorrectionStream(id) })).toHaveLength(1);
    // The table's own rule says the same, for a request that reaches it.
    expect(
      await corrected.corrections.change({
        context,
        tenantId: actor.tenantId,
        sellerAccountId: seller,
        recordId: id,
        targetKey: "none",
        attempt: sent.attempt,
        expectedRevision: 0,
        basis: corrected.rows.get(id)!.basis,
        shipTo: edited.shipTo,
        changed: ["line1"],
        originalReceivedAt: "2026-12-14T12:00:00.000Z",
        now: "2026-12-14T12:00:00.000Z",
      }),
    ).toMatchObject({ outcome: "stale", correction: { shipTo: { line1: "12 Corrected Ave" } } });

    // A change that took a correction back is the same change when sent again, and no other.
    const back = change(id, 1, null);
    expect(await postage.correctShipTo(actor, context, back)).toMatchObject({ state: "marketplace", revision: 2 });
    expect(await postage.correctShipTo(actor, context, back)).toMatchObject({ state: "marketplace", revision: 2 });
    expect(await postage.correctShipTo(actor, context, { ...back, shipTo: fixed })).toMatchObject({
      error: "address_stale",
    });
    expect((await buyAll([id])).batch).toMatchObject({ boughtCount: 1 });
  });

  it("keeps a correction no longer than the marketplace address it corrects", async () => {
    const market = marketplace();
    const { accept, postage, corrected } = setup({ corrections: true, ...market.ports });
    const id = await accept("letter", read);
    const held = await accept();

    // The correction's time runs from when the marketplace address was received, not from now.
    expect(await postage.correctShipTo(actor, context, change(id, 0))).toMatchObject({ state: "corrected" });
    expect(corrected.rows.get(id)).toMatchObject({ originalReceivedAt: "2026-11-14T12:00:00.000Z" });
    expect(market.shipToKept).toHaveBeenCalledWith(seller, {
      connectionId: expect.any(String),
      externalOrderReference: "order-1",
    });
    // An address the order's own record holds is kept with the record: its correction runs from now.
    expect(await postage.correctShipTo(actor, context, change(held, 0))).toMatchObject({ state: "corrected" });
    expect(corrected.rows.get(held)).toMatchObject({ originalReceivedAt: "2026-12-14T12:00:00.000Z" });

    // A newer read of the same address is kept longer, and so is a correction saved beside it.
    market.set(fixture.shipTo, "2026-12-01T00:00:00.000Z");
    const later = change(id, 1, { ...fixed, line1: "14 Other Ave" });
    expect(await postage.correctShipTo(actor, context, later)).toMatchObject({ state: "corrected", revision: 2 });
    expect(corrected.rows.get(id)).toMatchObject({ originalReceivedAt: "2026-12-01T00:00:00.000Z" });

    // Nothing is saved when that time cannot be read, or when the address kept is not the one shown.
    // The kept address is read twice: to keep the standing correction as long as it, then to save.
    const twice = (answer: () => ReturnType<ChannelAddressPort["channelKeptShipToResolver"]>) =>
      market.shipToKept.mockImplementationOnce(answer).mockImplementationOnce(answer);
    twice(async () => Promise.reject(new Error("channels unavailable")));
    expect(await postage.correctShipTo(actor, context, change(id, 2))).toEqual({ error: "sources_unavailable" });
    twice(async () => ({ shipTo: moved, receivedAt: "2026-12-10T00:00:00.000Z" }));
    expect(await postage.correctShipTo(actor, context, change(id, 2))).toMatchObject({
      error: "address_stale",
      shipTo: { revision: 2 },
    });
    twice(async () => null);
    expect(await postage.correctShipTo(actor, context, change(id, 2))).toMatchObject({ error: "address_stale" });
    expect(corrected.rows.get(id)).toMatchObject({ revision: 2, shipTo: { line1: "14 Other Ave" } });
  });

  it("corrects no address read from a channel when its age cannot be read at all", async () => {
    const market = marketplace();
    const { accept, postage, corrected } = setup({ corrections: true, shipTo: market.shipTo });
    const id = await accept("letter", read);
    expect(await postage.correctShipTo(actor, context, change(id, 0))).toEqual({ error: "sources_unavailable" });
    expect(corrected.rows.size).toBe(0);
  });

  it.each([
    ["their correction again", fixed, "corrected", "12 Corrected Ave", shipToCorrectedType],
    ["the marketplace's address", null, "marketplace", "1 Test St", shipToCorrectionRemovedType],
  ] as const)(
    "holds an order whose correction was deleted until the seller chooses %s",
    async (_name, chosen, state, street, recordedAs) => {
      const market = marketplace();
      const test = setup({ corrections: true, ...market.ports });
      const { accept, postage, provider, store, corrected, confirm, buyAll } = test;
      const id = await accept("letter", read);
      await postage.correctShipTo(actor, context, change(id, 0));
      const { input } = await confirm([id]);
      await waiting(test, input);

      // Its time ran out: the row with the address is deleted, and the record of the change stays.
      corrected.sweep(id);
      const expired = await postage.shipTo(actor, id);
      expect(expired).toMatchObject({
        state: "correction-expired",
        marketplace: { line1: "1 Test St" },
        revision: 0,
        canCorrect: true,
      });
      expect(expired).not.toHaveProperty("correction");
      // The marketplace's address is still read, and is not used in place of the one the seller chose.
      const preview = (await postage.preview(actor, context, [id])) as PostagePreview;
      expect(preview).toMatchObject({ packageCount: 0, canBuy: false });
      expect(preview.excluded).toEqual([
        {
          recordId: id,
          externalOrderReference: "order-1",
          code: "address-expired",
          reason: "The corrected address for order order-1 has been deleted. We keep a buyer's address for 90 days.",
          nextAction: "Open the order's address and enter it again, or ship to the address from TCGplayer.",
          canCorrectAddress: true,
        },
      ]);
      // Nor is the label the seller confirmed before bought to it.
      const batch = (await postage.buy(actor, context, input)) as PostageBatch;
      expect(batch.packages).toMatchObject([{ state: "not-bought", reason: "changed" }]);
      expect(provider.shipments.size).toBe(0);

      const decided = await postage.correctShipTo(actor, context, change(id, 0, chosen));
      expect(decided).toMatchObject({ state, revision: 1 });
      expect((await buyAll([id])).batch).toMatchObject({ boughtCount: 1 });
      expect(recipients(provider).map((recipient) => recipient.street1)).toEqual([street]);
      expect(provider.charges).toEqual([id]);
      const recorded = await readCompleteStream(store, { streamId: shipToCorrectionStream(id) });
      expect(recorded.map((event) => event.eventType)).toEqual([shipToCorrectedType, recordedAs]);
      // Once the seller chose the marketplace's address, the order stays theirs to ship after that row goes too.
      corrected.sweep(id);
      expect(await postage.shipTo(actor, id)).toMatchObject({
        state: chosen ? "correction-expired" : "marketplace",
      });
    },
  );

  it("prints no address on the slip of a label bought to a correction that was since deleted", async () => {
    const market = marketplace();
    const { accept, postage, corrected, buyAll } = setup({ corrections: true, ...market.ports });
    const id = await accept("letter", read);
    await postage.correctShipTo(actor, context, change(id, 0));
    const { preview } = await buyAll([id]);
    corrected.sweep(id);
    const documents = (await postage.documents(actor, context, preview.attempt)) as PostageDocuments;
    // The label went to the correction. The marketplace's address is not printed in its place.
    expect(documents.packages[0]).toMatchObject({ state: "bought", shipTo: null });
    expect(await postage.shipTo(actor, id)).toMatchObject({
      state: "correction-expired",
      canCorrect: false,
      blocked: { code: "labeled" },
    });
  });

  it("does not show a correction on its own once the marketplace gives no address", async () => {
    const market = marketplace();
    const { accept, postage } = setup({ corrections: true, ...market.ports });
    const id = await accept("letter", read);
    await postage.correctShipTo(actor, context, change(id, 0));
    market.set(null);
    const view = await postage.shipTo(actor, id);
    expect(view).toMatchObject({ marketplace: null, canCorrect: false, blocked: { code: "on-hold" } });
    expect(view).not.toHaveProperty("correction");
    expect(JSON.stringify(view)).not.toMatch(/Corrected Ave/i);
  });

  it("reviews and buys nothing while it cannot tell which corrections were deleted", async () => {
    const { accept, postage, corrected } = setup({ corrections: true });
    const id = await accept();
    const lapsed = vi.spyOn(corrected.corrections as { lapsed: ShipToCorrections["lapsed"] }, "lapsed");
    lapsed.mockRejectedValueOnce(new Error("corrections unavailable"));
    expect(await postage.preview(actor, context, [id])).toEqual({ error: "sources_unavailable" });
    lapsed.mockRejectedValueOnce(new Error("corrections unavailable"));
    expect(await postage.shipTo(actor, id)).toEqual({ error: "sources_unavailable" });
    expect(await postage.shipTo(actor, id)).toMatchObject({ state: "marketplace" });
  });

  it("refuses a change once the order has a label, or while one is being bought or not yet known", async () => {
    const { accept, postage, provider, corrected, buyAll, check } = setup({ corrections: true });
    const bought = await accept();
    await buyAll([bought]);
    expect(await postage.shipTo(actor, bought)).toMatchObject({
      canCorrect: false,
      blocked: {
        code: "labeled",
        reason: "Order order-1 already has a label, so its address can't be changed.",
        nextAction: "Void the label first if the order should ship somewhere else.",
      },
    });
    expect(await postage.correctShipTo(actor, context, change(bought, 0))).toMatchObject({
      error: "address_locked",
      shipTo: { blocked: { code: "labeled" } },
    });

    const unknown = await accept();
    provider.setBehavior(() => "dropped");
    const { preview, batch } = await buyAll([unknown]);
    expect(batch).toMatchObject({ checkingCount: 1 });
    expect(await postage.correctShipTo(actor, context, change(unknown, 0))).toMatchObject({
      error: "address_locked",
      shipTo: {
        canCorrect: false,
        blocked: {
          code: "busy",
          reason: "A label for order order-2 is being bought, so its address can't be changed right now.",
        },
      },
    });
    expect(corrected.rows.size).toBe(0);

    // Whatever Check finds, the label is the one reviewed: bought to the address the seller saw.
    provider.setBehavior(() => "buy");
    expect(await check(preview.attempt, unknown)).toMatchObject({ boughtCount: 1 });
    expect(recipients(provider).map((recipient) => recipient.street1)).toEqual(["1 Test St", "1 Test St"]);
    expect(provider.chargesFor(unknown)).toBe(1);
  });

  it("lets the address be corrected again once a label was not bought or was voided", async () => {
    const { accept, postage, provider, buyAll } = setup({ corrections: true });
    const refused = await accept();
    provider.setBehavior(() => "refuse-rate");
    expect((await buyAll([refused])).batch.packages).toMatchObject([{ state: "not-bought" }]);
    expect(await postage.correctShipTo(actor, context, change(refused, 0))).toMatchObject({ state: "corrected" });

    const voided = await accept();
    provider.setBehavior(() => "buy");
    const { preview } = await buyAll([voided]);
    await postage.void(actor, context, preview.attempt, voided);
    expect(await postage.correctShipTo(actor, context, change(voided, 0))).toMatchObject({ state: "corrected" });
    expect((await buyAll([voided])).batch).toMatchObject({ boughtCount: 1 });
    expect(recipients(provider).at(-1)).toMatchObject({ street1: "12 Corrected Ave" });
  });

  it("offers no correction for an address its channel keeps, a channel's own label, or an order on hold", async () => {
    const market = marketplace();
    const { accept, postage, corrected, unavailable } = setup({ corrections: true, ...market.ports });
    const ebay = await accept("letter", {
      providerKey: "ebay",
      connectionId: "con_ebay",
      shipTo: null,
      label: "tracked",
    });
    const theirs = await accept("letter", { shipTo: null, label: "channel" });
    const held = await accept("letter", read);
    const calls = market.shipTo.mock.calls.length;
    expect(await postage.shipTo(actor, ebay)).toMatchObject({
      canCorrect: false,
      // The channel keeps this address: it is not read to be shown here, and none is stored.
      marketplace: null,
      blocked: {
        code: "channel-address",
        reason: "eBay keeps the address for order order-1, so it can't be changed here.",
        nextAction: "Change it on eBay, then review your labels again.",
      },
    });
    expect(await postage.shipTo(actor, theirs)).toMatchObject({
      canCorrect: false,
      blocked: { code: "channel-label", reason: "Order order-2 gets its label from TCGplayer." },
    });
    expect(market.shipTo.mock.calls.length).toBe(calls);
    for (const id of [ebay, theirs])
      expect(await postage.correctShipTo(actor, context, change(id, 0))).toMatchObject({ error: "address_locked" });

    market.set(null);
    expect(await postage.shipTo(actor, held)).toMatchObject({
      canCorrect: false,
      marketplace: null,
      blocked: { code: "on-hold", reason: "Order order-3 is no longer ready to ship on TCGplayer." },
    });
    expect(await postage.correctShipTo(actor, context, change(held, 0))).toMatchObject({ error: "address_locked" });

    // An order that is not ready to ship, or another account's request, is not answered at all.
    unavailable.add(held);
    expect(await postage.shipTo(actor, held)).toEqual({ error: "selection_unavailable" });
    const other = { ...context, audit: { ...context.audit, forAccountId: "acc_other" } } as EventStoreContext;
    expect(await postage.correctShipTo(actor, other, change(ebay, 0))).toEqual({ error: "selection_unavailable" });
    expect(corrected.rows.size).toBe(0);
  });

  it("offers the address of an order that got no rate, so the seller can fix it", async () => {
    const { accept, postage, provider } = setup({ corrections: true });
    const id = await accept();
    vi.mocked(provider.provider.quoteUspsLabel!).mockRejectedValueOnce(new Error("address not found"));
    const preview = (await postage.preview(actor, context, [id])) as PostagePreview;
    expect(preview.excluded).toMatchObject([{ recordId: id, code: "rate", canCorrectAddress: true }]);
  });

  it("does not buy when the address is corrected just as the purchase starts", async () => {
    const funds = wallet(10_000);
    const { accept, postage, provider, ledger, confirm } = setup({ corrections: true, funding: funds.funding });
    const id = await accept();
    const { input } = await confirm([id]);
    // The purchase has planned its label to the old address and does not hold the order yet.
    const reserve = ledger.operations.reserve;
    let saved: unknown;
    (ledger.operations as { reserve: typeof reserve }).reserve = async (operation) => {
      saved ??= await postage.correctShipTo(actor, context, change(id, 0));
      return reserve(operation);
    };
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(saved).toMatchObject({ state: "corrected" });
    expect(batch.packages).toMatchObject([{ state: "not-bought", reason: "changed" }]);
    // Nothing reached the carrier and no money was held.
    expect(provider.shipments.size).toBe(0);
    expect(provider.charges).toEqual([]);
    expect(funds.holds.size).toBe(0);
    expect(funds.available()).toBe(10_000);
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 0, notBoughtCount: 1 });
    expect(provider.shipments.size).toBe(0);
  });

  it("does not buy a shared package when one of its orders is corrected just as the purchase starts", async () => {
    const { accept, postage, provider, ledger, confirm } = setup({ combine: true, corrections: true });
    const a = await accept();
    const b = await accept();
    const { input } = await confirm([a, b]);
    // The package's own purchase is held; the second order's hold is about to be.
    const reserve = ledger.operations.reserve;
    let saved: unknown;
    (ledger.operations as { reserve: typeof reserve }).reserve = async (operation) => {
      if (operation.subjectId === b) saved ??= await postage.correctShipTo(actor, context, change(b, 0));
      return reserve(operation);
    };
    const batch = (await postage.buy(actor, context, input)) as PostageBatch;
    expect(saved).toMatchObject({ state: "corrected" });
    expect(batch.packages).toMatchObject([{ state: "not-bought", reason: "changed" }]);
    expect(provider.shipments.size).toBe(0);
    expect([...ledger.rows.values()].filter((row) => active.has(row.status))).toEqual([]);
  });

  it("reviews and buys nothing while corrections cannot be read", async () => {
    const test = setup({ corrections: true });
    const { accept, postage, provider, ledger, corrected, confirm } = test;
    const id = await accept();
    const { input } = await confirm([id]);
    await waiting(test, input);

    corrected.setDown(true);
    expect(await postage.preview(actor, context, [id])).toEqual({ error: "sources_unavailable" });
    expect(await postage.shipTo(actor, id)).toEqual({ error: "sources_unavailable" });
    // The confirmed package waits: an address the seller may have replaced is never bought to.
    expect(await postage.buy(actor, context, input)).toMatchObject({ waitingCount: 1, boughtCount: 0 });
    expect(ledger.rows.size).toBe(0);
    expect(provider.shipments.size).toBe(0);

    corrected.setDown(false);
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 1, done: true });
    expect(provider.charges).toEqual([id]);
  });

  it("stops before the carrier when the last check of the address cannot be made, then buys once", async () => {
    const { accept, postage, provider, corrected, confirm } = setup({ corrections: true });
    const id = await accept();
    const { input } = await confirm([id]);
    const unchanged = corrected.corrections.unchanged;
    const checks = corrected.corrections as { unchanged: typeof unchanged };
    checks.unchanged = async () => {
      throw new Error("corrections unavailable");
    };
    await expect(postage.buy(actor, context, input)).rejects.toThrow("corrections unavailable");
    expect(provider.shipments.size).toBe(0);

    checks.unchanged = unchanged;
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 1, done: true });
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 1, done: true });
    expect(provider.shipmentsFor(id)).toBe(1);
    expect(provider.charges).toEqual([id]);
  });

  it.each([
    ["the seller's own preferences", { prefer: true, quantity: 9 }, { service: "First" }],
    [
      "preferences that change the buyer's faster shipping",
      { prefer: true, shippingOption: "expedited" as const },
      { service: "GroundAdvantage" },
    ],
    ["a service the seller chose", { service: "Priority" as const }, { service: "Priority", chosen: true }],
    [
      "preferences and a chosen service",
      { prefer: true, service: "Priority" as const },
      { service: "Priority", chosen: true },
    ],
    ["a weight the seller entered", { prefer: true, ounces: 2 }, { service: "First", weightOunces: 2 }],
    [
      "a shared package with preferences and a chosen service",
      { prefer: true, orders: 2, service: "GroundAdvantage" as const },
      { service: "GroundAdvantage", chosen: true, combined: true },
    ],
  ])("quotes, buys and prints the correction with %s", async (_with, given, expected) => {
    const asked: {
      prefer?: boolean;
      quantity?: number;
      orders?: number;
      ounces?: number;
      shippingOption?: "expedited";
      service?: "GroundAdvantage" | "Priority";
    } = given;
    const market = marketplace();
    const test = setup({ combine: true, corrections: true, ...market.ports });
    const { accept, postage, provider, store, ledger, prefer } = test;
    const ids: string[] = [];
    for (let index = 0; index < (asked.orders ?? 1); index++) {
      const id = await accept("letter", {
        ...read,
        quantity: asked.quantity ?? 2,
        ...(asked.shippingOption ? { shippingOption: asked.shippingOption } : {}),
      });
      await correct(test, id);
      ids.push(id);
    }
    if (asked.prefer) prefer(preferred);
    const services = asked.service ? { [ids[0]!]: asked.service } : {};
    const weights = asked.ounces ? { [ids[0]!]: asked.ounces } : {};
    const review = async () =>
      (await postage.preview(actor, context, ids, [], weights, undefined, services)) as PostagePreview;
    const preview = await review();
    expect(preview.packages).toMatchObject([expected]);
    expect(preview.packages[0]!.orders).toMatchObject(
      ids.map((recordId) => ({ recordId, addressCorrected: true as const })),
    );
    const { attempt, digest } = preview;
    const input = { recordIds: ids, attempt, digest, weights, services };
    expect(await postage.buy(actor, context, input)).toMatchObject({ boughtCount: 1, done: true });

    // Every rate and the one shipment were asked for at the corrected address.
    const quoted = vi.mocked(provider.provider.quoteUspsLabel!).mock.calls.map(([request]) => request.recipient);
    expect(quoted.length).toBeGreaterThan(0);
    for (const recipient of [...quoted, ...recipients(provider)])
      expect(recipient).toMatchObject({ street1: "12 Corrected Ave", postalCode: "60601" });
    expect(provider.charges).toEqual([ids[0]]);
    const slip = async () => ((await postage.documents(actor, context, attempt)) as PostageDocuments).packages[0]!;
    const printed = { shipTo: { line1: "12 Corrected Ave" }, shipFrom: { line1: expect.any(String) } };
    expect(await slip()).toMatchObject(printed);
    // The label went to the correction, so its slip still says so once the marketplace gives another.
    market.set(moved);
    expect(await slip()).toMatchObject(printed);
    expect(await slip()).not.toHaveProperty("shipFromMissing");
    expect(JSON.stringify([await store.readAll(), [...ledger.rows.values()]])).not.toMatch(/Corrected Ave/i);
  });

  it("tells a seller who asks for another label to give up the one they have once the marketplace's address changed", async () => {
    const market = marketplace();
    const test = setup({ corrections: true, ...market.ports });
    const id = await test.accept("letter", read);
    await correct(test, id);
    expect((await test.buyAll([id])).batch).toMatchObject({ boughtCount: 1 });
    market.set(moved);
    for (const reason of ["replacement", "second-box"] as const) {
      const preview = (await test.postage.preview(
        actor,
        context,
        [id],
        [],
        {},
        undefined,
        {},
        {
          reason,
        },
      )) as PostagePreview;
      // The address cannot be chosen while the label stands, so the review never says to open it.
      expect(preview).toMatchObject({
        canBuy: false,
        packages: [],
        excluded: [
          {
            recordId: id,
            code: "address-changed",
            nextAction: "To choose its address, void the label it has first, then buy a new one.",
          },
        ],
      });
      expect(preview.excluded[0]).not.toHaveProperty("canCorrectAddress");
    }
    expect(test.provider.charges).toEqual([id]);
  });

  it("holds preferences and a chosen service to the address the seller last chose", async () => {
    const market = marketplace();
    const test = setup({ combine: true, corrections: true, ...market.ports });
    const { accept, postage, provider, ledger, prefer } = test;
    const id = await accept("letter", read);
    prefer(preferred);
    const services = { [id]: "Priority" as const };
    const review = async () =>
      (await postage.preview(actor, context, [id], [], {}, undefined, services)) as PostagePreview;

    // Corrected after the review: the review no longer buys anything.
    const { attempt, digest } = await review();
    await correct(test, id);
    const input = { recordIds: [id], attempt, digest, services };
    expect(await postage.buy(actor, context, input)).toMatchObject({ error: "rates_changed" });

    // The marketplace gives another address: no service or preference offers a label to either.
    market.set(moved);
    expect(await review()).toMatchObject({
      packages: [],
      canBuy: false,
      excluded: [{ recordId: id, code: "address-changed" }],
    });
    expect(provider.shipments.size).toBe(0);
    expect(ledger.rows.size).toBe(0);
  });

  it("serves the address and its correction to the seller, and changes it only for someone who may buy postage", async () => {
    const { accept, postage, corrected, buyAll } = setup({ corrections: true });
    const id = await accept();
    const app = (who: typeof actor = actor) =>
      new Hono<FulfillmentApiEnv>()
        .use("*", async (c, next) => {
          c.set("actor", who);
          c.set("context", context as never);
          await next();
        })
        .route("/p", createChannelPostageRoutes(postage));
    const post = (path: string, body: unknown, who?: typeof actor) =>
      app(who).request(`/p/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const viewer = { ...actor, permissions: ["fulfillment.view"] };

    const shown = await post("ship-to", { recordId: id }, viewer);
    expect(shown.status).toBe(200);
    // It names a buyer, so no cache may keep it.
    expect(shown.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await shown.json()).toMatchObject({
      state: "marketplace",
      marketplace: { line1: "1 Test St" },
      revision: 0,
      // What a change must send back: a name for the address shown, not the address.
      basis: shipToBasis(fixture.shipTo),
    });

    const sent = change(id, 0);
    expect((await post("ship-to/correct", sent, viewer)).status).toBe(403);
    expect((await post("ship-to/correct", sent, { ...actor, permissions: [] })).status).toBe(403);
    for (const bad of [
      { ...sent, recordId: "cfr_1" },
      { ...sent, attempt: "again" },
      { ...sent, revision: -1 },
      { ...sent, extra: true },
      { ...sent, basis: "1 Test St" },
      { ...sent, basis: 7 },
      { recordId: id, attempt: sent.attempt, revision: 0, basis: sent.basis },
      // A change that does not name the address its page showed is not a change the seller reviewed.
      { recordId: id, attempt: sent.attempt, revision: 0, shipTo: fixed },
    ])
      expect((await post("ship-to/correct", bad)).status).toBe(400);
    const invalid = await post("ship-to/correct", {
      ...sent,
      shipTo: { ...fixed, state: "Illinois", postalCode: "606" },
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      error: {
        code: "address_invalid",
        message:
          "That address is missing something, or has a part that can't be printed on a label. Nothing was saved.",
        nextAction: "Check the name, street, city, two-letter state and ZIP code.",
      },
      invalid: ["state", "postalCode"],
    });
    // Text that is not well-formed Unicode is refused here, before the database could quote it in an error.
    const broken = await post("ship-to/correct", { ...sent, shipTo: { ...fixed, line1: "12 Corrected\uD83D Ave" } });
    expect(broken.status).toBe(400);
    expect(await broken.json()).toMatchObject({ error: { code: "address_invalid" }, invalid: ["line1"] });
    expect(corrected.rows.size).toBe(0);

    const saved = await post("ship-to/correct", sent);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ state: "corrected", revision: 1 });
    const stale = await post("ship-to/correct", change(id, 0, { ...fixed, line1: "14 Other Ave" }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: {
        code: "address_stale",
        message: "This address was changed somewhere else while you had it open. Nothing was saved.",
        nextAction: "Check the address shown now, then save again.",
      },
      shipTo: { revision: 1 },
    });
    const restored = await post("ship-to/correct", change(id, 1, null));
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ state: "marketplace", revision: 2 });

    await buyAll([id]);
    const locked = await post("ship-to/correct", change(id, 2));
    expect(locked.status).toBe(409);
    expect(await locked.json()).toMatchObject({
      error: {
        code: "address_locked",
        message: "Order order-1 already has a label, so its address can't be changed.",
        nextAction: "Void the label first if the order should ship somewhere else.",
      },
      shipTo: { canCorrect: false },
    });

    corrected.setDown(true);
    const down = await post("ship-to", { recordId: id });
    expect(down.status).toBe(503);
    expect(await down.json()).toMatchObject({
      error: { code: "address_unavailable", message: "We couldn't read this order's address right now." },
    });
  });
});

describe("another label for an order that already has one", () => {
  type Test = ReturnType<typeof setup>;
  type Reason = "replacement" | "second-box";
  /** Reviews another label for one order, and what the seller sends to confirm it. */
  const reviewAnother = async (test: Test, id: string, reason: Reason, as = { actor, context }) => {
    const preview = (await test.postage.preview(
      as.actor,
      as.context,
      [id],
      [],
      {},
      undefined,
      {},
      {
        reason,
      },
    )) as PostagePreview;
    const confirm = { recordIds: [id], attempt: preview.attempt, digest: preview.digest, another: { reason } };
    return { preview, confirm };
  };
  const buyAnother = async (test: Test, id: string, reason: Reason) => {
    const reviewed = await reviewAnother(test, id, reason);
    return { ...reviewed, batch: (await test.postage.buy(actor, context, reviewed.confirm)) as PostageBatch };
  };
  /** The order's labels that stand: bought and not given up. */
  const standing = (test: Test, id: string) =>
    test.ledger.at(id).filter((row) => row.operation_kind === "purchase-usps-label" && row.status === "effect-applied");
  /** Treats the order's labels as real ones, as `buyReal` does. */
  const real = (test: Test, id: string) => {
    for (const row of test.ledger.at(id))
      test.ledger.rows.set(row.operation_id, { ...row, provider_mode: "production" });
  };
  const slip = async (test: Test, attempt: string) =>
    ((await test.postage.documents(actor, context, attempt)) as PostageDocuments).packages[0]!;
  const teammate = {
    actor: { ...actor, userId: "usr_2", membershipId: "mem_2", sessionId: "sess_2" },
    context: { ...context, audit: { performedByUserId: "usr_2", forAccountId: seller } } as EventStoreContext,
  };

  it("is offered only for an order with a bought label, as a new purchase with its own price", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const early = await reviewAnother(test, id, "second-box");
    expect(early.preview).toMatchObject({
      canBuy: false,
      packageCount: 0,
      blocker: {
        code: "another-unavailable",
        reason: "Order order-1 has no label yet.",
        nextAction: "Buy its first label from your orders ready to ship.",
      },
    });
    expect(await test.postage.buy(actor, context, early.confirm)).toMatchObject({ error: "cannot_buy" });
    expect(test.provider.charges).toEqual([]);

    const first = await test.buyAll([id]);
    // The usual review still offers nothing for an order that has a label.
    expect(((await test.postage.preview(actor, context, [id])) as PostagePreview).excluded).toMatchObject([
      { code: "labeled" },
    ]);
    const { preview, confirm } = await reviewAnother(test, id, "second-box");
    expect(preview).toMatchObject({
      canBuy: true,
      packageCount: 1,
      totalCents: 499,
      excluded: [],
      another: { reason: "second-box", labelCount: 1 },
    });
    expect(preview.another!.notes).toEqual([
      "This is a new purchase. The label order order-1 already has stays bought.",
      "It goes to the order's address. To change that address, void the order's label first, then buy a new one.",
      "We don't know which cards go in this box, so its label has no insurance and its packing slip lists no cards.",
      "The price is for the weight of the whole order. Enter this box's weight to see its own price.",
      "We add each box's tracking number to the order on TCGplayer when you mark that box shipped. If TCGplayer doesn't show a number, that box says so.",
      "The buyer gets at most one shipping message, for the first box you mark shipped.",
    ]);
    const batch = (await test.postage.buy(actor, context, confirm)) as PostageBatch;
    expect(batch).toMatchObject({ boughtCount: 1, paidCents: 499, another: { reason: "second-box" } });
    expect(batch.attempt).not.toBe(first.preview.attempt);
    expect(test.provider.charges).toEqual([id, id]);
    expect(standing(test, id)).toHaveLength(2);
    // Asked for once more, it is a review of a third label, and says how many the order has.
    const third = await reviewAnother(test, id, "second-box");
    expect(third.preview.digest).not.toBe(preview.digest);
    expect(third.preview.another).toMatchObject({ labelCount: 2 });
    expect(third.preview.another!.notes[0]).toBe(
      "This is a new purchase. Order order-1 already has 2 labels, and they stay bought.",
    );
    expect(test.provider.charges).toEqual([id, id]);
    // The order keeps out of the usual review and the ready list while either label stands.
    expect(((await test.postage.preview(actor, context, [id])) as PostagePreview).excluded).toMatchObject([
      { code: "labeled" },
    ]);
  });

  it("returns the same label however often the same confirmed intent is sent", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    await test.buyAll([id]);
    const { confirm } = await reviewAnother(test, id, "replacement");
    // A double click, then a reload.
    await Promise.all([1, 2, 3].map(() => test.postage.buy(actor, context, confirm)));
    const again = (await test.postage.buy(actor, context, confirm)) as PostageBatch;
    const reread = (await test.postage.batch(actor, context, confirm.attempt)) as PostageBatch;
    expect(again).toMatchObject({ boughtCount: 1, packageCount: 1 });
    expect(reread.packages[0]!.labelReference).toBe(again.packages[0]!.labelReference);
    expect(test.provider.charges).toEqual([id, id]);
    expect(test.provider.shipmentsFor(id)).toBe(2);
    expect(standing(test, id)).toHaveLength(2);
  });

  it("keeps a review the wallet cannot cover as another label, with its reason, after funds were added", async () => {
    // The order's own label with its insurance takes the whole balance.
    const money = wallet(999);
    const test = setup({ funding: money.funding });
    const id = await test.accept("parcel");
    await test.buyAll([id]);
    const { preview: short } = await reviewAnother(test, id, "second-box");
    expect(short.funding).toMatchObject({ coversCount: 0, shortfallCents: 499 });
    money.add(499);
    const again = (await test.postage.resume(actor, context, short.attempt)) as PostagePreview;
    expect(again).toMatchObject({
      attempt: short.attempt,
      canBuy: true,
      packageCount: 1,
      another: { reason: "second-box", labelCount: 1 },
    });
    const confirm = { recordIds: [id], attempt: again.attempt, digest: again.digest };
    // Sent without its reason it is not the review that was shown, so it buys nothing.
    expect(await test.postage.buy(actor, context, confirm)).not.toHaveProperty("boughtCount");
    expect(test.provider.charges).toEqual([id]);
    expect(await test.postage.buy(actor, context, { ...confirm, another: { reason: "second-box" } })).toMatchObject({
      boughtCount: 1,
      another: { reason: "second-box" },
    });
    expect(test.provider.charges).toEqual([id, id]);
  });

  it("never buys again after a lost answer: Check finds the one label", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    await test.buyAll([id]);
    test.provider.setBehavior(() => "lost");
    const { preview, confirm, batch } = await buyAnother(test, id, "second-box");
    expect(batch).toMatchObject({ boughtCount: 0, checkingCount: 1 });
    test.provider.setBehavior(() => "buy");
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 0, checkingCount: 1 });
    expect(await test.check(preview.attempt, id)).toMatchObject({ boughtCount: 1, checkingCount: 0 });
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 1 });
    expect(test.provider.charges).toEqual([id, id]);
    expect(test.provider.shipmentsFor(id)).toBe(2);
  });

  it("refuses a teammate's intent while one is open, and a stale one once it is bought", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    await test.buyAll([id]);
    const mine = await reviewAnother(test, id, "second-box");
    const theirs = await reviewAnother(test, id, "second-box", teammate);
    test.provider.setBehavior(() => "lost");
    expect(await test.postage.buy(actor, context, mine.confirm)).toMatchObject({ checkingCount: 1 });
    test.provider.setBehavior(() => "buy");
    // Nobody knows yet whether the open one bought: nothing more is offered for the order.
    expect(await test.postage.buy(teammate.actor, teammate.context, theirs.confirm)).toMatchObject({
      error: "rates_changed",
      preview: { canBuy: false, blocker: { code: "another-unavailable" } },
    });
    expect((await reviewAnother(test, id, "replacement", teammate)).preview).toMatchObject({
      canBuy: false,
      blocker: {
        code: "another-unavailable",
        reason: "A label for order order-1 was started and isn't finished.",
        nextAction: "Open that purchase and finish it, or try again in a few minutes.",
      },
    });
    expect(await test.check(mine.preview.attempt, id)).toMatchObject({ boughtCount: 1 });
    // What the teammate reviewed is no longer how the order stands: they are shown it again first.
    expect(await test.postage.buy(teammate.actor, teammate.context, theirs.confirm)).toMatchObject({
      error: "rates_changed",
      preview: { canBuy: true, another: { labelCount: 2 } },
    });
    expect(test.provider.charges).toEqual([id, id]);
    expect(standing(test, id)).toHaveLength(2);
  });

  it("lets one of two intents confirmed from the same state buy, and closes the other", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    await test.buyAll([id]);
    const mine = await reviewAnother(test, id, "second-box");
    const theirs = await reviewAnother(test, id, "second-box", teammate);
    // Mine is confirmed, but its request ends before anything is bought.
    const read = test.records.getMockImplementation()!;
    test.records.mockImplementationOnce(read).mockImplementationOnce(async () => null);
    expect(await test.postage.buy(actor, context, mine.confirm)).toMatchObject({ boughtCount: 0, waitingCount: 1 });
    expect(await test.postage.buy(teammate.actor, teammate.context, theirs.confirm)).toMatchObject({ boughtCount: 1 });
    // Mine continues: the order's next label was bought elsewhere, so it buys nothing.
    expect(await test.postage.buy(actor, context, mine.confirm)).toMatchObject({
      boughtCount: 0,
      packages: [{ state: "not-bought", reason: "elsewhere" }],
    });
    expect(test.provider.charges).toEqual([id, id]);

    // Both sent at the same moment: whichever way it falls, one label more and no second.
    const fresh = setup();
    const other = await fresh.accept("parcel");
    await fresh.buyAll([other]);
    const a = await reviewAnother(fresh, other, "second-box");
    const b = await reviewAnother(fresh, other, "second-box", teammate);
    await Promise.all([
      fresh.postage.buy(actor, context, a.confirm),
      fresh.postage.buy(teammate.actor, teammate.context, b.confirm),
    ]);
    await fresh.postage.buy(actor, context, a.confirm);
    await fresh.postage.buy(teammate.actor, teammate.context, b.confirm);
    expect(fresh.provider.charges).toEqual([other, other]);
    expect(standing(fresh, other)).toHaveLength(2);
  });

  it("is not offered while the first label is being checked or the carrier has not answered a void", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    test.provider.setBehavior(() => "lost");
    const first = await test.buyAll([id]);
    expect(first.batch).toMatchObject({ checkingCount: 1 });
    test.provider.setBehavior(() => "buy");
    expect((await reviewAnother(test, id, "replacement")).preview).toMatchObject({
      canBuy: false,
      blocker: { code: "another-unavailable" },
    });
    expect(await slip(test, first.preview.attempt)).not.toHaveProperty("canBuyAnother");
    await test.check(first.preview.attempt, id);
    expect(await slip(test, first.preview.attempt)).toMatchObject({ canBuyAnother: true });
    expect((await reviewAnother(test, id, "replacement")).preview).toMatchObject({ canBuy: true });

    test.provider.setRefund("unanswered");
    await test.postage.void(actor, context, first.preview.attempt, id);
    expect(await slip(test, first.preview.attempt)).toMatchObject({ void: "asking" });
    expect(await slip(test, first.preview.attempt)).not.toHaveProperty("canBuyAnother");
    expect((await reviewAnother(test, id, "replacement")).preview).toMatchObject({
      canBuy: false,
      blocker: {
        code: "another-unavailable",
        reason: "We have not heard back about voiding a label for order order-1.",
        nextAction: "Wait for the carrier's answer, then try again.",
      },
    });
    expect(test.provider.charges).toEqual([id]);
  });

  it("does not buy a confirmed intent once the labels it was reviewed with have changed", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    const { confirm } = await reviewAnother(test, id, "replacement");
    const read = test.records.getMockImplementation()!;
    test.records.mockImplementationOnce(read).mockImplementationOnce(async () => null);
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ waitingCount: 1 });
    // The label it was to replace is given up before the purchase starts.
    await test.postage.void(actor, context, first.preview.attempt, id);
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({
      boughtCount: 0,
      packages: [{ state: "not-bought", reason: "changed" }],
    });
    expect(test.provider.charges).toEqual([id]);
    // The order has no label now, so its next one is a first label again.
    expect((await test.buyAll([id])).batch).toMatchObject({ boughtCount: 1 });
  });

  it("does not buy a confirmed intent while the carrier is asked to take the first label back", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    const { confirm } = await reviewAnother(test, id, "second-box");
    const read = test.records.getMockImplementation()!;
    test.records.mockImplementationOnce(read).mockImplementationOnce(async () => null);
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ waitingCount: 1 });
    // The order's labels are the same ones, but the carrier has not said whether the first stands.
    test.provider.setRefund("unanswered");
    await test.postage.void(actor, context, first.preview.attempt, id);
    expect(await slip(test, first.preview.attempt)).toMatchObject({ void: "asking" });
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({
      boughtCount: 0,
      packages: [{ state: "not-bought", reason: "changed" }],
    });
    expect(test.provider.charges).toEqual([id]);
  });

  it("keeps each label's void and money apart, and charges each label once", async () => {
    const funds = wallet(5_000);
    const test = setup({ funding: funds.funding });
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    const second = await buyAnother(test, id, "second-box");
    await test.postage.buy(actor, context, second.confirm);
    // The order's own label pays for insurance as well. A box more has none.
    expect([...funds.settled.values()]).toEqual([999, 499]);
    expect(funds.available()).toBe(5_000 - 1_498);
    expect(new Set(funds.settled.keys()).size).toBe(2);

    // Giving up one label says nothing about the other.
    await test.postage.void(actor, context, second.preview.attempt, id);
    expect(await slip(test, second.preview.attempt)).toMatchObject({ state: "not-bought", void: "test" });
    expect(await slip(test, first.preview.attempt)).toMatchObject({ state: "bought", canVoid: true });
    expect(standing(test, id)).toHaveLength(1);
    // With one label standing again, another can be bought, as a new intent.
    expect((await buyAnother(test, id, "second-box")).batch).toMatchObject({ boughtCount: 1 });
    expect(test.provider.charges).toEqual([id, id, id]);
  });

  it("ships a second box on its own, with its own tracking number, and marks the order shipped once", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    const second = await buyAnother(test, id, "second-box");
    real(test, id);
    const one = await slip(test, first.preview.attempt);
    const two = await slip(test, second.preview.attempt);
    expect(one).toMatchObject({ recordId: id, packageId: id, canShip: true, canBuyAnother: true });
    expect(two).toMatchObject({ recordId: id, canShip: true, another: "second-box" });
    expect(two.packageId).not.toBe(id);
    expect(one).not.toHaveProperty("replaced");

    const shipFirst = { attempt: first.preview.attempt, packageIds: [id] };
    const shipSecond = { attempt: second.preview.attempt, packageIds: [two.packageId!] };
    expect(await test.packages.ship(actor, context, shipFirst)).toEqual({ shipped: 1, left: [] });
    // The order is marked shipped now. Its second box still ships, and nothing more can be bought.
    expect(await slip(test, second.preview.attempt)).toMatchObject({ canShip: true, shipped: false });
    expect(await slip(test, second.preview.attempt)).not.toHaveProperty("canBuyAnother");
    expect(await test.postage.preview(actor, context, [id], [], {}, undefined, {}, { reason: "second-box" })).toEqual({
      error: "selection_unavailable",
    });
    await Promise.all([test.packages.ship(actor, context, shipSecond), test.packages.ship(actor, context, shipSecond)]);
    expect(await test.packages.ship(actor, context, shipSecond)).toEqual({ shipped: 1, left: [] });
    expect(await test.packages.ship(actor, context, shipFirst)).toEqual({ shipped: 1, left: [] });

    const events = (await test.store.readAll()).filter((event) =>
      /channel-package\.dispatched|record\.dispatched/.test(event.eventType),
    );
    const boxes = events.filter((event) => event.eventType === "fulfillment.channel-package.dispatched");
    expect(events.filter((event) => event.eventType.includes("record.dispatched"))).toHaveLength(1);
    expect(boxes.map((event) => event.streamId)).toEqual([
      channelPackageStream(id),
      channelPackageStream(two.packageId!),
    ]);
    // Each box tells the marketplace its own number, as its own message to send.
    const sent = boxes.map((event) => {
      const payload = event.payload as { trackingIdentifier: string; members: { kind: string; attemptKey: string }[] };
      return { tracking: payload.trackingIdentifier, ...payload.members[0]! };
    });
    expect(sent.map((box) => box.kind)).toEqual(["tracking", "tracking"]);
    expect(new Set(sent.map((box) => box.tracking)).size).toBe(2);
    expect(new Set(sent.map((box) => box.attemptKey)).size).toBe(2);
    expect(await slip(test, first.preview.attempt)).toMatchObject({ shipped: true });
    expect(await slip(test, second.preview.attempt)).toMatchObject({ shipped: true });
  });

  it("never ships a label that was replaced, until the replacement is given up", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    const second = await buyAnother(test, id, "replacement");
    expect(second.preview.another!.notes).toEqual([
      "This is a new purchase. The label order order-1 already has stays bought until you void it.",
      "It goes to the order's address. To change that address, void the order's label first, then buy a new one.",
      "TCGplayer gets only the new label's tracking number, when you mark it shipped.",
      "The buyer gets at most one shipping message.",
    ]);
    real(test, id);
    const old = await slip(test, first.preview.attempt);
    expect(old).toMatchObject({ replaced: true, state: "bought" });
    expect(old).not.toHaveProperty("canShip");
    expect(old).not.toHaveProperty("canBuyAnother");
    expect(await test.packages.ship(actor, context, { attempt: first.preview.attempt, packageIds: [id] })).toEqual({
      shipped: 0,
      left: [{ packageId: id, reason: "changed" }],
    });
    // With two labels standing, a third can only be a box of its own: which label it replaced would not be known.
    expect((await reviewAnother(test, id, "replacement")).preview).toMatchObject({
      canBuy: false,
      blocker: { code: "another-unavailable" },
    });

    const other = setup();
    const again = await other.accept("parcel");
    const kept = await other.buyAll([again]);
    const given = await buyAnother(other, again, "replacement");
    await other.postage.void(actor, context, given.preview.attempt, again);
    real(other, again);
    expect(await slip(other, kept.preview.attempt)).toMatchObject({ canShip: true });
    expect(await slip(other, kept.preview.attempt)).not.toHaveProperty("replaced");
    expect(await other.packages.ship(actor, context, { attempt: kept.preview.attempt, packageIds: [again] })).toEqual({
      shipped: 1,
      left: [],
    });
  });

  it("never lets an older first-label batch buy beside another label that still stands", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const older = await test.confirm([id]);
    const newer = await test.confirm([id]);
    // The older batch is confirmed, but its request ends before anything is bought.
    const read = test.records.getMockImplementation()!;
    test.records.mockImplementationOnce(read).mockImplementationOnce(async () => null);
    expect(await test.postage.buy(actor, context, older.input)).toMatchObject({ boughtCount: 0, waitingCount: 1 });
    expect(await test.postage.buy(actor, context, newer.input)).toMatchObject({ boughtCount: 1 });
    await buyAnother(test, id, "second-box");
    // The first label is given up. The second box's label still stands.
    await test.postage.void(actor, context, newer.preview.attempt, id);
    expect(standing(test, id)).toHaveLength(1);
    // The older batch continues, as its open page does by itself.
    expect(await test.postage.buy(actor, context, older.input)).toMatchObject({
      boughtCount: 0,
      packages: [{ state: "not-bought", reason: "elsewhere" }],
    });
    expect(test.provider.charges).toEqual([id, id]);
    expect(standing(test, id)).toHaveLength(1);
  });

  it("never lets an older combined batch buy a label for an order whose other label still stands", async () => {
    const test = setup({ combine: true });
    const a = await test.accept();
    const b = await test.accept();
    const both = await test.confirm([a, b]);
    expect(both.preview.packages).toMatchObject([{ recordId: a, combined: true }]);
    const single = await test.confirm([b]);
    const read = test.records.getMockImplementation()!;
    test.records.mockImplementationOnce(read).mockImplementationOnce(async () => null);
    expect(await test.postage.buy(actor, context, both.input)).toMatchObject({ boughtCount: 0, waitingCount: 1 });
    expect(await test.postage.buy(actor, context, single.input)).toMatchObject({ boughtCount: 1 });
    await buyAnother(test, b, "second-box");
    await test.postage.void(actor, context, single.preview.attempt, b);
    expect(standing(test, b)).toHaveLength(1);
    // The combined batch continues: one of its orders has a label it never showed the seller.
    expect(await test.postage.buy(actor, context, both.input)).toMatchObject({
      boughtCount: 0,
      packages: [{ state: "not-bought", reason: "elsewhere" }],
    });
    expect(test.provider.charges).toEqual([b, b]);
    expect(standing(test, a)).toHaveLength(0);
    expect(standing(test, b)).toHaveLength(1);
    // Neither order is left held by the batch that bought nothing.
    expect(test.ledger.at(a).filter((row) => row.status !== "failed-safe")).toEqual([]);
  });

  it("never ships a label while a purchase that replaces it is not settled", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    test.provider.setBehavior(() => "lost");
    const second = await buyAnother(test, id, "replacement");
    expect(second.batch).toMatchObject({ boughtCount: 0, checkingCount: 1 });
    test.provider.setBehavior(() => "buy");
    real(test, id);
    // Nobody knows yet whether the replacement was bought: the label it replaces does not ship.
    const old = await slip(test, first.preview.attempt);
    expect(old).toMatchObject({ state: "bought", replacing: true });
    expect(old).not.toHaveProperty("canShip");
    expect(old).not.toHaveProperty("canBuyAnother");
    const shipOld = { attempt: first.preview.attempt, packageIds: [id] };
    expect(await test.packages.ship(actor, context, shipOld)).toEqual({
      shipped: 0,
      left: [{ packageId: id, reason: "changed" }],
    });
    // The ledger itself refuses it, whatever a page read a moment ago.
    expect(
      test.ledger.shippable({
        tenantId: tenant,
        sellerAccountId: seller,
        keyDigest: packageKeyDigest(postageBatchId(seller, first.preview.attempt), id),
      }),
    ).toBe(false);
    expect(await test.check(second.preview.attempt, id)).toMatchObject({ boughtCount: 1 });
    real(test, id);
    expect(await slip(test, first.preview.attempt)).toMatchObject({ replaced: true });
    expect(await test.packages.ship(actor, context, shipOld)).toMatchObject({ shipped: 0 });
    const two = await slip(test, second.preview.attempt);
    expect(
      await test.packages.ship(actor, context, { attempt: second.preview.attempt, packageIds: [two.packageId!] }),
    ).toEqual({ shipped: 1, left: [] });
    const sent = (await test.store.readAll()).filter(
      (event) => event.eventType === "fulfillment.channel-package.dispatched",
    );
    expect(sent.map((event) => event.streamId)).toEqual([channelPackageStream(two.packageId!)]);
  });

  it("ships the first label again once an unsettled replacement turns out not to be bought", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    test.provider.setBehavior(() => "refuse-rate");
    const second = await buyAnother(test, id, "replacement");
    expect(second.batch).toMatchObject({ boughtCount: 0, packages: [{ state: "not-bought" }] });
    real(test, id);
    const old = await slip(test, first.preview.attempt);
    expect(old).toMatchObject({ canShip: true });
    expect(old).not.toHaveProperty("replacing");
    expect(await test.packages.ship(actor, context, { attempt: first.preview.attempt, packageIds: [id] })).toEqual({
      shipped: 1,
      left: [],
    });
    expect(test.provider.charges).toEqual([id]);
  });

  describe("a confirmed label whose purchase never started", () => {
    /** Confirms another label, and ends its request once the purchase is recorded, before it is claimed. */
    const recorded = async (test: Test, id: string, reason: Reason) => {
      const reviewed = await reviewAnother(test, id, reason);
      vi.spyOn(test.ledger.operations, "claimReserved").mockResolvedValueOnce(null);
      return { ...reviewed, batch: (await test.postage.buy(actor, context, reviewed.confirm)) as PostageBatch };
    };
    /** Confirms another label, and ends its request before anything is recorded. */
    const unrecorded = async (test: Test, id: string, reason: Reason) => {
      const reviewed = await reviewAnother(test, id, reason);
      const read = test.records.getMockImplementation()!;
      test.records.mockImplementationOnce(read).mockImplementationOnce(async () => null);
      return { ...reviewed, batch: (await test.postage.buy(actor, context, reviewed.confirm)) as PostageBatch };
    };
    const read = async (test: Test, attempt: string) =>
      (await test.postage.batch(actor, context, attempt)) as PostageBatch;
    const drop = async (test: Test, attempt: string) =>
      (await test.postage.drop(actor, context, attempt)) as PostageBatch;
    const minutes = 60_000;
    const expired = {
      state: "not-bought",
      reason: "expired",
      message:
        "Order order-1's label was not bought, and you were not charged. Its price was more than 15 minutes old.",
      nextAction: "Review the price again to buy it.",
    };

    it("says nothing was bought however often it is read, and buys only when the seller asks", async () => {
      const test = setup();
      const id = await test.accept("parcel");
      const first = await test.buyAll([id]);
      const { preview, confirm, batch } = await recorded(test, id, "replacement");
      expect(batch).toMatchObject({
        boughtCount: 0,
        done: false,
        another: { reason: "replacement", unstarted: "current" },
      });
      // Its purchase is recorded, so the label it would replace does not ship. Reading buys nothing.
      for (let reads = 0; reads < 3; reads++)
        expect(await read(test, preview.attempt)).toMatchObject({ boughtCount: 0, another: { unstarted: "current" } });
      expect(await slip(test, first.preview.attempt)).toMatchObject({ replacing: true, replacementUnstarted: true });
      expect(test.provider.charges).toEqual([id]);
      expect(test.provider.shipmentsFor(id)).toBe(1);
      // The seller asks for it: the same confirmed intent, sent again while its review still stands.
      test.advance(14 * minutes);
      const bought = (await test.postage.buy(actor, context, confirm)) as PostageBatch;
      expect(bought).toMatchObject({ boughtCount: 1, done: true });
      expect(bought.another).toEqual({ reason: "replacement" });
      expect(test.provider.charges).toEqual([id, id]);
      expect(await slip(test, first.preview.attempt)).not.toHaveProperty("replacementUnstarted");
      // A bought label is not dropped: the seller is told, and both labels stand.
      const kept = await drop(test, preview.attempt);
      expect(kept).toMatchObject({ boughtCount: 1 });
      expect(kept.notices).toEqual([
        {
          code: "drop-refused",
          message: "This label was already being bought, so it was not dropped.",
          nextAction: "Check below how it stands. If it was bought and you don't need it, void it.",
        },
      ]);
      expect(standing(test, id)).toHaveLength(2);
    });

    it("drops it when the seller says so, and the label it would have replaced ships again", async () => {
      const money = wallet(100_000);
      const test = setup({ funding: money.funding });
      const id = await test.accept("parcel");
      const first = await test.buyAll([id]);
      const { preview, confirm } = await recorded(test, id, "replacement");
      const label = {
        tenantId: tenant,
        sellerAccountId: seller,
        keyDigest: packageKeyDigest(postageBatchId(seller, first.preview.attempt), id),
      };
      expect(test.ledger.shippable(label)).toBe(false);
      const dropped = await drop(test, preview.attempt);
      expect(dropped).toMatchObject({
        boughtCount: 0,
        notBoughtCount: 1,
        done: true,
        notices: [],
        packages: [
          {
            state: "not-bought",
            reason: "dropped",
            message: "This purchase was dropped, so order order-1's label was not bought. You were not charged.",
            nextAction: "Review it again if you still need another label.",
          },
        ],
      });
      expect(dropped.another).toEqual({ reason: "replacement" });
      expect(test.ledger.at(id).map((row) => [row.status, row.closed_reason])).toEqual([
        ["effect-applied", null],
        ["failed-safe", "seller-dropped"],
      ]);
      expect(test.ledger.shippable(label)).toBe(true);
      // Dropped once more, or sent again after it was dropped: nothing more happens.
      expect(await drop(test, preview.attempt)).toMatchObject({ notBoughtCount: 1, notices: [] });
      expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 0, notBoughtCount: 1 });
      expect(test.provider.charges).toEqual([id]);
      expect(test.provider.shipmentsFor(id)).toBe(1);
      expect(money.settled.size).toBe(1);
      real(test, id);
      const old = await slip(test, first.preview.attempt);
      expect(old).toMatchObject({ canShip: true });
      expect(old).not.toHaveProperty("replacing");
      expect(await test.packages.ship(actor, context, { attempt: first.preview.attempt, packageIds: [id] })).toEqual({
        shipped: 1,
        left: [],
      });
    });

    it("drops one that recorded nothing, so that sending it again buys nothing", async () => {
      const test = setup();
      const id = await test.accept("parcel");
      await test.buyAll([id]);
      const { preview, confirm, batch } = await unrecorded(test, id, "second-box");
      expect(batch).toMatchObject({ waitingCount: 1, another: { reason: "second-box", unstarted: "current" } });
      expect(test.ledger.at(id)).toHaveLength(1);
      expect(await drop(test, preview.attempt)).toMatchObject({
        done: true,
        packages: [{ state: "not-bought", reason: "dropped" }],
      });
      expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 0, notBoughtCount: 1 });
      expect(test.provider.charges).toEqual([id]);
      // The order can still get another label, from a new review.
      expect((await buyAnother(test, id, "second-box")).batch).toMatchObject({ boughtCount: 1 });
      expect(test.provider.charges).toEqual([id, id]);
    });

    it.each(["drop", "purchase"] as const)(
      "ends one way only when a drop and a purchase are asked for together, the %s first",
      async (lead) => {
        const test = setup();
        const id = await test.accept("parcel");
        await test.buyAll([id]);
        const { preview, confirm } = await recorded(test, id, "replacement");
        const buy = () => test.postage.buy(actor, context, confirm);
        await Promise.all(
          lead === "drop" ? [drop(test, preview.attempt), buy()] : [buy(), drop(test, preview.attempt)],
        );
        const after = await read(test, preview.attempt);
        const labels = standing(test, id).length;
        expect(after.done).toBe(true);
        expect(after.boughtCount).toBe(labels - 1);
        expect(test.provider.charges).toHaveLength(labels);
        // Whatever is sent afterwards changes nothing.
        await buy();
        await drop(test, preview.attempt);
        expect(standing(test, id)).toHaveLength(labels);
        expect(test.provider.charges).toHaveLength(labels);
      },
    );

    it("never buys from a confirmation whose purchase had not started 15 minutes after it was made", async () => {
      const test = setup();
      const id = await test.accept("parcel");
      await test.buyAll([id]);
      const stale = await unrecorded(test, id, "second-box");
      // Meanwhile a second box is bought and given up: the order has the labels of that review again.
      const other = await buyAnother(test, id, "second-box");
      await test.postage.void(actor, context, other.preview.attempt, id);
      expect(standing(test, id)).toHaveLength(1);
      test.advance(16 * minutes);
      // Nothing was recorded, so nothing is in the way of a new review either.
      const closed = await read(test, stale.preview.attempt);
      expect(closed).toMatchObject({ boughtCount: 0, done: true, packages: [expired] });
      expect(closed.another).toEqual({ reason: "second-box" });
      expect(await test.postage.buy(actor, context, stale.confirm)).toMatchObject({
        boughtCount: 0,
        packages: [expired],
      });
      expect(test.provider.charges).toEqual([id, id]);
      expect(standing(test, id)).toHaveLength(1);
      expect((await buyAnother(test, id, "second-box")).batch).toMatchObject({ boughtCount: 1 });
    });

    it.each(["seller", "worker"] as const)(
      "closes a recorded one once its review is too old, when the %s comes to it",
      async (by) => {
        const test = setup();
        const id = await test.accept("parcel");
        const first = await test.buyAll([id]);
        const { preview, confirm } = await recorded(test, id, "replacement");
        test.advance(6 * minutes);
        // Its review still stands: the worker leaves it for the seller.
        expect(await test.postage.settlePurchases()).toMatchObject({ checked: 0 });
        test.advance(10 * minutes);
        expect(await read(test, preview.attempt)).toMatchObject({ done: false, another: { unstarted: "expired" } });
        expect(await slip(test, first.preview.attempt)).toMatchObject({ replacing: true, replacementUnstarted: true });
        if (by === "seller")
          expect(await test.postage.buy(actor, context, confirm)).toMatchObject({
            boughtCount: 0,
            packages: [expired],
          });
        else
          expect(await test.postage.settlePurchases()).toEqual({
            checked: 1,
            finished: 1,
            waiting: 0,
            failed: 0,
            problems: [],
          });
        const closed = await read(test, preview.attempt);
        expect(closed).toMatchObject({ done: true, packages: [expired] });
        expect(closed.another).toEqual({ reason: "replacement" });
        expect(test.ledger.at(id).at(-1)).toMatchObject({ status: "failed-safe", closed_reason: "review-expired" });
        expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 0 });
        expect(await test.postage.settlePurchases()).toMatchObject({ checked: 0 });
        expect(test.provider.charges).toEqual([id]);
        expect(test.provider.shipmentsFor(id)).toBe(1);
        real(test, id);
        const old = await slip(test, first.preview.attempt);
        expect(old).toMatchObject({ canShip: true });
        expect(old).not.toHaveProperty("replacing");
      },
    );

    it("never buys for a page that continues it without saying it is another label", async () => {
      const test = setup();
      const id = await test.accept("parcel");
      await test.buyAll([id]);
      const { preview, confirm } = await recorded(test, id, "replacement");
      const { another: _another, ...older } = confirm;
      expect(await test.postage.buy(actor, context, older)).toEqual({ error: "selection_unavailable" });
      expect(await read(test, preview.attempt)).toMatchObject({ boughtCount: 0, another: { unstarted: "current" } });
      expect(test.provider.charges).toEqual([id]);
      expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 1 });
    });

    it("starts nothing when the confirmation grew too old while its purchase was being recorded", async () => {
      const test = setup();
      const id = await test.accept("parcel");
      await test.buyAll([id]);
      const { preview, confirm } = await unrecorded(test, id, "replacement");
      test.advance(15 * minutes - 1);
      const reserve = test.ledger.operations.reserve;
      vi.spyOn(test.ledger.operations, "reserve").mockImplementationOnce(async (input) => {
        test.advance(2);
        // The seller drops it here: nothing is recorded, so they are told it was not bought.
        expect(await drop(test, preview.attempt)).toMatchObject({ notices: [], packages: [expired] });
        return reserve(input);
      });
      expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 0, packages: [expired] });
      expect(test.ledger.at(id).at(-1)).toMatchObject({ status: "failed-safe", closed_reason: "review-expired" });
      expect(test.provider.charges).toEqual([id]);
    });

    it.each(["dropped", "still open"] as const)(
      "gives a hold back when the wallet answers late only if the purchase is closed: %s",
      async (fate) => {
        const money = wallet(100_000);
        let late: (() => Promise<unknown>) | undefined;
        const funding: ChannelLabelFunding = {
          ...money.funding,
          async reserve(hold) {
            const meanwhile = late;
            late = undefined;
            await meanwhile?.();
            return money.funding.reserve(hold);
          },
        };
        const test = setup({ funding });
        const id = await test.accept("parcel");
        await test.buyAll([id]);
        const before = money.available();
        const { preview, confirm } = await recorded(test, id, "replacement");
        late = async () => {
          test.advance(61_000);
          if (fate === "dropped") expect(await drop(test, preview.attempt)).toMatchObject({ notBoughtCount: 1 });
        };
        const batch = (await test.postage.buy(actor, context, confirm)) as PostageBatch;
        const row = test.ledger.at(id).at(-1)!;
        expect(money.holds.has(row.operation_id)).toBe(true);
        expect(test.provider.charges).toEqual([id]);
        if (fate === "dropped") {
          expect(batch).toMatchObject({ boughtCount: 0, notBoughtCount: 1 });
          expect(row.status).toBe("failed-safe");
          expect(money.available()).toBe(before);
          return;
        }
        // The next request buys on the same hold.
        expect(money.released.has(row.operation_id)).toBe(false);
        expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 1 });
        expect(test.provider.charges).toEqual([id, id]);
      },
    );

    it("says it was not bought while its money is still on the way back, and finishes closing when asked again", async () => {
      const money = wallet(100_000);
      let down = true;
      const test = setup({
        funding: {
          ...money.funding,
          async release(hold) {
            if (down) throw new Error("wallet unavailable");
            return money.funding.release(hold);
          },
        },
      });
      const id = await test.accept("parcel");
      await test.buyAll([id]);
      const { preview } = await recorded(test, id, "replacement");
      const notBought = { boughtCount: 0, buyingCount: 0, done: true, packages: [{ reason: "dropped" }] };
      const closing = await drop(test, preview.attempt);
      expect(closing).toMatchObject({ ...notBought, notices: [] });
      expect(closing.another).toEqual({ reason: "replacement" });
      expect(await read(test, preview.attempt)).toMatchObject(notBought);
      expect(test.ledger.at(id).at(-1)).toMatchObject({ status: "reserved", closed_reason: "seller-dropped" });
      // Until then no other label is bought in its place, and the review says what to do.
      expect((await reviewAnother(test, id, "replacement")).preview).toMatchObject({
        canBuy: false,
        blocker: { nextAction: "Open that purchase and finish it, or try again in a few minutes." },
      });
      down = false;
      expect(await drop(test, preview.attempt)).toMatchObject(notBought);
      expect(test.ledger.at(id).at(-1)).toMatchObject({ status: "failed-safe", closed_reason: "seller-dropped" });
      expect((await buyAnother(test, id, "replacement")).batch).toMatchObject({ boughtCount: 1 });
    });

    it("charges a label bought by a request that stopped before the charge when the seller checks it", async () => {
      const money = wallet(100_000);
      let down = false;
      const test = setup({
        funding: {
          ...money.funding,
          async settle(hold, label) {
            if (down) throw new Error("wallet unavailable");
            return money.funding.settle(hold, label);
          },
        },
      });
      const id = await test.accept("parcel");
      await test.buyAll([id]);
      const { preview, confirm } = await reviewAnother(test, id, "replacement");
      down = true;
      await expect(test.postage.buy(actor, context, confirm)).rejects.toThrow("wallet unavailable");
      down = false;
      test.advance(61_000);
      const open = await read(test, preview.attempt);
      expect(open).toMatchObject({ buyingCount: 1, done: false });
      expect(open.another).toEqual({ reason: "replacement" });
      expect(await test.check(preview.attempt, id)).toMatchObject({ boughtCount: 1, done: true });
      expect(money.settled.size).toBe(2);
      expect(test.provider.charges).toEqual([id, id]);
    });

    it("never buys a purchase that was recorded without what it buys", async () => {
      const test = setup();
      const id = await test.accept("parcel");
      await test.buyAll([id]);
      const { confirm } = await recorded(test, id, "replacement");
      // A drop that stopped right after it recorded the purchase leaves only this much of it.
      const row = test.ledger.at(id).at(-1)!;
      const { batch } = row.request_json as { batch: string };
      test.ledger.rows.set(row.operation_id, {
        ...row,
        request_json: { batch, subjectId: id, another: "replacement" },
      });
      expect(await test.postage.buy(actor, context, confirm)).toMatchObject({
        boughtCount: 0,
        packages: [{ state: "not-bought", reason: "changed" }],
      });
      expect(test.provider.charges).toEqual([id]);
      expect(test.provider.shipmentsFor(id)).toBe(1);
    });

    it("drops nothing but another label, and only for the seller who confirmed it", async () => {
      const test = setup();
      const id = await test.accept("parcel");
      const first = await test.buyAll([id]);
      const { preview } = await recorded(test, id, "second-box");
      expect(await test.postage.drop(actor, context, first.preview.attempt)).toEqual({
        error: "selection_unavailable",
      });
      expect(await test.postage.drop(actor, context, randomUUID())).toBeNull();
      const stranger = { ...actor, accountId: "acc_other" };
      const theirs = { ...context, audit: { performedByUserId: actor.userId, forAccountId: "acc_other" } };
      expect(await test.postage.drop(stranger, theirs as EventStoreContext, preview.attempt)).toBeNull();
      expect(await read(test, preview.attempt)).toMatchObject({ another: { unstarted: "current" } });
      expect(standing(test, id)).toHaveLength(1);
    });
  });

  it("has the worker finish another label's purchase that no request finished: charged once, never bought again", async () => {
    const money = wallet(100_000);
    let down = false;
    const funding: ChannelLabelFunding = {
      ...money.funding,
      async settle(hold, label) {
        if (down) throw new Error("wallet unavailable");
        return money.funding.settle(hold, label);
      },
    };
    const test = setup({ funding });
    const id = await test.accept("parcel");
    await test.buyAll([id]);
    const { confirm } = await reviewAnother(test, id, "second-box");
    down = true;
    await expect(test.postage.buy(actor, context, confirm)).rejects.toThrow("wallet unavailable");
    down = false;
    const open = test.ledger.at(id).find((row) => row.status === "provider-succeeded")!;
    expect(open.target_key).toContain(":another:");
    expect(money.settled.size).toBe(1);
    test.advance(6 * 60_000);

    expect(await test.postage.settlePurchases()).toEqual({
      checked: 1,
      finished: 1,
      waiting: 0,
      failed: 0,
      problems: [],
    });
    expect(test.ledger.rows.get(open.operation_id)).toMatchObject({ status: "effect-applied" });
    expect([...money.settled.keys()]).toContain(open.operation_id);
    expect(money.settled.size).toBe(2);
    // The seller comes back to the same label, and the next pass finds nothing left.
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 1, done: true });
    test.advance(10 * 60_000);
    expect(await test.postage.settlePurchases()).toMatchObject({ checked: 0 });
    expect(money.settled.size).toBe(2);
    expect(test.provider.charges).toEqual([id, id]);
    expect(standing(test, id)).toHaveLength(2);
  });

  it("ships the first label again once the worker closes a replacement the carrier refunded uncharged", async () => {
    const money = wallet(100_000);
    const test = setup({ funding: money.funding });
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    test.provider.setBehavior(() => "lost");
    const second = await buyAnother(test, id, "replacement");
    expect(second.batch).toMatchObject({ boughtCount: 0, checkingCount: 1 });
    test.provider.setBehavior(() => "buy");
    expect(await slip(test, first.preview.attempt)).toMatchObject({ replacing: true });
    // The carrier took the replacement back before anyone was charged for it.
    test.provider.setStandingRefund("refunded");
    test.advance(6 * 60_000);
    const pass = await test.postage.settlePurchases();
    expect(pass).toMatchObject({ checked: 1, finished: 1, failed: 0 });
    expect(pass.problems).toMatchObject([{ recordId: id, problem: "label-refunded" }]);
    expect(money.settled.size).toBe(1);
    expect(standing(test, id)).toHaveLength(1);

    real(test, id);
    const old = await slip(test, first.preview.attempt);
    expect(old).toMatchObject({ canShip: true });
    expect(old).not.toHaveProperty("replacing");
    expect(old).not.toHaveProperty("replaced");
    expect(await test.packages.ship(actor, context, { attempt: first.preview.attempt, packageIds: [id] })).toEqual({
      shipped: 1,
      left: [],
    });
    // Sent again, the closed intent buys nothing.
    await test.postage.buy(actor, context, second.confirm);
    expect(test.provider.charges).toEqual([id, id]);
    expect(standing(test, id)).toHaveLength(1);
  });

  it("does not buy a replacement for a label marked shipped just before its purchase began", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    real(test, id);
    const { confirm } = await reviewAnother(test, id, "replacement");
    // The seller marks the first label shipped in another tab, after this purchase read the order
    // and before it holds anything.
    const reserve = test.ledger.operations.reserve;
    const shipFirst = { attempt: first.preview.attempt, packageIds: [id] };
    let shipped: unknown;
    vi.spyOn(test.ledger.operations, "reserve").mockImplementationOnce(async (input) => {
      shipped = await test.packages.ship(actor, context, shipFirst);
      return reserve(input);
    });
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({
      boughtCount: 0,
      packages: [{ state: "not-bought", reason: "changed" }],
    });
    expect(shipped).toEqual({ shipped: 1, left: [] });
    expect(test.provider.charges).toEqual([id]);
    expect(test.provider.shipmentsFor(id)).toBe(1);
  });

  it("refuses to ship the first label once a replacement holds it, and buys the replacement", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    real(test, id);
    const { preview, confirm } = await reviewAnother(test, id, "replacement");
    // Marked shipped from a page read before the replacement was confirmed, while it is claimed.
    const claim = test.ledger.operations.claimReserved;
    const label = {
      tenantId: tenant,
      sellerAccountId: seller,
      keyDigest: packageKeyDigest(postageBatchId(seller, first.preview.attempt), id),
    };
    let shippable: unknown;
    vi.spyOn(test.ledger.operations, "claimReserved").mockImplementationOnce(async (operation) => {
      shippable = test.ledger.shippable(label);
      return claim(operation);
    });
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ boughtCount: 1 });
    expect(shippable).toBe(false);
    expect(test.provider.charges).toEqual([id, id]);
    expect(preview.attempt).not.toBe(first.preview.attempt);
  });

  it("offers no second box for an eBay order, and sends exactly one number for one it replaces a label on", async () => {
    const test = setup();
    const id = await test.accept("parcel", { providerKey: "ebay", label: "tracked" });
    const first = await test.buyAll([id]);
    expect(first.batch).toMatchObject({ boughtCount: 1 });
    const box = await reviewAnother(test, id, "second-box");
    expect(box.preview).toMatchObject({
      canBuy: false,
      packageCount: 0,
      blocker: {
        code: "another-unavailable",
        reason: "A second box can't be bought here for an eBay order.",
        nextAction:
          "A second tracking number sent to eBay would replace the first. Buy the second box's label on eBay.",
      },
    });
    expect(await test.postage.buy(actor, context, box.confirm)).toMatchObject({ error: "cannot_buy" });
    expect((await slip(test, first.preview.attempt)).anotherReasons).toEqual(["replacement"]);

    const second = await buyAnother(test, id, "replacement");
    expect(second.preview.another!.notes).toEqual([
      "This is a new purchase. The label order order-1 already has stays bought until you void it.",
      "It goes to the order's address. To change that address, void the order's label first, then buy a new one.",
      "eBay gets only the new label's tracking number, when you mark it shipped.",
    ]);
    expect(second.batch).toMatchObject({ boughtCount: 1 });
    // Two labels stand now. eBay takes one number, so the advice is never to buy a label for another box.
    expect((await reviewAnother(test, id, "replacement")).preview.blocker).toEqual({
      code: "another-unavailable",
      reason: "Order order-1 has more than one label, so a new one can't replace just one of them.",
      nextAction: "Void the label you don't need, then try again.",
    });
    real(test, id);
    // Of the two labels only the one that stands unreplaced can be marked shipped, whatever is asked.
    const two = await slip(test, second.preview.attempt);
    const shipOld = { attempt: first.preview.attempt, packageIds: [id] };
    const shipNew = { attempt: second.preview.attempt, packageIds: [two.packageId!] };
    expect(await test.packages.ship(actor, context, shipOld)).toMatchObject({ shipped: 0 });
    expect(await test.packages.ship(actor, context, shipNew)).toEqual({ shipped: 1, left: [] });
    expect(await test.packages.ship(actor, context, shipOld)).toMatchObject({ shipped: 0 });
    // Neither label can be given up or replaced once the order is marked shipped with the new one.
    expect(await test.postage.void(actor, context, second.preview.attempt, id)).toEqual({ error: "not_voidable" });
    expect((await reviewAnother(test, id, "replacement")).preview).not.toMatchObject({ canBuy: true });
    const sent = (await test.store.readAll()).filter(
      (event) => event.eventType === "fulfillment.channel-package.dispatched",
    );
    expect(sent).toHaveLength(1);
    expect((sent[0]!.payload as { trackingIdentifier: string }).trackingIdentifier).toBe(
      second.batch.packages[0]!.trackingIdentifier,
    );
  });

  it("leaves a replaced label out of its batch's sheet and count, and says which batch replaced it", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    const before = (await test.postage.documents(actor, context, first.preview.attempt)) as PostageDocuments;
    expect(before).toMatchObject({ sheets: [{ size: "4x6", mode: "test", count: 1 }], testLabelCount: 1 });
    const second = await buyAnother(test, id, "replacement");
    const after = (await test.postage.documents(actor, context, first.preview.attempt)) as PostageDocuments;
    // The label keeps its own link for a seller who gives the replacement up, and prints nowhere else.
    expect(after.packages[0]).toMatchObject({ replaced: true, replacedBy: second.preview.attempt });
    expect(after.packages[0]!.labelUrl).toBeTruthy();
    expect(after.sheets).toEqual([]);
    expect(await test.postage.labels(actor, context, first.preview.attempt, "4x6", "test")).toEqual({
      error: "no_labels",
    });
    expect(await test.postage.labels(actor, context, second.preview.attempt, "4x6", "test")).toMatchObject({
      count: 1,
    });
    real(test, id);
    expect(await test.postage.documents(actor, context, first.preview.attempt)).toMatchObject({
      labelCount: 0,
      labelsReady: false,
    });
    expect(await test.postage.documents(actor, context, second.preview.attempt)).toMatchObject({
      labelCount: 1,
      labelsReady: true,
    });
  });

  it("buys a box more with no insurance and no cards on its slip, and a replacement insured as the first", async () => {
    const insure = (test: Test) =>
      test.resolvers.postagePolicyResolver.mockImplementation(async () => ({
        ...defaultPostagePolicy,
        insuranceRequiredDeclaredValueAmount: 1,
      }));
    const insured = (test: Test) =>
      vi.mocked(test.provider.provider.buyUspsShipment!).mock.calls.map(([request]) => request.insuranceAmount ?? null);
    const cards = {
      channelSoldSkuResolver: (_: unknown, lines: readonly unknown[]) => lines.map(() => "101"),
      channelPickProductResolver: async (_: unknown, products: readonly Record<string, unknown>[]) =>
        products.map((product) => ({ ...product, setName: "Neo Discovery", number: "13/75" })),
    } as never;
    const test = setup({ cards });
    insure(test);
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    expect(insured(test)).toHaveLength(1);
    expect(insured(test)[0]).toBeTruthy();
    const second = await buyAnother(test, id, "second-box");
    expect(second.batch).toMatchObject({ boughtCount: 1 });
    // The order's value was insured with its first label. Nobody said what this box holds.
    expect(insured(test)[1]).toBeNull();
    const one = await slip(test, first.preview.attempt);
    const two = await slip(test, second.preview.attempt);
    expect(one.orders[0]!.lines).toHaveLength(1);
    expect(one).not.toHaveProperty("contentsNotListed");
    expect(two).toMatchObject({ contentsNotListed: true, orders: [{ lines: [] }] });
    // Its slip still names the sender its label was bought with.
    expect(two.shipFrom).toMatchObject({ line1: "2 Test St" });
    // Sent again, the confirmed box buys nothing more and stays as it was reviewed.
    expect(await test.postage.buy(actor, context, second.confirm)).toMatchObject({ boughtCount: 1 });
    expect(insured(test)).toHaveLength(2);

    const other = setup({ cards });
    insure(other);
    const again = await other.accept("parcel");
    await other.buyAll([again]);
    const replacement = await buyAnother(other, again, "replacement");
    expect(insured(other)[1]).toBe(insured(other)[0]);
    expect((await slip(other, replacement.preview.attempt)).orders[0]!.lines).toHaveLength(1);
  });

  it("promises no shipping message for a letter, which sends none", async () => {
    const test = setup();
    const id = await test.accept("letter");
    await test.buyAll([id]);
    for (const reason of ["replacement", "second-box"] as const) {
      const { preview } = await reviewAnother(test, id, reason);
      expect(preview).toMatchObject({ canBuy: true, packages: [{ mailpiece: "letter" }] });
      expect(preview.another!.notes.join(" ")).not.toMatch(/shipping message/);
      expect(preview.another!.notes).toContain(
        "This label is for a letter, which has no tracking number. TCGplayer is told the order shipped when you mark it shipped.",
      );
    }
  });

  it("ships both boxes of an order when they are marked shipped at the same moment", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    const second = await buyAnother(test, id, "second-box");
    real(test, id);
    const two = await slip(test, second.preview.attempt);
    expect(
      await Promise.all([
        test.packages.ship(actor, context, { attempt: first.preview.attempt, packageIds: [id] }),
        test.packages.ship(actor, context, { attempt: second.preview.attempt, packageIds: [two.packageId!] }),
      ]),
    ).toEqual([
      { shipped: 1, left: [] },
      { shipped: 1, left: [] },
    ]);
    const events = (await test.store.readAll()).map((event) => event.eventType);
    expect(events.filter((type) => type === "fulfillment.channel-package.dispatched")).toHaveLength(2);
    expect(events.filter((type) => type === "fulfillment.channel-fulfillment-record.dispatched")).toHaveLength(1);
  });

  it("plans another label with the seller's packing at its own review, and keeps it with the reason", async () => {
    const test = setup({ combine: true });
    const id = await test.accept("letter", { quantity: 20 });
    const first = await test.buyAll([id]);
    expect(first.preview.packages).toMatchObject([{ service: "GroundAdvantage" }]);
    expect(first.preview).not.toHaveProperty("preferences");
    // The seller then saves their own packing. One more label is planned with it, and says how it ships.
    test.prefer(preferred);
    const stale = await reviewAnother(test, id, "replacement");
    expect(stale.preview).toMatchObject({
      canBuy: true,
      preferences: preferred,
      packages: [{ service: "First", weightOunces: 2.6 }],
    });
    // A change saved after the review is one the seller did not review: nothing is bought.
    test.prefer({ ...preferred, maxLetterCards: 19 });
    expect(await test.postage.buy(actor, context, stale.confirm)).toMatchObject({ error: "rates_changed" });
    expect(test.provider.charges).toEqual([id]);

    test.prefer(preferred);
    const { preview, confirm } = await reviewAnother(test, id, "replacement");
    const batch = (await test.postage.buy(actor, context, confirm)) as PostageBatch;
    expect(batch).toMatchObject({ boughtCount: 1, another: { reason: "replacement" }, preferences: preferred });
    const [confirmed] = await readCompleteStream(test.store, {
      streamId: `fulfillment.channel-postage-batch-${batch.batch}`,
    });
    expect(confirmed!.payload).toMatchObject({ another: { reason: "replacement" }, preferences: preferred });
    // Whatever is saved later, the confirmed label stays the one reviewed, and is bought once.
    test.prefer({ ...preferred, maxLetterCards: 1, envelopeWeightOunces: 2 });
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({
      boughtCount: 1,
      done: true,
      preferences: preferred,
      packages: [{ service: "First", weightOunces: 2.6 }],
    });
    expect(test.provider.charges).toEqual([id, id]);
    // Each batch names its sender by the packing it was bought with, not the other's or today's.
    expect((await slip(test, preview.attempt)).shipFrom).toMatchObject({ name: "Synthetic Seller" });
    expect((await slip(test, first.preview.attempt)).shipFrom).toMatchObject({ name: "Synthetic Seller" });
  });

  it("buys another label with the service the seller chose at its review, or not at all", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    await test.buyAll([id]);
    const another = { reason: "replacement" as const };
    const plain = await reviewAnother(test, id, "replacement");
    expect(plain.preview.packages).toMatchObject([{ service: "GroundAdvantage", plannedService: "GroundAdvantage" }]);
    expect(plain.preview.packages[0]!.serviceChoices).toContain("Priority");
    const services = { [id]: "Priority" as const };
    const chosen = (await test.postage.preview(
      actor,
      context,
      [id],
      [],
      {},
      undefined,
      services,
      another,
    )) as PostagePreview;
    expect(chosen.packages).toMatchObject([{ service: "Priority", chosen: true }]);
    expect(chosen.digest).not.toBe(plain.preview.digest);
    const confirm = { recordIds: [id], attempt: chosen.attempt, digest: chosen.digest, another };
    // A confirmation that lost the choice is not the purchase the seller reviewed.
    expect(await test.postage.buy(actor, context, confirm)).toMatchObject({ error: "rates_changed" });
    expect(test.provider.charges).toEqual([id]);
    const batch = (await test.postage.buy(actor, context, { ...confirm, services })) as PostageBatch;
    expect(batch).toMatchObject({ boughtCount: 1, another, packages: [{ service: "Priority" }] });
    expect(test.provider.charges).toEqual([id, id]);
  });

  it("is not offered for a package that holds more than one order", async () => {
    const test = setup({ combine: true });
    const a = await test.accept();
    const b = await test.accept();
    const { preview } = await test.buyAll([a, b]);
    expect(await slip(test, preview.attempt)).not.toHaveProperty("canBuyAnother");
    for (const id of [a, b])
      expect((await reviewAnother(test, id, "second-box")).preview).toMatchObject({
        canBuy: false,
        blocker: {
          code: "another-unavailable",
          nextAction: "To change its label, void the label and buy a new one for its orders.",
        },
      });
    expect(test.provider.charges).toEqual([a]);
  });

  it("takes another label through the routes for one order and a known reason only", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const other = await test.accept("parcel");
    await test.buyAll([id]);
    const app = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", actor as never);
        c.set("context", context);
        await next();
      })
      .route("/p", createChannelPostageRoutes(test.postage));
    const post = (path: string, body: unknown) =>
      app.request("/p/" + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const bad of [
      { recordIds: [id], another: { reason: "spare" } },
      { recordIds: [id], another: "replacement" },
      { recordIds: [id], another: { reason: "replacement", count: 2 } },
      { recordIds: [id, other], another: { reason: "second-box" } },
      { recordIds: [id], another: { reason: "second-box" }, separate: [id] },
    ])
      expect((await post("preview", bad)).status, JSON.stringify(bad)).toBe(400);
    const reviewed = await post("preview", { recordIds: [id], another: { reason: "replacement" } });
    expect(reviewed.status).toBe(200);
    const preview = (await reviewed.json()) as PostagePreview;
    expect(preview).toMatchObject({ canBuy: true, another: { reason: "replacement", labelCount: 1 } });
    const confirm = { recordIds: [id], attempt: preview.attempt, digest: preview.digest };
    expect((await post("buy", { ...confirm, another: { reason: "spare" } })).status).toBe(400);
    // Confirming it as the other reason is not what was reviewed.
    const swapped = await post("buy", { ...confirm, another: { reason: "second-box" } });
    expect(swapped.status).toBe(409);
    expect(test.provider.charges).toEqual([id]);
    const bought = await post("buy", { ...confirm, another: { reason: "replacement" } });
    expect(bought.status).toBe(200);
    expect(await bought.json()).toMatchObject({ boughtCount: 1, another: { reason: "replacement" } });
    expect(test.provider.charges).toEqual([id, id]);
    // Dropping takes a batch's attempt and nothing else, and needs what buying needs.
    for (const bad of [{}, { attempt: "nope" }, { attempt: preview.attempt, recordId: id }])
      expect((await post("drop", bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await post("drop", { attempt: randomUUID() })).status).toBe(404);
    const refused = await post("drop", { attempt: preview.attempt });
    expect(refused.status).toBe(200);
    expect(await refused.json()).toMatchObject({ boughtCount: 1, notices: [{ code: "drop-refused" }] });
    const viewer = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", { ...actor, permissions: ["fulfillment.view"] } as never);
        c.set("context", context);
        await next();
      })
      .route("/p", createChannelPostageRoutes(test.postage));
    const denied = await viewer.request("/p/drop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attempt: preview.attempt }),
    });
    expect(denied.status).toBe(403);
    expect(test.provider.charges).toEqual([id, id]);
  });

  it("keeps an API from before another labels from reading or continuing the confirmation", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    await test.buyAll([id]);
    const { preview } = await buyAnother(test, id, "second-box");
    const history = await readCompleteStream(test.store, {
      streamId: "fulfillment.channel-postage-batch-" + postageBatchId(seller, preview.attempt),
    });
    expect(history.map((event) => event.eventType)).toEqual(["fulfillment.channel-postage-batch.confirmed-another"]);
    expect(olderApiConfirmation(history)).toBeNull();
  });
});

describe("a seller's own shipping preferences and services", () => {
  const review = async (
    flow: ReturnType<typeof setup>,
    ids: string[],
    services: Record<string, "First" | "GroundAdvantage" | "Priority"> = {},
    weights: Record<string, number> = {},
  ) => (await flow.postage.preview(actor, context, ids, [], weights, undefined, services)) as PostagePreview;

  it("reviews every order as it was planned, with no new fields stored, until the seller saves their own", async () => {
    const flow = setup({ combine: true });
    const ids = [
      await flow.accept("letter", { quantity: 8 }),
      await flow.accept("letter", { quantity: 9, shipTo: { ...fixture.shipTo, line1: "9 Main St" } }),
      await flow.accept("letter", { shippingOption: "expedited" }),
    ];
    flow.resolvers.productMeasureResolver.mockClear();
    const { preview, batch } = await flow.buyAll(ids);
    expect(preview.packages.map(({ service, weightOunces }) => [service, weightOunces])).toEqual([
      ["First", 1.21],
      ["GroundAdvantage", 2.9],
      ["Priority", 2.21],
    ]);
    expect(preview.packages[1]!.notes).toEqual([
      "Order order-2 ships as a parcel because it has more cards than your letter limit.",
    ]);
    expect(preview).not.toHaveProperty("preferences");
    expect(flow.resolvers.productMeasureResolver).not.toHaveBeenCalled();
    const [confirmed] = await readCompleteStream(flow.store, {
      streamId: `fulfillment.channel-postage-batch-${batch.batch}`,
    });
    const stored = confirmed!.payload as { packages: object[] };
    expect(Object.keys(stored)).toEqual(olderConfirmationKeys);
    expect(Object.keys(stored.packages[0]!)).toEqual(olderPackageKeys);
  });

  it("packs as the seller saved, and still ships a parcel when a letter would be too thick or too valuable", async () => {
    const flow = setup({ combine: true });
    const to = (line1: string) => ({ shipTo: { ...fixture.shipTo, line1 } });
    const ids = [
      await flow.accept("letter", { quantity: 20, ...to("1 A St") }),
      await flow.accept("letter", { quantity: 21, ...to("2 A St") }),
      await flow.accept("letter", { quantity: 26, ...to("3 A St") }),
      await flow.accept("letter", { quantity: 20, productAmount: "50.00", ...to("4 A St") }),
      await flow.accept("letter", { shippingOption: "expedited", ...to("5 A St") }),
      await flow.accept("letter", { shippingOption: "priority", ...to("6 A St") }),
      await flow.accept("letter", { label: "tracked", providerKey: "ebay", ...to("7 A St") }),
    ];
    flow.prefer(preferred);
    const preview = await review(flow, ids);
    expect(preview.packages.map(({ service, weightOunces }) => [service, weightOunces])).toEqual([
      ["First", 2.6],
      ["GroundAdvantage", 5.1],
      ["GroundAdvantage", 5.6],
      ["GroundAdvantage", 2.6],
      ["GroundAdvantage", 3.2],
      ["Priority", 3.2],
      ["GroundAdvantage", 3.2],
    ]);
    expect(preview.preferences).toEqual(preferred);
    expect(preview.packages.map(({ notes }) => notes)).toEqual([
      [],
      ["Order order-2 ships as a parcel because it has more cards than your letter limit."],
      ["Order order-3 ships as a parcel because it is too thick for a letter."],
      ["Order order-4 is worth too much for a letter, so it ships tracked."],
      ["Order order-5 ships as a parcel because the buyer chose faster shipping."],
      [
        "Order order-6 ships as a parcel because the buyer chose faster shipping.",
        "Order order-6 needs a signature on delivery.",
      ],
      ["Order order-7 is from eBay, so it ships tracked."],
    ]);
  });

  it("plans a shared package with the seller's own packing", async () => {
    const flow = setup({ combine: true });
    const ids = [await flow.accept("letter", { quantity: 6 }), await flow.accept("letter", { quantity: 6 })];
    expect((await review(flow, ids)).packages).toMatchObject([{ combined: true, service: "GroundAdvantage" }]);
    flow.prefer(preferred);
    expect((await review(flow, ids)).packages).toMatchObject([
      { combined: true, service: "First", weightOunces: 1.81 },
    ]);
  });

  it("voids the review when the preferences changed before buying, and buys nothing", async () => {
    const flow = setup({ combine: true });
    const id = await flow.accept();
    const { input } = await flow.confirm([id]);
    flow.prefer(preferred);
    const refused = await flow.postage.buy(actor, context, input);
    expect(refused).toMatchObject({ error: "rates_changed", preview: { preferences: preferred } });
    expect(flow.provider.shipments.size).toBe(0);
    // Even a change that leaves this package alike is one the seller did not review.
    const again = await flow.confirm([id]);
    flow.prefer({ ...preferred, maxLetterCards: 19 });
    expect(await flow.postage.buy(actor, context, again.input)).toMatchObject({ error: "rates_changed" });
    expect(flow.provider.charges).toHaveLength(0);
  });

  it("keeps a confirmed batch on the preferences it was reviewed with, whatever is saved later", async () => {
    const flow = setup({ combine: true, concurrency: 1, budgetMs: 0 });
    const ids = [
      await flow.accept("letter", { quantity: 20 }),
      await flow.accept("letter", { quantity: 20, shipTo: { ...fixture.shipTo, line1: "9 Main St" } }),
    ];
    flow.prefer(preferred);
    const { input } = await flow.confirm(ids);
    const buy = vi.mocked(flow.provider.provider.buyUspsShipment!);
    const original = buy.getMockImplementation()!;
    // The first purchase uses up the request's time, so the second waits for the next one.
    buy.mockImplementationOnce(async (request) => {
      flow.advance(1_000);
      return original(request);
    });
    const first = (await flow.postage.buy(actor, context, input)) as PostageBatch;
    expect(first).toMatchObject({ boughtCount: 1, waitingCount: 1, preferences: preferred });
    flow.prefer({ ...preferred, maxLetterCards: 1, envelopeWeightOunces: 2 });
    const second = (await flow.postage.buy(actor, context, input)) as PostageBatch;
    expect(second).toMatchObject({ boughtCount: 2, done: true, preferences: preferred });
    expect(second.packages.map(({ service, weightOunces }) => [service, weightOunces])).toEqual([
      ["First", 2.6],
      ["First", 2.6],
    ]);
    const documents = (await flow.postage.documents(actor, context, input.attempt)) as PostageDocuments;
    expect(documents.packages.map(({ shipFrom }) => shipFrom?.name)).toEqual(["Synthetic Seller", "Synthetic Seller"]);
  });

  it("reviews nothing when the seller's preferences cannot be applied", async () => {
    const flow = setup({ combine: true });
    const id = await flow.accept();
    flow.prefer(preferred);
    flow.resolvers.productMeasureResolver.mockRejectedValue(new Error("down"));
    expect(await review(flow, [id])).toEqual({ error: "sources_unavailable" });
  });

  it("changes one package's service, prices it, and buys exactly that", async () => {
    const flow = setup({ combine: true });
    const [letter, parcel] = [
      await flow.accept("letter"),
      await flow.accept("letter", { quantity: 24, shipTo: { ...fixture.shipTo, line1: "9 Main St" } }),
    ];
    const planned = await review(flow, [letter, parcel]);
    const all = ["First", "GroundAdvantage", "Priority"];
    expect(planned.packages).toMatchObject([
      { service: "First", plannedService: "First", serviceChoices: all },
      { service: "GroundAdvantage", plannedService: "GroundAdvantage", serviceChoices: all },
    ]);
    expect(planned.packages.some((pkg) => "chosen" in pkg)).toBe(false);
    const services = { [letter]: "Priority", [parcel]: "First" } as const;
    const chosen = await review(flow, [letter, parcel], services);
    expect(chosen.packages).toMatchObject([
      { service: "Priority", mailpiece: "parcel", amountCents: 1045, chosen: true, plannedService: "First" },
      { service: "First", mailpiece: "letter", amountCents: 73, chosen: true, weightOunces: 2.8 },
    ]);
    expect(chosen.packages[0]!.notes).toEqual(["You chose how order order-1 ships."]);
    expect(chosen.totalCents).toBe(1118);
    expect(chosen.digest).not.toBe(planned.digest);
    const input = { recordIds: [letter, parcel], attempt: chosen.attempt, digest: chosen.digest };
    expect(await flow.postage.buy(actor, context, input)).toMatchObject({ error: "rates_changed" });
    const batch = (await flow.postage.buy(actor, context, { ...input, services })) as PostageBatch;
    expect(batch).toMatchObject({ boughtCount: 2, paidCents: 1118 });
    expect(batch.packages.map(({ chosen: own }) => own)).toEqual([true, true]);
    expect([...flow.provider.shipments.values()].map(({ serviceLevel }) => serviceLevel).sort()).toEqual([
      "First",
      "Priority",
    ]);
    const documents = (await flow.postage.documents(actor, context, chosen.attempt)) as PostageDocuments;
    expect(documents.packages.every(({ shipFrom }) => shipFrom !== null)).toBe(true);
  });

  it("offers and uses only the services a package's size, value and shipping choice allow", async () => {
    const flow = setup({ combine: true });
    const to = (line1: string) => ({ shipTo: { ...fixture.shipTo, line1 } });
    const thick = await flow.accept("letter", { quantity: 26, ...to("1 A St") });
    const valuable = await flow.accept("letter", { productAmount: "50.00", ...to("2 A St") });
    const priority = await flow.accept("letter", { shippingOption: "priority", ...to("3 A St") });
    const expedited = await flow.accept("letter", { shippingOption: "expedited", ...to("4 A St") });
    const tracked = await flow.accept("letter", { label: "tracked", providerKey: "ebay", ...to("5 A St") });
    const heavy = await flow.accept("letter", to("6 A St"));
    const ids = [thick, valuable, priority, expedited, tracked, heavy];
    const letters = Object.fromEntries(ids.map((id) => [id, "First" as const]));
    const preview = await review(flow, ids, letters, { [heavy]: 4 });
    const parcels = ["GroundAdvantage", "Priority"];
    expect(preview.packages.map(({ serviceChoices }) => serviceChoices)).toEqual([
      parcels,
      parcels,
      ["Priority"],
      parcels,
      parcels,
      parcels,
    ]);
    expect(preview.packages.every((pkg) => pkg.mailpiece === "parcel" && !pkg.chosen)).toBe(true);
    const unused = (order: string) =>
      `We couldn't use the service you chose for order ${order}. It ships with the one shown here.`;
    expect(preview.packages.map(({ notes }) => notes[0])).toEqual(
      preview.packages.map(({ externalOrderReference }) => unused(externalOrderReference)),
    );
    const ground = await review(
      flow,
      [priority, expedited, heavy],
      {
        [priority]: "GroundAdvantage",
        [expedited]: "GroundAdvantage",
        [heavy]: "Priority",
      },
      { [heavy]: 4 },
    );
    expect(ground.packages.map(({ service, chosen }) => [service, chosen])).toEqual([
      ["Priority", undefined],
      ["GroundAdvantage", true],
      ["Priority", true],
    ]);
    expect(ground.packages[2]).toMatchObject({ weightOunces: 4, plannedService: "GroundAdvantage" });
    expect(ground.packages.map(({ notes }) => notes.some((note) => note.includes("couldn't use")))).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("says so when an order that shares another's package had a service of its own", async () => {
    const flow = setup({ combine: true });
    const [a, b] = [await flow.accept(), await flow.accept()];
    const notes = async (services: Record<string, "First" | "Priority">) =>
      (await review(flow, [a, b], services)).packages.map((pkg) => pkg.notes);
    expect(await notes({ [b]: "Priority" })).toEqual([
      ["We couldn't use the service you chose for order order-2. It ships with the one shown here."],
    ]);
    // Its choice is what the package ships with anyway, so there is nothing to say.
    expect(await notes({ [b]: "First" })).toEqual([[]]);
  });

  it.each([
    ["a package with the seller's own packing", "prefer", 1],
    ["a package sent with a chosen service", "choose", 1],
    ["a package the seller weighed", "weigh", 1],
    ["a package that combines orders", "combine", 2],
  ] as const)("still names the sender of %s after its measures and policy change", async (_name, how, orders) => {
    const flow = setup({ combine: true });
    const ids: string[] = [];
    for (let index = 0; index < orders; index++) ids.push(await flow.accept());
    if (how === "prefer") flow.prefer(preferred);
    // Weighed over the limit of the day, so its label is a parcel's whatever the limit is later.
    if (how === "weigh")
      flow.resolvers.postagePolicyResolver.mockImplementation(async () => ({
        ...defaultPostagePolicy,
        maxLetterWeightOunces: 3,
      }));
    const services = how === "choose" ? { [ids[0]!]: "Priority" as const } : {};
    const weights = how === "weigh" ? { [ids[0]!]: 3.2 } : {};
    const { attempt, digest } = await review(flow, ids, services, weights);
    const input = { recordIds: ids, attempt, digest, services, weights };
    expect(await flow.postage.buy(actor, context, input)).toMatchObject({ packageCount: 1, boughtCount: 1 });
    flow.resolvers.postagePolicyResolver.mockImplementation(async () => ({
      ...defaultPostagePolicy,
      maxLetterWeightOunces: 1,
      letterEnvelopeWeightOunces: 0.9,
      parcelPackagingWeightOunces: 7,
    }));
    flow.resolvers.productMeasureResolver.mockRejectedValue(new Error("down"));
    const sender = async () =>
      ((await flow.postage.documents(actor, context, attempt)) as PostageDocuments).packages[0]!.shipFrom;
    expect(await sender()).toMatchObject({ name: "Synthetic Seller", line1: "2 Test St" });
    // The label was bought from the address its orders arrived with; a later one is never named.
    flow.moved.add("loc_1");
    expect(await sender()).toMatchObject({ line1: "2 Test St" });
  });

  it("names no sender when neither the current nor the recorded address is the label's, and says why", async () => {
    const flow = setup({ combine: true });
    const id = await flow.accept();
    flow.prefer(preferred);
    flow.moved.add("loc_1");
    const { preview } = await flow.buyAll([id]);
    const slip = async () =>
      ((await flow.postage.documents(actor, context, preview.attempt)) as PostageDocuments).packages[0]!;
    const named = await slip();
    expect(named.shipFrom).toMatchObject({ line1: "5 New St" });
    expect(named).not.toHaveProperty("shipFromMissing");
    flow.moved.clear();
    expect(await slip()).toMatchObject({ shipFrom: null, shipFromMissing: "changed" });
    const locate = flow.resolvers.storageLocationShipFromResolver;
    const location = (await locate("loc_1", seller))!;
    // Saved before Inventory required a full address, or no longer there.
    for (const saved of [
      { ...location, ship_from_address: { ...location.ship_from_address, name: " " } },
      { ...location, ship_from_address: {} as typeof location.ship_from_address },
      null,
    ]) {
      locate.mockImplementation(async () => saved);
      expect(await slip()).toMatchObject({ shipFrom: null, shipFromMissing: "not-set" });
    }
    locate.mockRejectedValue(new Error("connection lost"));
    expect(await slip()).toMatchObject({ shipFrom: null, shipFromMissing: "unread" });
  });

  it("reads the policy and each stock location once per review, however many orders it holds", async () => {
    const flow = setup({ combine: true });
    const ids: string[] = [];
    for (let index = 0; index < 12; index++)
      ids.push(
        await flow.accept("letter", {
          storageLocationId: index % 2 ? "loc_2" : "loc_1",
          shipTo: { ...fixture.shipTo, line1: `${index} Main St` },
        }),
      );
    flow.prefer(preferred);
    const { postagePolicyResolver: policy, storageLocationShipFromResolver: location } = flow.resolvers;
    policy.mockClear();
    location.mockClear();
    const { input } = await flow.confirm(ids);
    expect([policy.mock.calls.length, location.mock.calls.length]).toEqual([1, 2]);
    // Buying reviews once more, then plans all its purchases with one read of each.
    expect(await flow.postage.buy(actor, context, input)).toMatchObject({ boughtCount: 12 });
    expect([policy.mock.calls.length, location.mock.calls.length]).toEqual([3, 6]);
  });

  it("takes services through the routes, and only ones it sells", async () => {
    const flow = setup({ combine: true });
    const id = await flow.accept();
    const app = new Hono<FulfillmentApiEnv>()
      .use("*", async (c, next) => {
        c.set("actor", actor);
        c.set("context", context as never);
        await next();
      })
      .route("/p", createChannelPostageRoutes(flow.postage));
    const post = (path: string, body: unknown) =>
      app.request("/p" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const services of [{ [id]: "Express" }, { [id]: null }, { nope: "First" }, ["First"], "First"])
      expect((await post("/preview", { recordIds: [id], services })).status, JSON.stringify(services)).toBe(400);
    const services = { [id]: "GroundAdvantage" };
    const preview = (await (await post("/preview", { recordIds: [id], services })).json()) as PostagePreview;
    expect(preview.packages[0]).toMatchObject({ service: "GroundAdvantage", chosen: true });
    const { attempt, digest } = preview;
    const bought = await post("/buy", { recordIds: [id], attempt, digest, services });
    expect(await bought.json()).toMatchObject({ boughtCount: 1, paidCents: 499 });
  });
});

/**
 * What the release before another label could be bought already read of one. These tests record
 * another label straight into the ledger, as that release met it, and check that the same still
 * holds: an order with any label that stands gets no first label, and a label that a purchase
 * replaces does not ship.
 */
describe("labels bought beside an order's first label", () => {
  type Test = ReturnType<typeof setup>;
  const purchases = (test: Test, id: string) =>
    test.ledger.at(id).filter((row) => row.operation_kind === "purchase-usps-label");
  const standing = (test: Test, id: string) => purchases(test, id).filter((row) => row.status === "effect-applied");
  /**
   * Records one more label for the order: a purchase of the same order that holds a target of its
   * own, ships as a package of its own and, when it is a replacement, names the label it replaces.
   */
  const beside = (test: Test, id: string, status: PostageOperationAuthority["status"], replaces?: string) => {
    const first = purchases(test, id)[0]!;
    const row: PostageOperationAuthority = {
      ...first,
      operation_id: `${first.operation_id}-another`,
      key_digest: `${first.key_digest}-another`,
      target_key: `${first.target_key}:another:labels-1`,
      status,
      closed_reason: null,
      request_json: {
        batch: "cpb_later",
        packageId: "cfp_later",
        another: replaces ? "replacement" : "second-box",
        ...(replaces ? { replaces } : {}),
      },
    };
    test.ledger.rows.set(row.operation_id, row);
    return row;
  };
  const settle = (test: Test, row: PostageOperationAuthority, status: PostageOperationAuthority["status"]) =>
    test.ledger.rows.set(row.operation_id, { ...row, status });
  const slip = async (test: Test, attempt: string) =>
    ((await test.postage.documents(actor, context, attempt)) as PostageDocuments).packages[0]!;
  const digest = (attempt: string, id: string) => ({
    tenantId: tenant,
    sellerAccountId: seller,
    keyDigest: packageKeyDigest(postageBatchId(seller, attempt), id),
  });

  it("names another label's target as one of its order's label targets, and no other order's", () => {
    const first = "purchase:cfr_1:test";
    expect(holdsLabelTarget(first, "cfr_1", "test")).toBe(true);
    expect(holdsLabelTarget(`${first}:another:labels-1`, "cfr_1", "test")).toBe(true);
    expect(holdsLabelTarget(`${first}:another:labels-1`, "cfr_1", "production")).toBe(false);
    expect(holdsLabelTarget(`${first}:another:labels-1`, "cfr_10", "test")).toBe(false);
    expect(holdsLabelTarget("void:op_1", "cfr_1", "test")).toBe(false);
  });

  it("offers no first label, and no address change, for an order whose other label stands", async () => {
    const test = setup({ corrections: true });
    const id = await test.accept("parcel");
    const first = await test.buyAll([id]);
    const other = beside(test, id, "effect-applied");
    // The first label is given up. The other one still stands.
    await test.postage.void(actor, context, first.preview.attempt, id);
    expect(standing(test, id).map((row) => row.operation_id)).toEqual([other.operation_id]);
    expect(((await test.postage.preview(actor, context, [id])) as PostagePreview).excluded).toMatchObject([
      { code: "labeled" },
    ]);
    expect(await test.postage.shipTo(actor, id)).toMatchObject({ canCorrect: false, blocked: { code: "labeled" } });
    // While nobody knows whether it was bought, the order is busy, not ready.
    settle(test, other, "ambiguous");
    expect(((await test.postage.preview(actor, context, [id])) as PostagePreview).excluded).toMatchObject([
      { code: "busy" },
    ]);
    expect(await test.postage.shipTo(actor, id)).toMatchObject({ canCorrect: false, blocked: { code: "busy" } });
    // Once it closed without buying, the order is ready for a first label again.
    settle(test, other, "failed-safe");
    expect((await test.buyAll([id])).batch).toMatchObject({ boughtCount: 1 });
    expect(test.provider.charges).toEqual([id, id]);
  });

  it("never lets an older first-label batch buy beside another label that still stands", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const older = await test.confirm([id]);
    const newer = await test.confirm([id]);
    // The older batch is confirmed, but its request ends before anything is bought.
    const read = test.records.getMockImplementation()!;
    test.records.mockImplementationOnce(read).mockImplementationOnce(async () => null);
    expect(await test.postage.buy(actor, context, older.input)).toMatchObject({ boughtCount: 0, waitingCount: 1 });
    expect(await test.postage.buy(actor, context, newer.input)).toMatchObject({ boughtCount: 1 });
    beside(test, id, "effect-applied");
    // The first label is given up, which frees its target. The other label still stands.
    await test.postage.void(actor, context, newer.preview.attempt, id);
    expect(standing(test, id)).toHaveLength(1);
    // The older batch continues, as its open page does by itself.
    expect(await test.postage.buy(actor, context, older.input)).toMatchObject({
      boughtCount: 0,
      packages: [{ state: "not-bought", reason: "elsewhere" }],
    });
    expect(test.provider.charges).toEqual([id]);
    expect(standing(test, id)).toHaveLength(1);
  });

  it("never lets an older combined batch buy a label for an order whose other label still stands", async () => {
    const test = setup({ combine: true });
    const a = await test.accept();
    const b = await test.accept();
    const both = await test.confirm([a, b]);
    expect(both.preview.packages).toMatchObject([{ recordId: a, combined: true }]);
    const single = await test.confirm([b]);
    const read = test.records.getMockImplementation()!;
    test.records.mockImplementationOnce(read).mockImplementationOnce(async () => null);
    expect(await test.postage.buy(actor, context, both.input)).toMatchObject({ boughtCount: 0, waitingCount: 1 });
    expect(await test.postage.buy(actor, context, single.input)).toMatchObject({ boughtCount: 1 });
    beside(test, b, "effect-applied");
    await test.postage.void(actor, context, single.preview.attempt, b);
    expect(standing(test, b)).toHaveLength(1);
    // The combined batch continues: one of its orders has a label it never showed the seller.
    expect(await test.postage.buy(actor, context, both.input)).toMatchObject({
      boughtCount: 0,
      packages: [{ state: "not-bought", reason: "elsewhere" }],
    });
    expect(test.provider.charges).toEqual([b]);
    expect(standing(test, a)).toHaveLength(0);
    // Neither order is left held by the batch that bought nothing.
    expect(test.ledger.at(a).filter((row) => row.status !== "failed-safe")).toEqual([]);
  });

  it("still buys a first label, alone or combined, when nothing else holds its orders", async () => {
    const test = setup({ combine: true });
    const a = await test.accept();
    const b = await test.accept();
    expect((await test.buyAll([a, b])).batch).toMatchObject({ boughtCount: 1, done: true });
    const c = await test.accept("parcel", { shipTo: { ...fixture.shipTo, line1: "9 Main St" } });
    expect((await test.buyAll([c])).batch).toMatchObject({ boughtCount: 1, done: true });
  });

  it("never ships a label that a recorded purchase replaces, bought or not yet known", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyLive([id]);
    const label = standing(test, id)[0]!;
    const ship = { attempt: first.preview.attempt, packageIds: [id] };
    expect(await slip(test, first.preview.attempt)).toMatchObject({ canShip: true });

    // Recorded and not settled: nobody knows whether there is a second label.
    const other = beside(test, id, "ambiguous", label.operation_id);
    const waiting = await slip(test, first.preview.attempt);
    expect(waiting).toMatchObject({ state: "bought", replacing: true });
    expect(waiting).not.toHaveProperty("canShip");
    expect(waiting).not.toHaveProperty("replaced");
    expect(await test.packages.ship(actor, context, ship)).toEqual({
      shipped: 0,
      left: [{ packageId: id, reason: "changed" }],
    });
    // The ledger itself refuses it, whatever a page read a moment ago.
    expect(test.ledger.shippable(digest(first.preview.attempt, id))).toBe(false);

    // Bought: the first label is replaced for as long as the newer one stands.
    settle(test, other, "effect-applied");
    const replaced = await slip(test, first.preview.attempt);
    expect(replaced).toMatchObject({ state: "bought", replaced: true, canVoid: true });
    expect(replaced).not.toHaveProperty("canShip");
    expect(replaced).not.toHaveProperty("replacing");
    expect(await test.packages.ship(actor, context, ship)).toMatchObject({ shipped: 0 });
    // It is left out of the count and the sheet, so printing again never puts it on a box.
    const documents = (await test.postage.documents(actor, context, first.preview.attempt)) as PostageDocuments;
    expect(documents).toMatchObject({ labelCount: 0, labelsReady: false, sheets: [] });
    expect(await test.postage.labels(actor, context, first.preview.attempt, "4x6", "production")).toEqual({
      error: "no_labels",
    });
    expect((await test.store.readAll()).some((event) => event.eventType.endsWith(".dispatched"))).toBe(false);

    // The newer label is given up or was never bought: the first one is the order's label again.
    settle(test, other, "failed-safe");
    const again = await slip(test, first.preview.attempt);
    expect(again).toMatchObject({ canShip: true });
    expect(again).not.toHaveProperty("replaced");
    expect(await test.packages.ship(actor, context, ship)).toEqual({ shipped: 1, left: [] });
  });

  it("does not take a second box for a replacement: the first label still ships beside it", async () => {
    const test = setup();
    const id = await test.accept("parcel");
    const first = await test.buyReal([id]);
    beside(test, id, "effect-applied");
    const one = await slip(test, first.preview.attempt);
    expect(one).toMatchObject({ canShip: true });
    expect(one).not.toHaveProperty("replaced");
    expect(await test.packages.ship(actor, context, { attempt: first.preview.attempt, packageIds: [id] })).toEqual({
      shipped: 1,
      left: [],
    });
  });
});
