import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createHash, randomUUID } from "node:crypto";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { ProjectorHandlerContext, ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import {
  parseAdmissionIdentity,
  parseCommitInput,
  parseAbortInput,
  parseReserveResult,
  parseCommitResult,
  parseAbortResult,
  type ShipmentGroupAdmissionAuthority,
} from "@chase-sets/order-groups";
import { buildShipmentGroupAdmissionSourceHandlers } from "../integrations/source/shipment-group-admission-source";
import { PaymentDisputedError, ShipmentAdmissionBusyError } from "../domain/common";
import { readOrderPaymentHold } from "../read-model/payment-hold";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createNoopNotificationOutbox, type NotificationOutbox } from "@chase-sets/outbound-messaging";
import {
  createNoopPostageProviderWebhookGateway,
  PostageLabelProviderError,
  type BoughtLabelReference,
  type PostageAddress,
  type PostageLabelProvider,
  type PostageOperationSubjectKind,
  type PostagePackage,
  type PostageProviderWebhookEvent,
  type PostageProviderWebhookGateway,
  type PostageProviderWebhookInput,
  type PurchasedPostageLabel,
  type UspsShipmentRefund,
} from "@chase-sets/postage-labels";
import {
  addressSnapshotsEqual,
  changedAddressSnapshotSide,
  normalizeAddressSnapshot,
  type AddressSnapshot,
} from "@chase-sets/primitives/address-snapshot";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { ProductKey } from "@chase-sets/primitives/catalog-identity";
import type { AccountId, CatalogItemId, OrderId, ShipmentId } from "@chase-sets/primitives/typed-ids";
import type { PackagePlan } from "@chase-sets/product-measures";
import {
  FulfillmentDomainError,
  ShipmentLabelRefundTerminalConflictError,
  type ShipmentExceptionType,
  type ShipmentLineId,
} from "../domain/common";
import {
  getBuyerShipment,
  getSellerShipment,
  listSellerCommandCenterShipments,
  listSellerPackingSlips,
  listBuyerShipments,
  listSellerShipments,
  recordFulfillmentPostageLabelOperationFailed,
  recordFulfillmentPostageLabelOperationPending,
  recordFulfillmentPostageLabelOperationProviderSucceeded,
  recordFulfillmentPostageLabelOperationSucceeded,
  type FulfillmentPostageLabelOperationRecord,
  type FulfillmentShipmentDetailRow,
} from "../read-model/queries";
import { buildFulfillmentShipmentProjectionHandlers } from "../read-model/projection";
import {
  retryUnmatchedCarrierEvents,
  storedCarrierEvent,
  type CarrierEventRetryResult,
} from "../read-model/carrier-event-retry";
import { settleUndecidedLabelRefunds, type UndecidedLabelRefundResult } from "../read-model/undecided-label-refunds";
import {
  buildFulfillmentTransactionalEmailProjectionHandlers,
  FULFILLMENT_TRANSACTIONAL_EMAIL_PROJECTION,
} from "../integrations/transactional-email/transactional-email-projector";
import {
  decideFulfillmentShipment,
  evolveFulfillmentShipment,
  initialFulfillmentShipmentState,
  decideShipmentAdmission,
  sameAdmissionIdentity,
  type ShipmentAdmissionCommand,
  type FulfillmentShipmentCommand,
  type FulfillmentShipmentEvent,
  type FulfillmentShipmentState,
} from "../domain/domain";
import {
  assertCompleteHistoryTenant,
  executeFulfillmentMutationAttempt,
  FulfillmentMutationConflictError,
  loadSellerShipment,
  readFulfillmentMutationAttempt,
  fulfillmentMutationKeyDigest,
  fulfillmentMutationRequestHash,
  type FulfillmentMutationAttemptReceipt,
  ShipmentHistoryPoisonedError,
} from "../domain/mutation-attempt";
import { assertShipmentActionAllowed, type ShipmentActionName } from "../domain/shipment-action";
import { chooseNextShipmentStep, keyUsedForAnotherRequest, readChosenShipmentStep } from "../domain/next-step-choice";
import { buildFulfillmentCommandCenter, type FulfillmentCommandCenter } from "../read-model/command-center";
import {
  claimAmbiguousPostageOperation,
  claimPostageOperationForFinalization,
  claimReservedPostageOperation,
  closeUnaskedPostageOperation,
  expireInvokingPostageOperation,
  findPostageOperationByDigest,
  findPostageOperationByLocator,
  listStalePostageOperationLocators,
  postageOperationRecoveryStatus,
  quarantineShipmentTenantBinding,
  recordPostageVoidOperationTerminal,
  releasePostageOperationClaim,
  reservePostageOperation,
  takeOverBoughtPostageOperation,
  transitionPostageOperation,
  voidUnusedPurchasedLabel,
  type ClaimedPostageOperation,
  type PostageOperationAuthority,
  type PostageOperationLocator,
  type UnusedLabelVoidRequest,
} from "../read-model/postage-operation-authority";

/** How long a purchase the carrier shows no label for stays open: well past any request still on its way. */
const unknownPurchaseWaitMs = 30 * 60 * 1000;
/** Its own account asks at every pass. A deploy, a rollback or a wrong setting is over sooner than this. */
const replacedAccountWaitMs = 48 * 60 * 60 * 1000;

const refusedBeforeBuying = "refused-before-buying";
const providerNotPurchased = "provider-not-purchased";
const postageAccountChanged = "postage-account-changed";
const paymentDisputed = "payment-disputed";
const failedBeforeCarrier = "failed-before-carrier";
const unboughtReasons: ReadonlySet<string> = new Set([refusedBeforeBuying, providerNotPurchased]);
const labelOfAnotherAccount =
  "We changed postage accounts after this label was bought, so it can't be voided here. Contact support to void it.";
const voidOfAnotherAccount =
  "We changed postage accounts after this label was bought, so we can't check its refund here. Contact support before you use the label.";
const labelNotNeeded = "This shipment no longer needs the label from this purchase. You were not charged for it.";
const labelUninsured = "label-uninsured";
const labelUninsuredMessage =
  "The carrier sold this label without the insurance this shipment needs, so we didn't use it and will ask for a refund. You weren't charged for it. You can buy a new label. If this happens again, contact support.";

type ShipmentRuntimeDeps = Readonly<{
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
  postageLabelProvider?: PostageLabelProvider;
  postageWebhookGateway?: PostageProviderWebhookGateway;
  notificationOutbox?: NotificationOutbox;
  /**
   * Optional sink for tracking webhooks that do not match any outbound shipment.
   * Reverse-shipment labels ride the same postage provider, so their carrier scans
   * arrive on the shared webhook endpoint; unmatched-outbound tracking events are
   * offered here so the ReturnShipment slice can ingest them. Kept as a narrow
   * callback so this slice takes no dependency on the return-shipments module.
   */
  returnTrackingFallback?: (
    event: PostageProviderWebhookEvent,
    context: EventStoreContext,
  ) => Promise<{ returnShipmentId: string | null; processingResult: string }>;
}>;

type ShipmentForPostageProviderEvent = Readonly<{
  subject_kind: "shipment";
  subject_id: string;
  shipment_id: string;
  tenant_id: string;
  seller_account_id: string;
  status: string;
  label_status: string;
  label_refund_status: string | null;
  label_voided_at: string | null;
  tracking_identifier: string | null;
  postage_provider_shipment_id: string | null;
  postage_provider_label_id: string | null;
  refund_postage_provider_label_id: string | null;
  matched_void_operation_key: string | null;
  matched_void_operation_kind?: string | null;
  matched_void_operation_refund_status?: string | null;
  matched_void_operation_id: string | null;
  matched_void_operation_status: string | null;
  matched_void_operation_lifecycle_generation: number | null;
  matched_void_operation_updated_at: string | null;
}>;

type ChannelFulfillmentRecordForPostageProviderEvent = Readonly<{
  subject_kind: "channel-fulfillment-record";
  subject_id: string;
  tenant_id: string;
  seller_account_id: string;
  tracking_identifier: string | null;
  postage_provider_shipment_id: string | null;
}>;

type PostageSubjectForProviderEvent = ShipmentForPostageProviderEvent | ChannelFulfillmentRecordForPostageProviderEvent;

export type PostageProviderWebhookProcessingResult = Readonly<{
  status: "ignored" | "recorded" | "duplicate";
  providerEventId?: string;
  eventKind?: string;
  shipmentId?: string | null;
  subjectKind?: PostageOperationSubjectKind | null;
  subjectId?: string | null;
  processingResult?: string;
}>;

type ReadyOrderLineSnapshot = Readonly<{
  order_line_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string;
  item_subtitle: string | null;
  product_summary: string | null;
  quantity: number;
}>;

type ReadyOrderSnapshot = Readonly<{
  order_id: string;
  buyer_account_id: string;
  seller_account_id: string;
  shipping_option: string;
  shipping_destination_snapshot: AddressSnapshot;
  shipping_origin_snapshot: AddressSnapshot;
  shipping_plan_snapshot: PackagePlan | null;
  lines: readonly ReadyOrderLineSnapshot[];
}>;

type AttachShipmentLabelCommand = Extract<FulfillmentShipmentCommand, { type: "AttachShipmentLabel" }>;
type ShipmentLabelAddressOverrideAudit = NonNullable<AttachShipmentLabelCommand["addressOverrideAudit"]>;

const FULFILLMENT_SYSTEM_CONTEXT: EventStoreContext = {
  tenantId: "tnt_fulfillment" as never,
  audit: {
    performedByUserId: "usr_fulfillment_system" as never,
    forAccountId: "acc_fulfillment_system" as never,
  },
};

export type FulfillmentShipmentServices = Readonly<{
  commandHandler: CommandHandler<FulfillmentShipmentCommand, FulfillmentShipmentState, FulfillmentShipmentEvent>;
  packShipment: (
    params: Readonly<{
      shipmentId: string;
      sellerAccountId: string;
      packageCount: number;
      mutationAttemptId?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  startPackingShipment: (
    params: Readonly<{ shipmentId: string; sellerAccountId: string; mutationAttemptId?: string }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  confirmPackingLine: (
    params: Readonly<{ shipmentId: string; sellerAccountId: string; lineId: string; mutationAttemptId?: string }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  unconfirmPackingLine: (
    params: Readonly<{ shipmentId: string; sellerAccountId: string; lineId: string; mutationAttemptId?: string }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  setPackingLineQuantity: (
    params: Readonly<{
      shipmentId: string;
      sellerAccountId: string;
      lineId: string;
      confirmedQuantity: number;
      mutationAttemptId?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  purchaseUspsLabel: (
    params: Readonly<{
      shipmentId: string;
      sellerAccountId: string;
      /** Left out, the package decides: First for a letter or flat, Ground Advantage for a parcel. */
      serviceLevel?: string | null;
      sender?: PostageAddress | null;
      recipient?: PostageAddress | null;
      overrideReason?: string | null;
      package?: PostagePackage | null;
      mutationAttemptId?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number; trackingIdentifier: string }>;
  listStalePostageOperationLocators: (
    params: Readonly<{
      staleBefore: string;
      afterUpdatedAt?: string | null;
      afterOperationId?: string | null;
      limit?: number;
    }>,
  ) => Promise<readonly PostageOperationLocator[]>;
  reconcilePostageOperationLocator: (
    locator: Pick<PostageOperationLocator, "operationId" | "tenantId" | "subjectKind" | "subjectId">,
  ) => Promise<{ outcome: "effect-applied" | "ambiguous" | "pending" | "closed" | "quarantined" | "missing" }>;
  voidLabel: (
    params: Readonly<{ shipmentId: string; sellerAccountId: string; mutationAttemptId?: string }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  cancelShipment: (
    params: Readonly<{ shipmentId: string; sellerAccountId: string; mutationAttemptId?: string }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  dispatchShipment: (
    params: Readonly<{ shipmentId: string; sellerAccountId: string; mutationAttemptId?: string }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  deliverShipment: (
    params: Readonly<{ shipmentId: string; sellerAccountId: string; mutationAttemptId?: string }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  returnShipment: (
    params: Readonly<{
      shipmentId: string;
      sellerAccountId: string;
      reason?: string | null;
      mutationAttemptId?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  raiseShipmentException: (
    params: Readonly<{
      shipmentId: string;
      sellerAccountId: string;
      exceptionType: string;
      notes?: string | null;
      mutationAttemptId?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<{ shipmentId: string; version: number }>;
  processPostageProviderWebhook: (
    input: PostageProviderWebhookInput,
    context: EventStoreContext,
  ) => Promise<PostageProviderWebhookProcessingResult>;
  /** Tries carrier events that found no shipment or return again. It never asks the carrier. */
  retryUnmatchedCarrierEvents: (
    params: Readonly<{ now?: Date; limit?: number }>,
    context: EventStoreContext,
  ) => Promise<CarrierEventRetryResult>;
  /**
   * Reads at the carrier how refunds stand that it accepted and has not decided, and applies a decision as
   * the carrier's own message would. It never asks for a refund.
   */
  settleUndecidedLabelRefunds: (context: EventStoreContext) => Promise<UndecidedLabelRefundResult>;
  cancelShipmentForCancelledOrder: (params: {
    orderId: string;
    cancelledAt: string;
    reason: string | null;
    origin: "order-cancelled" | "payment-fraud-warning";
    context: EventStoreContext;
    sourceIdentity: Readonly<{ eventId: string; streamId: string; streamVersion: number; eventType: string }>;
  }) => Promise<{ shipmentIds: readonly ShipmentId[] }>;
  listBuyerShipments: (params: Parameters<typeof listBuyerShipments>[1]) => ReturnType<typeof listBuyerShipments>;
  getBuyerShipment: (shipmentId: string, buyerAccountId: string) => ReturnType<typeof getBuyerShipment>;
  listSellerShipments: (params: Parameters<typeof listSellerShipments>[1]) => ReturnType<typeof listSellerShipments>;
  getSellerShipment: (shipmentId: string, sellerAccountId: string) => ReturnType<typeof getSellerShipment>;
  // The seller's command center: the shipments that need them now, bucketed, ordered by the
  // Seller Desk attention policy, each with its action plan.
  getSellerCommandCenter: (params: Readonly<{ sellerAccountId: string }>) => Promise<FulfillmentCommandCenter>;
  /** The step this key stands for. `choose` is asked only the first time the key is used. */
  chooseNextStep: (
    params: Readonly<{
      shipmentId: string;
      sellerAccountId: string;
      mutationAttemptId: string;
      request: Readonly<Record<string, unknown>>;
      choose: () => ShipmentActionName;
    }>,
    context: EventStoreContext,
  ) => Promise<ShipmentActionName>;
  readChosenStep: (
    params: Readonly<{ shipmentId: string; sellerAccountId: string; mutationAttemptId: string }>,
    context: EventStoreContext,
  ) => Promise<ShipmentActionName | null>;
  recoverShipmentMutation: (
    params: Readonly<{ shipmentId: string; sellerAccountId: string; mutationAttemptId: string }>,
    context: EventStoreContext,
  ) => Promise<
    Readonly<{
      schemaVersion: 1;
      shipmentId: string;
      shipmentVersion: number;
      shipmentStatus: string;
      status: string;
      receiptKind: "shipment-attempt" | "postage-operation" | "absent";
      commandKind: string | null;
      result: FulfillmentMutationAttemptReceipt["response"] | null;
      actions: readonly string[];
      // The shipment's latest event: a page that lost its own write's receipt reads after this one.
      commitReceipt: Readonly<{ eventId: string; globalPosition: string }> | null;
    }>
  >;
  listSellerPackingSlips: (
    params: Parameters<typeof listSellerPackingSlips>[1],
  ) => ReturnType<typeof listSellerPackingSlips>;
  createShipmentForReadyOrder: (params: {
    orderId: string;
    readyForFulfillmentAt: string;
    context: EventStoreContext;
    sourceIdentity?: Readonly<{ eventId: string; streamId: string; streamVersion: number; eventType: string }>;
  }) => Promise<{ shipmentId: ShipmentId | null }>;
  projectors: readonly ProjectionHandlerSet[];
}>;

/**
 * The order's shipment, whatever its id, its age or its state. It reads the stored events, because the shipment
 * pages can be behind, or empty while they are rebuilt. The literal event type lets
 * `fulfillment_shipment_created_order_idx` answer it.
 */
async function findExistingShipmentIdForOrder(db: PgQueryable, orderId: string): Promise<string | null> {
  const result = await db.query<{ shipment_id: string }>(
    `SELECT payload->>'shipmentId' AS shipment_id
     FROM event_store_events
     WHERE event_type = 'fulfillment.shipment.created'
       AND payload->>'orderId' = $1
     ORDER BY global_position ASC
     LIMIT 1`,
    [orderId],
  );

  return result.rows[0]?.shipment_id ?? null;
}
function deterministicShipmentId(sourceIdentity: string, orderId: string): ShipmentId {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const bytes = createHash("sha256").update(`shipment-source/v1\n${sourceIdentity}\n${orderId}`).digest();
  let value = BigInt(`0x${bytes.subarray(0, 17).toString("hex")}`);
  let encoded = "";
  for (let index = 0; index < 26; index += 1) {
    encoded = alphabet[Number(value & 31n)]! + encoded;
    value >>= 5n;
  }
  return `shp_${encoded}` as ShipmentId;
}

async function loadReadyOrderSnapshot(db: PgQueryable, orderId: string): Promise<ReadyOrderSnapshot | null> {
  const orderResult = await db.query<{
    order_id: string;
    buyer_account_id: string;
    seller_account_id: string;
    shipping_option: string;
    shipping_destination_snapshot: AddressSnapshot;
    shipping_origin_snapshot: AddressSnapshot;
    shipping_plan_snapshot: PackagePlan | null;
    status: string;
  }>(
    `SELECT
       order_id,
       buyer_account_id,
       seller_account_id,
       shipping_option,
       shipping_destination_snapshot,
       shipping_origin_snapshot,
       shipping_plan_snapshot,
       status
     FROM fulfillment_order_sources
     WHERE order_id = $1`,
    [orderId],
  );

  const order = orderResult.rows[0];
  if (!order || order.status !== "ready-for-fulfillment") {
    return null;
  }

  const linesResult = await db.query<ReadyOrderLineSnapshot>(
    `SELECT
       line_id AS order_line_id,
       catalog_catalog_item_id,
       product_id,
     item_title,
     item_subtitle,
     product_summary,
     quantity
     FROM fulfillment_order_source_lines
     WHERE order_id = $1
     ORDER BY line_index ASC, line_id ASC`,
    [orderId],
  );

  return {
    order_id: order.order_id,
    buyer_account_id: order.buyer_account_id,
    seller_account_id: order.seller_account_id,
    shipping_option: order.shipping_option,
    shipping_destination_snapshot: order.shipping_destination_snapshot,
    shipping_origin_snapshot: order.shipping_origin_snapshot,
    shipping_plan_snapshot: normalizePackagePlanSnapshot(order.shipping_plan_snapshot),
    lines: linesResult.rows,
  };
}

/**
 * Every shipment of the order, the first one first, whatever its state. Like `findExistingShipmentIdForOrder` it
 * reads the stored events: a cancellation that found no page would be over, and the shipment would still go out.
 */
async function listShipmentIdsForOrder(db: PgQueryable, orderId: string): Promise<readonly string[]> {
  const result = await db.query<{ shipment_id: string }>(
    `SELECT payload->>'shipmentId' AS shipment_id
     FROM event_store_events
     WHERE event_type = 'fulfillment.shipment.created'
       AND payload->>'orderId' = $1
     ORDER BY global_position ASC`,
    [orderId],
  );

  return result.rows.map((row) => row.shipment_id);
}

async function hasActivePaymentFraudReviewHold(db: PgQueryable, orderId: string): Promise<boolean> {
  const result = await db.query<{ provider_review_id: string }>(
    `SELECT provider_review_id
     FROM fulfillment_payment_fraud_review_holds
     WHERE status = 'opened'
       AND order_ids ? $1
     LIMIT 1`,
    [orderId],
  );

  return result.rows.length > 0;
}

async function findSubjectForPostageProviderEvent(
  db: PgQueryable,
  event: PostageProviderWebhookEvent,
): Promise<Readonly<{ subject: PostageSubjectForProviderEvent | null; ambiguous: boolean }>> {
  const trackingIdentifier = event.trackingIdentifier?.trim() || null;
  const providerShipmentId = event.providerShipmentId?.trim() || null;
  const providerName = event.providerName.trim();
  const providerMode = event.providerMode.trim();
  const matchHistoricalVoidOperations = event.eventKind === "refund-status";
  if (!trackingIdentifier && !providerShipmentId) {
    return { subject: null, ambiguous: false };
  }

  const result = await db.query<PostageSubjectForProviderEvent>(
    `WITH candidate_subjects AS (
       SELECT
         'shipment'::text AS subject_kind,
         page.shipment_id AS subject_id,
         page.shipment_id,
         authority.tenant_id,
         page.seller_account_id,
         page.status,
         page.label_status,
         page.label_refund_status,
         page.label_voided_at,
         page.tracking_identifier,
         page.postage_provider_shipment_id,
         page.postage_provider_label_id,
         page.postage_provider_label_id AS refund_postage_provider_label_id,
         NULL::text AS matched_void_operation_key,
         NULL::text AS matched_void_operation_kind,
         NULL::text AS matched_void_operation_refund_status,
         NULL::text AS matched_void_operation_id,
         NULL::text AS matched_void_operation_status,
         NULL::integer AS matched_void_operation_lifecycle_generation,
         NULL::text AS matched_void_operation_updated_at,
         CASE WHEN $3::boolean THEN 1 ELSE 0 END AS match_priority,
         page.updated_at
       FROM fulfillment_shipment_pages AS page
       JOIN fulfillment_shipment_tenant_resolutions AS authority
         ON authority.shipment_id = page.shipment_id
        AND authority.status = 'resolved'
        AND authority.tenant_id = page.tenant_id
        AND authority.seller_account_id = page.seller_account_id
       WHERE page.postage_provider_name = $4
         AND page.postage_provider_mode = $5
         AND (
           ($1::text IS NOT NULL AND page.tracking_identifier = $1)
           OR ($2::text IS NOT NULL AND page.postage_provider_shipment_id = $2)
         )
       UNION ALL
       -- The purchase of the label finds its shipment while the page is behind or being rebuilt.
       SELECT
         'shipment'::text AS subject_kind,
         operation.subject_id,
         operation.subject_id AS shipment_id,
         authority.tenant_id,
         authority.seller_account_id,
         NULL::text AS status,
         NULL::text AS label_status,
         NULL::text AS label_refund_status,
         NULL::timestamptz AS label_voided_at,
         operation.tracking_identifier,
         operation.provider_shipment_id AS postage_provider_shipment_id,
         operation.provider_label_id AS postage_provider_label_id,
         operation.provider_label_id AS refund_postage_provider_label_id,
         NULL::text AS matched_void_operation_key,
         NULL::text AS matched_void_operation_kind,
         NULL::text AS matched_void_operation_refund_status,
         NULL::text AS matched_void_operation_id,
         NULL::text AS matched_void_operation_status,
         NULL::integer AS matched_void_operation_lifecycle_generation,
         NULL::text AS matched_void_operation_updated_at,
         2 AS match_priority,
         operation.updated_at
       FROM fulfillment_postage_label_operations AS operation
       JOIN fulfillment_shipment_tenant_resolutions AS authority
         ON authority.shipment_id = operation.subject_id
        AND authority.status = 'resolved'
        AND authority.tenant_id = operation.tenant_id
        AND authority.seller_account_id = operation.seller_account_id
       WHERE operation.subject_kind = 'shipment'
         AND operation.operation_kind = 'purchase-usps-label'
         AND operation.provider_name = $4
         AND operation.provider_mode = $5
         AND (
           ($1::text IS NOT NULL AND operation.tracking_identifier = $1)
           OR ($2::text IS NOT NULL AND operation.provider_shipment_id = $2)
         )
       UNION ALL
       SELECT
         'shipment'::text AS subject_kind,
         operation.subject_id,
         operation.subject_id AS shipment_id,
         authority.tenant_id,
         authority.seller_account_id,
         NULL::text AS status,
         NULL::text AS label_status,
         NULL::text AS label_refund_status,
         NULL::timestamptz AS label_voided_at,
         NULL::text AS tracking_identifier,
         NULL::text AS postage_provider_shipment_id,
         NULL::text AS postage_provider_label_id,
         COALESCE(
           operation.provider_label_id,
           operation.request_json #>> '{providerLabelId}'
         ) AS refund_postage_provider_label_id,
         operation.operation_key AS matched_void_operation_key,
         operation.operation_kind AS matched_void_operation_kind,
         operation.provider_result_json #>> '{refundStatus}' AS matched_void_operation_refund_status,
         operation.operation_id AS matched_void_operation_id,
         operation.status AS matched_void_operation_status,
         operation.lifecycle_generation AS matched_void_operation_lifecycle_generation,
         -- As text to the microsecond: a time read as a date loses the last three digits, and the
         -- void is then not found again when a step that stamps it with now() touched it last.
         to_char(
           operation.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
         ) AS matched_void_operation_updated_at,
         0 AS match_priority,
         operation.updated_at
       FROM fulfillment_postage_label_operations AS operation
       JOIN fulfillment_shipment_tenant_resolutions AS authority
         ON authority.shipment_id = operation.subject_id
        AND operation.subject_kind = 'shipment'
        AND authority.status = 'resolved'
        AND authority.tenant_id = operation.tenant_id
        AND authority.seller_account_id = operation.seller_account_id
       WHERE $3::boolean
         AND operation.operation_kind IN ('void-label', 'orphan-label-void')
         -- The shipment used this label after all, so its refund is the shipment's.
         AND operation.closed_reason IS DISTINCT FROM 'label-in-use'
         AND operation.provider_name = $4
         AND operation.provider_mode = $5
         AND (
           ($1::text IS NOT NULL AND (
             operation.tracking_identifier = $1
             OR operation.request_json #>> '{trackingIdentifier}' = $1
           ))
           OR ($2::text IS NOT NULL AND (
             operation.provider_shipment_id = $2
             OR operation.request_json #>> '{providerShipmentId}' = $2
           ))
          )
       UNION ALL
       SELECT
         operation.subject_kind,
         operation.subject_id,
         NULL::text AS shipment_id,
         authority.tenant_id,
         authority.seller_account_id,
         NULL::text AS status,
         NULL::text AS label_status,
         NULL::text AS label_refund_status,
         NULL::timestamptz AS label_voided_at,
         operation.tracking_identifier,
         operation.provider_shipment_id AS postage_provider_shipment_id,
         NULL::text AS postage_provider_label_id,
         NULL::text AS refund_postage_provider_label_id,
         NULL::text AS matched_void_operation_key,
         NULL::text AS matched_void_operation_kind,
         NULL::text AS matched_void_operation_refund_status,
         NULL::text AS matched_void_operation_id,
         NULL::text AS matched_void_operation_status,
         NULL::integer AS matched_void_operation_lifecycle_generation,
         NULL::text AS matched_void_operation_updated_at,
         0 AS match_priority,
         operation.updated_at
       FROM fulfillment_postage_label_operations AS operation
       JOIN fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
         ON authority.channel_fulfillment_record_id = operation.subject_id
        AND authority.status = 'resolved'
        AND authority.tenant_id = operation.tenant_id
        AND authority.seller_account_id = operation.seller_account_id
       WHERE operation.subject_kind = 'channel-fulfillment-record'
         AND (
           ($1::text IS NOT NULL AND operation.tracking_identifier = $1)
           OR ($2::text IS NOT NULL AND operation.provider_shipment_id = $2)
         )
     )
     SELECT DISTINCT ON (subject_kind, subject_id)
       subject_kind,
       subject_id,
       shipment_id,
       tenant_id,
       seller_account_id,
       status,
       label_status,
       label_refund_status,
       label_voided_at,
       tracking_identifier,
       postage_provider_shipment_id,
       postage_provider_label_id,
       refund_postage_provider_label_id,
       matched_void_operation_key,
       matched_void_operation_kind,
       matched_void_operation_refund_status,
       matched_void_operation_id,
       matched_void_operation_status,
       matched_void_operation_lifecycle_generation,
       matched_void_operation_updated_at
     FROM candidate_subjects
     ORDER BY subject_kind, subject_id, match_priority ASC, updated_at DESC
     LIMIT 2`,
    [trackingIdentifier, providerShipmentId, matchHistoricalVoidOperations, providerName, providerMode],
  );

  return { subject: result.rows.length === 1 ? result.rows[0]! : null, ambiguous: result.rows.length > 1 };
}

/** The page a carrier event was found by can be behind, or missing. The shipment's own events say what it holds. */
function withStoredShipmentState(
  shipment: ShipmentForPostageProviderEvent,
  state: FulfillmentShipmentState,
): ShipmentForPostageProviderEvent {
  return {
    ...shipment,
    status: String(state.status),
    label_status: state.labelStatus,
    label_refund_status: state.labelRefundStatus,
    label_voided_at: state.labelVoidedAt,
    tracking_identifier: state.trackingIdentifier,
    postage_provider_shipment_id: state.postageProviderShipmentId,
    postage_provider_label_id: state.postageProviderLabelId,
    refund_postage_provider_label_id: shipment.matched_void_operation_key
      ? shipment.refund_postage_provider_label_id
      : state.postageProviderLabelId,
  };
}

function showsLabelOf(event: PostageProviderWebhookEvent, shipment: ShipmentForPostageProviderEvent) {
  const tracking = event.trackingIdentifier?.trim();
  const providerShipmentId = event.providerShipmentId?.trim();
  return (
    (!!tracking && shipment.tracking_identifier === tracking) ||
    (!!providerShipmentId && shipment.postage_provider_shipment_id === providerShipmentId)
  );
}

async function reservePostageProviderEvent(db: PgQueryable, event: PostageProviderWebhookEvent) {
  const payloadHash = fulfillmentMutationRequestHash({
    providerName: event.providerName,
    providerMode: event.providerMode,
    eventKind: event.eventKind,
    providerObjectReference: event.providerObjectReference,
    trackingIdentifier: event.trackingIdentifier ?? null,
    status: event.status ?? null,
    statusDetail: event.statusDetail ?? null,
    occurredAt: event.occurredAt,
    payload: event.payload ?? {},
  });
  const result = await db.query<{
    provider_event_id: string;
    payload_hash: string | null;
    handoff_state: string;
    processing_result: string;
    inserted: boolean;
  }>(
    `WITH inserted AS (
       INSERT INTO fulfillment_postage_provider_events (
         provider_event_id, provider_name, provider_mode, event_kind, provider_object_reference,
         subject_kind, subject_id, tracking_identifier, status, status_detail, occurred_at, received_at,
         processing_result, payload_json, payload_hash, handoff_state, receipt_version, event_json
       ) VALUES ($1,$2,$3,$4,$5,NULL,NULL,$6,$7,$8,$9,$10,'reserved',$11::jsonb,$12,'reserved',1,$13::jsonb)
       ON CONFLICT (provider_event_id) DO NOTHING
       RETURNING provider_event_id, payload_hash, handoff_state, processing_result, true AS inserted
     )
     SELECT * FROM inserted
     UNION ALL
     SELECT provider_event_id, payload_hash, handoff_state, processing_result, false AS inserted
     FROM fulfillment_postage_provider_events
     WHERE provider_event_id = $1 AND NOT EXISTS (SELECT 1 FROM inserted)`,
    [
      event.providerEventId,
      event.providerName,
      event.providerMode,
      event.eventKind,
      event.providerObjectReference,
      event.trackingIdentifier ?? null,
      event.status ?? null,
      event.statusDetail ?? null,
      event.occurredAt,
      event.receivedAt ?? new Date().toISOString(),
      JSON.stringify(event.payload ?? {}),
      payloadHash,
      storedCarrierEvent(event),
    ],
  );
  const receipt = result.rows[0];
  if (!receipt) throw new Error("Postage provider event reservation failed.");
  return { ...receipt, payloadHash, hashMatches: receipt.payload_hash === payloadHash };
}

async function recordProcessedPostageProviderEvent(
  db: PgQueryable,
  event: PostageProviderWebhookEvent,
  subject: Readonly<{
    subject_kind: PostageOperationSubjectKind;
    subject_id: string;
    tracking_identifier?: string | null;
  }> | null,
  processingResult: string,
  payloadHash: string,
  claimToken: string,
) {
  await db.query(
    `INSERT INTO fulfillment_postage_provider_events (
       provider_event_id,
       provider_name,
       provider_mode,
       event_kind,
       provider_object_reference,
       subject_kind,
       subject_id,
       tracking_identifier,
       status,
       status_detail,
       occurred_at,
       received_at,
       processing_result,
       payload_json,
       payload_hash,
       handoff_state,
       receipt_version
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12::timestamptz, $13, $14::jsonb, $15,
       CASE WHEN $13 = 'unmatched' THEN 'unmatched' ELSE 'completed' END, 1)
     ON CONFLICT (provider_event_id) DO UPDATE
     SET subject_kind = EXCLUDED.subject_kind,
         subject_id = EXCLUDED.subject_id,
         processing_result = EXCLUDED.processing_result,
         handoff_state = CASE WHEN EXCLUDED.processing_result = 'unmatched' THEN 'unmatched' ELSE 'completed' END,
         receipt_version = fulfillment_postage_provider_events.receipt_version + 1
     WHERE fulfillment_postage_provider_events.payload_hash = EXCLUDED.payload_hash
       AND fulfillment_postage_provider_events.claim_token = $16`,
    [
      event.providerEventId,
      event.providerName,
      event.providerMode,
      event.eventKind,
      event.providerObjectReference,
      subject?.subject_kind ?? null,
      subject?.subject_id ?? null,
      event.trackingIdentifier ?? subject?.tracking_identifier ?? null,
      event.status ?? null,
      event.statusDetail ?? null,
      event.occurredAt,
      event.receivedAt ?? new Date().toISOString(),
      processingResult,
      JSON.stringify(event.payload ?? {}),
      payloadHash,
      claimToken,
    ],
  );
}

async function applyPostageProviderTrackingEvent(
  commandHandler: CommandHandler<FulfillmentShipmentCommand, FulfillmentShipmentState, FulfillmentShipmentEvent>,
  event: PostageProviderWebhookEvent,
  shipment: ShipmentForPostageProviderEvent,
  context: EventStoreContext,
) {
  const status = (event.status ?? "").trim().toLowerCase();
  const detail = (event.statusDetail ?? "").trim().toLowerCase();
  const occurredAt = event.occurredAt;
  const streamId = `fulfillment.shipment-${shipment.shipment_id}`;
  let shipmentStatus = shipment.status;

  async function dispatchIfNeeded() {
    if (shipmentStatus !== "label-attached") {
      return false;
    }

    await commandHandler({
      streamId,
      command: {
        type: "DispatchShipment",
        dispatchedAt: occurredAt,
      },
      context,
    });
    shipmentStatus = "dispatched";
    return true;
  }

  if (status === "delivered") {
    await dispatchIfNeeded();
    if (shipmentStatus === "dispatched" || shipmentStatus === "exception") {
      await commandHandler({
        streamId,
        command: {
          type: "RecordShipmentDelivery",
          deliveredAt: occurredAt,
        },
        context,
      });
      return "delivered";
    }
    return "recorded";
  }

  if (status === "return_to_sender") {
    await dispatchIfNeeded();
    if (shipmentStatus === "dispatched" || shipmentStatus === "exception") {
      await commandHandler({
        streamId,
        command: {
          type: "ReturnShipment",
          reason: event.statusDetail ?? event.message ?? "Carrier marked the shipment return to sender.",
          returnedAt: occurredAt,
        },
        context,
      });
      return "returned";
    }
    return "recorded";
  }

  if (status === "in_transit" || status === "out_for_delivery" || status === "available_for_pickup") {
    return (await dispatchIfNeeded()) ? "dispatched" : "recorded";
  }

  if (isExceptionTrackingStatus(status, detail)) {
    if (shipmentStatus === "delivered" || shipmentStatus === "returned" || shipmentStatus === "cancelled") {
      return "recorded";
    }

    await commandHandler({
      streamId,
      command: {
        type: "RaiseShipmentException",
        exceptionType: classifyShipmentException(status, detail),
        notes: event.statusDetail ?? event.message ?? event.status ?? null,
        raisedAt: occurredAt,
      },
      context,
    });
    return "exception-raised";
  }

  return "recorded";
}

function normalizeProviderRefundStatus(status: string | null | undefined) {
  const normalized = (status ?? "").trim().toLowerCase().replaceAll("_", "-");
  if (normalized === "refunded" || normalized === "refund-successful" || normalized === "successful") {
    return "refunded" as const;
  }
  if (normalized === "rejected" || normalized === "refund-rejected" || normalized === "failed") {
    return "rejected" as const;
  }
  return null;
}

class PostageVoidOperationInterleavingError extends Error {
  public constructor() {
    super("Matched postage void operation changed before its terminal outcome was recorded.");
    this.name = "PostageVoidOperationInterleavingError";
  }
}

async function recordMatchedVoidRefund(
  db: PgQueryable,
  event: PostageProviderWebhookEvent,
  shipment: ShipmentForPostageProviderEvent,
  refundStatus: "refunded" | "rejected",
) {
  if (
    !shipment.matched_void_operation_id ||
    !shipment.matched_void_operation_status ||
    shipment.matched_void_operation_lifecycle_generation === null ||
    !shipment.matched_void_operation_updated_at
  ) {
    throw new ShipmentHistoryPoisonedError("postage-refund-operation-authority-incomplete");
  }
  const operation = await recordPostageVoidOperationTerminal(db, {
    operationId: shipment.matched_void_operation_id,
    tenantId: shipment.tenant_id,
    subjectKind: shipment.subject_kind,
    subjectId: shipment.subject_id,
    expectedStatus: shipment.matched_void_operation_status as PostageOperationAuthority["status"],
    expectedLifecycleGeneration: shipment.matched_void_operation_lifecycle_generation,
    expectedUpdatedAt: shipment.matched_void_operation_updated_at,
    refundStatus,
    refundReference: event.providerObjectReference,
    resolvedAt: event.occurredAt,
  });
  if (!operation) throw new PostageVoidOperationInterleavingError();
}

async function applyPostageProviderRefundEvent(
  db: PgQueryable,
  commandHandler: CommandHandler<FulfillmentShipmentCommand, FulfillmentShipmentState, FulfillmentShipmentEvent>,
  event: PostageProviderWebhookEvent,
  shipment: ShipmentForPostageProviderEvent,
  context: EventStoreContext,
) {
  const refundStatus = normalizeProviderRefundStatus(event.status);
  if (!refundStatus) {
    return "recorded";
  }

  const postageProviderLabelId = shipment.refund_postage_provider_label_id?.trim() || null;
  // The seller's void never heard the carrier answer, so the shipment still shows the label as bought.
  const voidUnrecorded =
    shipment.matched_void_operation_kind === "void-label" &&
    shipment.label_status === "purchased" &&
    postageProviderLabelId !== null &&
    shipment.postage_provider_label_id === postageProviderLabelId;
  const unusedLabel = shipment.matched_void_operation_kind === "orphan-label-void";

  // The shipment never had this label, or left with it since, so only the void itself learns what became of it.
  if (unusedLabel || (voidUnrecorded && shipment.status !== "label-attached")) {
    const known = normalizeProviderRefundStatus(shipment.matched_void_operation_refund_status);
    if (known === refundStatus) return "terminal-refund-status-ignored";
    if (known) throw new ShipmentLabelRefundTerminalConflictError();
    await recordMatchedVoidRefund(db, event, shipment, refundStatus);
    return refundStatus === "refunded" ? "refund-refunded" : "refund-rejected";
  }

  if (!postageProviderLabelId) {
    throw new ShipmentHistoryPoisonedError("postage-refund-original-label-missing");
  }

  const convergesTerminalRefund = normalizeProviderRefundStatus(shipment.label_refund_status) !== null;
  if (!shipment.matched_void_operation_key && shipment.label_status !== "void-requested" && !convergesTerminalRefund) {
    return "recorded";
  }

  const result = await commandHandler({
    streamId: `fulfillment.shipment-${shipment.shipment_id}`,
    command: voidUnrecorded
      ? {
          type: "VoidShipmentLabel",
          postageProviderLabelId,
          refundStatus,
          refundReference: event.providerObjectReference,
          voidedAt: event.occurredAt,
        }
      : {
          type: "RecordShipmentLabelRefundStatus",
          postageProviderLabelId,
          refundStatus,
          refundReference: event.providerObjectReference,
          resolvedAt: event.occurredAt,
        },
    context,
  });

  if (shipment.matched_void_operation_id) await recordMatchedVoidRefund(db, event, shipment, refundStatus);

  if (result.newEvents.length === 0) return "terminal-refund-status-ignored";
  const resolvedHistoricalLabel = shipment.postage_provider_label_id !== postageProviderLabelId;
  if (resolvedHistoricalLabel) {
    return refundStatus === "refunded" ? "refund-resolved-after-rebuy" : "refund-rejected-after-rebuy";
  }
  return refundStatus === "refunded" ? "refund-refunded" : "refund-rejected";
}

function isExceptionTrackingStatus(status: string, detail: string) {
  return (
    status === "failure" ||
    status === "error" ||
    detail.includes("lost") ||
    detail.includes("damage") ||
    detail.includes("exception") ||
    detail.includes("unable") ||
    detail.includes("delayed") ||
    detail.includes("held")
  );
}

function classifyShipmentException(status: string, detail: string) {
  if (status === "return_to_sender" || detail.includes("return")) {
    return "return-to-sender" as const;
  }
  if (detail.includes("lost")) {
    return "lost-in-transit" as const;
  }
  if (detail.includes("damage")) {
    return "damaged-package" as const;
  }
  if (detail.includes("delay") || detail.includes("held")) {
    return "carrier-delay" as const;
  }
  return "other" as const;
}

function postageAddressFromSnapshot(address: AddressSnapshot): PostageAddress {
  return {
    name: address.name,
    company: address.company ?? null,
    street1: address.line1,
    street2: address.line2 ?? null,
    city: address.city,
    state: address.state,
    postalCode: address.postalCode,
    country: address.country,
    phone: address.phone ?? null,
    email: address.email ?? null,
  };
}

function addressSnapshotFromPostage(address: PostageAddress): AddressSnapshot {
  return normalizeAddressSnapshot({
    name: address.name,
    company: address.company ?? null,
    line1: address.street1,
    line2: address.street2 ?? null,
    city: address.city,
    state: address.state,
    postalCode: address.postalCode,
    country: address.country,
    phone: address.phone ?? null,
    email: address.email ?? null,
  });
}

/** The addresses a label is bought with. A field one of them lacks is the seller's to correct. */
function readLabelAddresses(
  shipment: Pick<FulfillmentShipmentDetailRow, "shipping_origin_snapshot" | "shipping_destination_snapshot">,
  submitted: Readonly<{ sender?: PostageAddress | null; recipient?: PostageAddress | null }>,
) {
  try {
    const senderSnapshot = normalizeAddressSnapshot(
      shipment.shipping_origin_snapshot ?? {
        name: "",
        line1: "",
        city: "",
        state: "",
        postalCode: "",
        country: "US",
      },
      "Shipping origin",
    );
    const recipientSnapshot = normalizeAddressSnapshot(shipment.shipping_destination_snapshot, "Shipping destination");
    return {
      senderSnapshot,
      recipientSnapshot,
      submittedSender: submitted.sender ? addressSnapshotFromPostage(submitted.sender) : senderSnapshot,
      submittedRecipient: submitted.recipient ? addressSnapshotFromPostage(submitted.recipient) : recipientSnapshot,
    };
  } catch (error) {
    if (error instanceof TypeError || !(error instanceof Error)) throw error;
    throw new FulfillmentDomainError(error.message);
  }
}

function normalizePackagePlanSnapshot(value: PackagePlan | null | undefined) {
  if (!value || typeof value !== "object" || !Array.isArray(value.packages) || value.packages.length === 0) {
    return null;
  }
  return value;
}

function postagePackageFromShippingPlan(plan: PackagePlan | null): PostagePackage {
  const selectedPackage =
    plan?.packages?.find((candidate) => candidate.mailpieceClass === "parcel") ?? plan?.packages?.[0] ?? null;
  if (!selectedPackage) {
    throw new FulfillmentDomainError(
      "This shipment has no saved package size. Open it, enter the size and weight, and buy the label there.",
    );
  }
  if (selectedPackage.mailpieceClass === "letter") {
    return {
      mailpieceClass: "letter",
      lengthInches: 9.5,
      widthInches: 4.125,
      heightInches: 0.25,
      weightOunces: selectedPackage.weightOunces,
    };
  }
  return {
    mailpieceClass: selectedPackage.mailpieceClass,
    lengthInches: selectedPackage.lengthInches,
    widthInches: selectedPackage.widthInches,
    heightInches: selectedPackage.heightInches,
    weightOunces: selectedPackage.weightOunces,
  };
}

function postageLabelSizeFromPackage(pkg: PostagePackage) {
  if (pkg.mailpieceClass === "letter") {
    return "7x3" as const;
  }
  return null;
}

function postageDeliveryConfirmationFromShippingPlan(plan: PackagePlan | null | undefined) {
  return plan?.postagePolicySnapshot?.signatureRequired ? ("signature" as const) : null;
}

function postageInsuranceAmountFromShippingPlan(plan: PackagePlan | null | undefined) {
  const snapshot = plan?.postagePolicySnapshot;
  return snapshot?.insuranceRequired ? (snapshot.insuredValueAmount ?? null) : null;
}

function postageProviderErrorCode(error: unknown) {
  if (error instanceof PostageLabelProviderError) {
    return error.name;
  }
  return error instanceof Error ? error.name : "postage_error";
}

function postageLabelFailureErrorCode(error: unknown) {
  if (error instanceof FulfillmentDomainError) {
    return "postage_policy_validation_failed";
  }
  return postageProviderErrorCode(error);
}

function isLetterMailServiceLevel(serviceLevel: string) {
  return ["first", "letter", "usps_first", "usps_first_class_mail"].includes(serviceLevel.trim().toLowerCase());
}

/** USPS sells Ground Advantage for packages only. */
function defaultUspsServiceLevel(pkg: PostagePackage) {
  return pkg.mailpieceClass === "letter" || pkg.mailpieceClass === "flat" ? "First" : "USPS_GROUND_ADVANTAGE";
}

function assertPostagePolicyCompliance(
  plan: PackagePlan | null | undefined,
  pkg: PostagePackage,
  serviceLevel: string,
) {
  const snapshot = plan?.postagePolicySnapshot;
  if (!snapshot) {
    return;
  }

  if (
    snapshot.parcelRequired &&
    (pkg.mailpieceClass === "letter" || pkg.mailpieceClass === "flat" || isLetterMailServiceLevel(serviceLevel))
  ) {
    throw new FulfillmentDomainError(
      "Parcel postage is required by the committed postage policy snapshot for this shipment.",
    );
  }

  if (snapshot.insuranceRequired && !snapshot.insuredValueAmount) {
    throw new FulfillmentDomainError(
      "Carrier insurance is required by the committed postage policy snapshot for this shipment.",
    );
  }
}

function postageLabelOperationRequest(
  input: Readonly<{
    subjectKind: "shipment";
    subjectId: string;
    serviceLevel: string;
    deliveryConfirmation: "signature" | null;
    insuranceAmount: string | null;
    labelPackage: PostagePackage;
    labelSize: "7x3" | null;
    sender?: PostageAddress;
    recipient?: PostageAddress;
    addressOverrideAudit: {
      changedSide: string;
      reason: string;
      actor?: string;
      timestamp?: string;
    } | null;
    shippingPlanSnapshot: PackagePlan | null;
  }>,
) {
  const policySnapshot = input.shippingPlanSnapshot?.postagePolicySnapshot ?? null;
  return {
    subjectKind: input.subjectKind,
    subjectId: input.subjectId,
    serviceLevel: input.serviceLevel,
    deliveryConfirmation: input.deliveryConfirmation,
    insuranceAmount: input.insuranceAmount,
    labelSize: input.labelSize,
    ...(input.sender ? { sender: input.sender } : {}),
    ...(input.recipient ? { recipient: input.recipient } : {}),
    package: input.labelPackage,
    addressOverride: input.addressOverrideAudit
      ? {
          changedSide: input.addressOverrideAudit.changedSide,
          reason: input.addressOverrideAudit.reason,
          ...(input.addressOverrideAudit.actor ? { actor: input.addressOverrideAudit.actor } : {}),
          ...(input.addressOverrideAudit.timestamp ? { timestamp: input.addressOverrideAudit.timestamp } : {}),
        }
      : null,
    postagePolicySnapshot: policySnapshot
      ? {
          policyVersion: policySnapshot.policyVersion,
          parcelRequired: policySnapshot.parcelRequired,
          parcelReasons: policySnapshot.parcelReasons,
          signatureRequired: policySnapshot.signatureRequired,
          signatureReasons: policySnapshot.signatureReasons,
          insuranceRequired: policySnapshot.insuranceRequired,
          insuranceReasons: policySnapshot.insuranceReasons,
          insuredValueAmount: policySnapshot.insuredValueAmount,
          shippingEvidenceTier: policySnapshot.shippingEvidenceTier,
        }
      : null,
  };
}

export function createFulfillmentShipmentRuntime(deps: ShipmentRuntimeDeps): FulfillmentShipmentServices &
  Readonly<{
    shipmentGroupAdmissionAuthority: ShipmentGroupAdmissionAuthority;
    shipmentGroupAdmissionHandlers: ProjectorHandlerMap;
  }> {
  const postageLabelProvider = deps.postageLabelProvider ?? createUnconfiguredPostageLabelProvider();
  const postageWebhookGateway = deps.postageWebhookGateway ?? createNoopPostageProviderWebhookGateway();
  const notificationOutbox = deps.notificationOutbox ?? createNoopNotificationOutbox();
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<FulfillmentShipmentEvent>(),
    initialState: () => initialFulfillmentShipmentState,
    evolve: evolveFulfillmentShipment,
    decide: decideFulfillmentShipment,
  });

  async function loadAdmissionShipment(shipmentId: string, context: EventStoreContext) {
    const streamId = `fulfillment.shipment-${shipmentId}`;
    const history = await readCompleteStream(deps.eventStore, { streamId });
    if (history.length === 0 || history.every((event) => event.tenantId !== context.tenantId)) {
      return { state: initialFulfillmentShipmentState, version: 0 };
    }
    try {
      assertCompleteHistoryTenant(history, String(context.tenantId));
      let state = initialFulfillmentShipmentState;
      const codec = createPassthroughDomainEventCodec<FulfillmentShipmentEvent>();
      for (const [index, stored] of history.entries()) {
        if (
          stored.streamId !== streamId ||
          stored.streamVersion !== index + 1 ||
          (index === 0) !== (stored.eventType === "fulfillment.shipment.created") ||
          (stored.eventType.startsWith("fulfillment.shipment-group.") &&
            stored.payload.shipmentVersion !== stored.streamVersion)
        ) {
          throw new Error("Shipment event envelope contradicts its creation or admission lineage.");
        }
        state = evolveFulfillmentShipment(state, codec.decode(stored));
        if (state.shipmentId !== shipmentId || !state.sellerAccountId)
          throw new Error("Invalid immutable Shipment binding.");
      }
      return { state, version: history.at(-1)!.streamVersion };
    } catch (error) {
      throw new ShipmentHistoryPoisonedError(
        `Shipment '${shipmentId}' history is poisoned: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async function executeAdmission(
    command: ShipmentAdmissionCommand,
    context: EventStoreContext,
    invocation?: ProjectorHandlerContext,
    causationId: string | null = null,
  ) {
    for (;;) {
      invocation?.throwIfLeaseLost?.();
      const loaded = await loadAdmissionShipment(command.input.anchorShipmentId, context);
      const decision = decideShipmentAdmission(loaded.state, command, loaded.version + 1, new Date().toISOString());
      if (!decision.event) return decision.result;
      invocation?.throwIfLeaseLost?.();
      try {
        const stored = await repository.append({
          streamId: `fulfillment.shipment-${command.input.anchorShipmentId}`,
          expectedVersion: loaded.version,
          context,
          events: [decision.event],
          metadata: { causationId },
          wakeSourceContextName: "fulfillment",
        });
        recordCommittedEvents(stored, "fulfillment");
        invocation?.throwIfLeaseLost?.();
        return decision.result;
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "concurrency_conflict") continue;
        throw error;
      }
    }
  }
  const shipmentGroupAdmissionAuthority: ShipmentGroupAdmissionAuthority = {
    reserve: async (input, context) =>
      parseReserveResult(await executeAdmission({ kind: "reserve", input: parseAdmissionIdentity(input) }, context)),
    commit: async (input, context) =>
      parseCommitResult(await executeAdmission({ kind: "commit", input: parseCommitInput(input) }, context)),
    abort: async (input, context) =>
      parseAbortResult(await executeAdmission({ kind: "abort", input: parseAbortInput(input) }, context)),
  };
  const shipmentGroupAdmissionHandlers = buildShipmentGroupAdmissionSourceHandlers({
    loadShipment: loadAdmissionShipment,
    execute: executeAdmission,
    cancelAnchor: async (identity, context, invocation) => {
      const shipmentId = identity.anchorShipmentId;
      for (;;) {
        const loaded = await loadAdmissionShipment(shipmentId, context);
        if (
          loaded.state.status === "cancelled" ||
          loaded.state.admission?.type !== "fulfillment.shipment-group.admission-released" ||
          !sameAdmissionIdentity(loaded.state.admission.data, identity)
        )
          return;
        invocation?.throwIfLeaseLost?.();
        try {
          await commandHandler({
            streamId: `fulfillment.shipment-${shipmentId}`,
            expectedVersion: loaded.version,
            context,
            command: { type: "CancelShipment", cancelledAt: new Date().toISOString() },
          });
          return;
        } catch (error) {
          if (error && typeof error === "object" && "code" in error && error.code === "concurrency_conflict") continue;
          throw error;
        }
      }
    },
  });

  async function requireSellerShipment(shipmentId: string, sellerAccountId: string, context?: EventStoreContext) {
    if (context) {
      await loadSellerShipment({
        eventStore: deps.eventStore,
        loadShipment: repository.load,
        streamId: `fulfillment.shipment-${shipmentId}`,
        tenantId: String(context.tenantId),
        sellerAccountId,
      });
    }
    const shipment = await getSellerShipment(deps.db, shipmentId, sellerAccountId);
    if (!shipment) {
      throw new FulfillmentDomainError("Shipment not found.");
    }
    return shipment;
  }

  async function executeAttempt(
    params: Readonly<{
      shipmentId: string;
      sellerAccountId: string;
      mutationAttemptId: string;
      commandKind: string;
      target?: string | null;
      request?: Readonly<Record<string, unknown>>;
      admit?: (state: FulfillmentShipmentState) => void | Promise<void>;
      command: () => FulfillmentShipmentCommand;
      successStatus: string;
    }>,
    context: EventStoreContext,
  ) {
    const receipt = await executeFulfillmentMutationAttempt({
      eventStore: deps.eventStore,
      loadShipment: repository.load,
      context,
      mutationAttemptId: params.mutationAttemptId,
      subjectKind: "shipment",
      subjectId: params.shipmentId,
      sellerAccountId: params.sellerAccountId,
      commandKind: params.commandKind,
      target: params.target,
      request: params.request ?? {},
      admit: params.admit,
      createCommand: params.command,
      successStatus: params.successStatus,
    });
    if (receipt.resultClass === "failed-safe") {
      throw new FulfillmentDomainError(`Shipment mutation was refused safely (${receipt.reason}).`);
    }
    return { shipmentId: params.shipmentId, version: receipt.subjectVersion };
  }

  /** Refuses a step that takes the parcel further while a dispute of its payment is open or lost. */
  async function refuseWhilePaymentDisputed(state: FulfillmentShipmentState) {
    if (!state.orderId || state.dispatchedAt || state.status === "cancelled") return;
    const hold = await readOrderPaymentHold(deps.db, state.orderId);
    if (hold) throw new PaymentDisputedError(hold);
  }

  /** The same for a command without an attempt key. */
  async function refuseStoredWhilePaymentDisputed(shipmentId: string) {
    await refuseWhilePaymentDisputed((await repository.load(`fulfillment.shipment-${shipmentId}`)).state);
  }

  function assertShipmentCanBeCancelled(state: FulfillmentShipmentState) {
    if (state.status === null) {
      throw new FulfillmentDomainError("Shipment not found.");
    }
    if (
      state.admission?.type === "fulfillment.shipment-group.admission-reserved" ||
      state.admission?.type === "fulfillment.shipment-group.admission-committed"
    ) {
      throw new ShipmentAdmissionBusyError();
    }
    assertShipmentActionAllowed("cancel-shipment", {
      status: state.status,
      labelStatus: state.labelStatus,
      conflicts: state.conflicts.map((conflict) => ({
        conflict_kind: conflict.conflictKind,
        origin: conflict.origin,
      })),
    });
  }

  function buildPurchaseUspsLabelOperationKey(shipment: FulfillmentShipmentDetailRow) {
    const attemptScope = shipment.label_voided_at ? `after-void:${shipment.label_voided_at}` : "initial";
    return `shipment:${shipment.shipment_id}:purchase-usps-label:${attemptScope}`;
  }

  // The stored Shipment, not its page row, decides whether postage may be bought. Callers run this before a fresh
  // purchase operation is reserved or the provider is invoked, so a lagging row can never let a cancelled or
  // already-labelled Shipment buy postage. Replays of an operation that already exists keep their own protocol.
  async function requireStoredShipmentAcceptsLabelPurchase(shipmentId: string) {
    const stored = await repository.load(`fulfillment.shipment-${shipmentId}`);
    assertShipmentAcceptsLabelPurchase(stored.state);
    await refuseWhilePaymentDisputed(stored.state);
  }

  function assertShipmentAcceptsLabelPurchase(state: FulfillmentShipmentState) {
    if (state.status === null) {
      throw new FulfillmentDomainError("Shipment not found.");
    }
    assertShipmentActionAllowed("buy-label", {
      status: state.status,
      labelStatus: state.labelStatus,
      conflicts: state.conflicts.map((conflict) => ({
        conflict_kind: conflict.conflictKind,
        origin: conflict.origin,
      })),
    });
    if (state.packageStatus !== "packed") {
      throw new FulfillmentDomainError("Shipment must be packed and awaiting a label before postage can be purchased.");
    }
  }

  /** Whether another provider or mode made this operation, so this one can neither finish nor look it up. */
  function fromAnotherPostageAccount(operation: Pick<PostageOperationAuthority, "provider_name" | "provider_mode">) {
    return (
      operation.provider_name !== postageLabelProvider.providerName ||
      operation.provider_mode !== postageLabelProvider.providerMode
    );
  }

  /**
   * Why a reservation nobody took to the carrier must not go there any more, or null when it still may. Its caller
   * checked the Shipment when it reserved, but the Shipment may have been cancelled or dispatched since.
   */
  function staleReservationRefusal(operation: PostageOperationAuthority, state: FulfillmentShipmentState) {
    if (fromAnotherPostageAccount(operation)) return postageAccountChanged;
    try {
      if (operation.operation_kind === "purchase-usps-label") {
        assertShipmentAcceptsLabelPurchase(state);
      } else if (operation.operation_kind === "void-label") {
        decideFulfillmentShipment(state, {
          type: "VoidShipmentLabel",
          postageProviderLabelId: postageProviderLabelIdForOperation(operation),
          refundStatus: "submitted",
          voidedAt: new Date().toISOString(),
        });
      }
      return null;
    } catch (error) {
      if (error instanceof FulfillmentDomainError) return "shipment-refuses-postage-operation";
      throw error;
    }
  }

  /** What a repeated request is told while the operation it repeats has no result to return. */
  function unfinishedPostageOperation(operation: PostageOperationAuthority, action: "purchase" | "void") {
    if (operation.status === "ambiguous") {
      return new FulfillmentDomainError(`Postage label ${action} outcome is ambiguous; reconciliation is required.`);
    }
    if (operation.closed_reason === "label-voided") return new FulfillmentDomainError(labelNotNeeded);
    if (operation.closed_reason === labelUninsured) return new FulfillmentDomainError(labelUninsuredMessage);
    if (operation.closed_reason === paymentDisputed) {
      return new FulfillmentDomainError(
        "No label was bought, because the order's payment was disputed first. You can buy one if the dispute is won.",
      );
    }
    if (action === "void" && operation.closed_reason === postageAccountChanged) {
      return new FulfillmentDomainError(voidOfAnotherAccount);
    }
    if (operation.status === "failed-safe" && unboughtReasons.has(operation.closed_reason ?? "")) {
      return new FulfillmentDomainError("The carrier sold no label for this purchase. Start a new one.");
    }
    if (operation.status === "failed-safe" && !operation.provider_invoked) {
      return new FulfillmentDomainError(
        `Postage label ${action} was closed before it reached the carrier. Start a new one.`,
      );
    }
    return new FulfillmentDomainError(`Postage label ${action} is pending durable reconciliation.`);
  }

  /**
   * Takes a stored operation up to the carrier's door. A failure on the way closes it, so the reconciliation can't
   * finish later what the seller was told had failed. When it can't be closed, the seller is told it is pending.
   */
  async function startPostageOperation(
    operation: PostageOperationAuthority,
    action: "purchase" | "void",
    admit: () => Promise<void> = async () => undefined,
  ): Promise<ClaimedPostageOperation> {
    let claim: ClaimedPostageOperation | null = null;
    try {
      claim = await claimReservedPostageOperation(deps.db, operation);
      if (!claim) throw new FulfillmentDomainError(`Postage label ${action} is already claimed.`);
      await admit();
      const invoking = await transitionPostageOperation(deps.db, {
        claim,
        from: "reserved",
        to: "invoking",
        providerInvoked: true,
      });
      if (!invoking) throw new FulfillmentDomainError(`Postage label ${action} claim was lost before invocation.`);
      return claim;
    } catch (error) {
      const disputed = error instanceof PaymentDisputedError;
      if (!disputed) console.error(`A postage label ${action} failed before the carrier was asked.`, error);
      const closed = await closeUnaskedPostageOperation(deps.db, {
        operation,
        claim,
        closedReason: disputed ? paymentDisputed : failedBeforeCarrier,
        completedAt: new Date().toISOString(),
      }).catch((closeError: unknown) => {
        console.error(`A postage label ${action} could not be closed.`, closeError);
        return null;
      });
      throw disputed ? error : unfinishedPostageOperation(closed ?? operation, action);
    }
  }

  async function getShipmentVersion(shipmentId: string) {
    const loaded = await repository.load(`fulfillment.shipment-${shipmentId}`);
    return loaded.version;
  }

  function operationHasProviderLabel(operation: FulfillmentPostageLabelOperationRecord) {
    return Boolean(operation.provider_shipment_id && operation.provider_label_id && operation.tracking_identifier);
  }

  async function recoverPurchasedLabelForOperation(operation: FulfillmentPostageLabelOperationRecord) {
    if (!postageLabelProvider.recoverPurchasedUspsLabel) {
      return null;
    }
    const request =
      operation.request_json && typeof operation.request_json === "object" && !Array.isArray(operation.request_json)
        ? (operation.request_json as Record<string, unknown>)
        : {};
    const recovered = await postageLabelProvider.recoverPurchasedUspsLabel({
      idempotencyKey: operation.idempotency_key,
      insuranceAmount: typeof request.insuranceAmount === "string" ? request.insuranceAmount : null,
    });
    if (!recovered) {
      return null;
    }
    await recordFulfillmentPostageLabelOperationProviderSucceeded(deps.db, {
      operationKey: operation.operation_key,
      providerShipmentId: recovered.providerShipmentId,
      providerLabelId: recovered.providerLabelId,
      trackingIdentifier: recovered.trackingIdentifier,
      updatedAt: recovered.purchasedAt,
    });
    return recovered;
  }

  async function attachPurchasedLabelForOperation(
    operation: FulfillmentPostageLabelOperationRecord,
    label: PurchasedPostageLabel,
    addressOverrideAudit: ShipmentLabelAddressOverrideAudit | null,
    context: EventStoreContext,
  ) {
    const loaded = await repository.load(`fulfillment.shipment-${operation.subject_id}`);
    if (
      loaded.state.postageProviderLabelId === label.providerLabelId ||
      loaded.state.trackingIdentifier === label.trackingIdentifier
    ) {
      await recordFulfillmentPostageLabelOperationSucceeded(deps.db, {
        operationKey: operation.operation_key,
        providerShipmentId: label.providerShipmentId,
        providerLabelId: label.providerLabelId,
        trackingIdentifier: label.trackingIdentifier,
        completedAt: label.purchasedAt,
      });
      return {
        shipmentId: operation.subject_id,
        version: loaded.version,
        trackingIdentifier: label.trackingIdentifier,
      };
    }

    if (loaded.state.status !== "awaiting-label") {
      throw new FulfillmentDomainError("Shipment is no longer awaiting a label.");
    }

    const result = await commandHandler({
      streamId: `fulfillment.shipment-${operation.subject_id}`,
      command: {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: label.carrierName,
        labelReference: label.labelReference,
        labelDocumentUrl: label.labelDocumentUrl,
        trackingIdentifier: label.trackingIdentifier,
        postageProviderName: label.providerName,
        postageProviderMode: label.providerMode,
        postageProviderShipmentId: label.providerShipmentId,
        postageProviderLabelId: label.providerLabelId,
        postageRateId: label.providerRateId,
        postageServiceLevel: label.serviceLevel,
        postageAmountCents: label.postageAmountCents,
        postageCurrency: label.postageCurrency,
        addressOverrideAudit,
        attachedAt: label.purchasedAt,
      },
      context,
    });
    await recordFulfillmentPostageLabelOperationSucceeded(deps.db, {
      operationKey: operation.operation_key,
      providerShipmentId: label.providerShipmentId,
      providerLabelId: label.providerLabelId,
      trackingIdentifier: label.trackingIdentifier,
      completedAt: label.purchasedAt,
    });

    return {
      shipmentId: operation.subject_id,
      version: result.version,
      trackingIdentifier: label.trackingIdentifier,
    };
  }

  function systemContextForOperation(
    operation: Pick<PostageOperationAuthority, "tenant_id" | "seller_account_id">,
  ): EventStoreContext {
    return {
      tenantId: operation.tenant_id as never,
      audit: {
        performedByUserId: "usr_fulfillment_system" as never,
        forAccountId: operation.seller_account_id as never,
      },
    };
  }

  function postageOperationRequestRecord(operation: PostageOperationAuthority) {
    if (
      !operation.request_json ||
      typeof operation.request_json !== "object" ||
      Array.isArray(operation.request_json)
    ) {
      throw new FulfillmentDomainError("Postage operation request is invalid.");
    }
    return operation.request_json as Record<string, unknown>;
  }

  /** The request keeps the addresses the label was bought with, and the shipment the ones they replaced. */
  function addressOverrideAuditForOperation(
    operation: PostageOperationAuthority,
    state: FulfillmentShipmentState,
  ): ShipmentLabelAddressOverrideAudit | null {
    const request = postageOperationRequestRecord(operation);
    const override = request.addressOverride;
    if (!override || typeof override !== "object" || Array.isArray(override)) return null;
    const { changedSide, reason, actor, timestamp } = override as Pick<
      ShipmentLabelAddressOverrideAudit,
      "changedSide" | "reason" | "actor" | "timestamp"
    >;
    const originalSenderSnapshot = normalizeAddressSnapshot(state.shippingOriginSnapshot, "Shipping origin");
    const originalRecipientSnapshot = normalizeAddressSnapshot(
      state.shippingDestinationSnapshot,
      "Shipping destination",
    );
    return {
      originalSenderSnapshot,
      submittedSenderAddress:
        changedSide === "recipient"
          ? originalSenderSnapshot
          : addressSnapshotFromPostage(request.sender as PostageAddress),
      originalRecipientSnapshot,
      submittedRecipientAddress:
        changedSide === "sender"
          ? originalRecipientSnapshot
          : addressSnapshotFromPostage(request.recipient as PostageAddress),
      changedSide,
      reason,
      actor,
      timestamp,
    };
  }

  function postageProviderLabelIdForOperation(operation: PostageOperationAuthority) {
    const request = postageOperationRequestRecord(operation);
    const postageProviderLabelId = operation.provider_label_id ?? request.providerLabelId;
    if (typeof postageProviderLabelId !== "string" || postageProviderLabelId.trim().length === 0) {
      throw new ShipmentHistoryPoisonedError("postage-provider-label-id-invalid");
    }
    return postageProviderLabelId;
  }

  function shipmentAcceptsLabelPurchase(state: FulfillmentShipmentState) {
    try {
      assertShipmentAcceptsLabelPurchase(state);
      return true;
    } catch (error) {
      if (error instanceof FulfillmentDomainError) return false;
      throw error;
    }
  }

  /**
   * Whether the shipment has this label, or had it and gave it up itself. The provider's shipment
   * names the label for certain; the other two cover labels recorded without it or since replaced.
   */
  function shipmentKnowsLabel(
    state: FulfillmentShipmentState,
    label: Omit<UnusedLabelVoidRequest, "purchaseOperationId">,
  ) {
    const tracking = (value: string | null) => value?.replace(/\s+/g, "").toUpperCase() || null;
    return (
      state.postageProviderShipmentId === label.providerShipmentId ||
      state.postageProviderLabelId === label.providerLabelId ||
      state.postageProviderLabelIds.includes(label.providerLabelId) ||
      (tracking(label.trackingIdentifier) !== null &&
        tracking(state.trackingIdentifier) === tracking(label.trackingIdentifier))
    );
  }

  /**
   * Asks the carrier to take back a label its shipment never used, and records the answer. The
   * provider reads how the refund stands before it asks, so a repeat after a crash asks nothing twice.
   * That settles an `ambiguous` one too, which a worker from before these voids can leave behind.
   * Another account can do neither, so it leaves the void alone until its own is clearly gone.
   */
  async function settleUnusedLabelVoid(operation: PostageOperationAuthority) {
    const accountChanged = fromAnotherPostageAccount(operation);
    if (accountChanged && Date.now() - new Date(operation.updated_at).getTime() < replacedAccountWaitMs) {
      return "pending";
    }
    if (!accountChanged && !postageLabelProvider.refundUspsShipment) return "pending";
    const from = operation.status === "ambiguous" ? "ambiguous" : "reserved";
    const claimOperation = from === "ambiguous" ? claimAmbiguousPostageOperation : claimReservedPostageOperation;
    const claim = await claimOperation(deps.db, operation);
    if (!claim) return "pending";
    const closeUnasked = async (closedReason: string) => {
      const closed = await transitionPostageOperation(deps.db, {
        claim,
        from,
        to: "failed-safe",
        closedReason,
        completedAt: new Date().toISOString(),
      });
      return closed ? "closed" : "pending";
    };
    const request = postageOperationRequestRecord(claim) as UnusedLabelVoidRequest;
    const { state } = await repository.load(`fulfillment.shipment-${claim.subject_id}`);
    if (shipmentKnowsLabel(state, request)) return closeUnasked("label-in-use");
    if (accountChanged || !postageLabelProvider.refundUspsShipment) return closeUnasked(postageAccountChanged);
    let refund: UspsShipmentRefund;
    try {
      refund = await postageLabelProvider.refundUspsShipment({ providerShipmentId: request.providerShipmentId });
    } catch (error) {
      await releasePostageOperationClaim(deps.db, claim);
      throw error;
    }
    const voidedAt = new Date().toISOString();
    const refused = refund.status === "rejected";
    const settled = await transitionPostageOperation(deps.db, {
      claim,
      from,
      to: refused ? "failed-safe" : "effect-applied",
      providerInvoked: true,
      providerResult: { refundStatus: refund.status, refundReference: refund.refundReference, voidedAt },
      closedReason: refused ? "provider-refund-rejected" : null,
      completedAt: voidedAt,
    });
    if (!settled) return "pending";
    return refused ? "closed" : "effect-applied";
  }

  async function finalizeAuthoritativePostageOperation(
    operation: PostageOperationAuthority,
    claim: NonNullable<Awaited<ReturnType<typeof claimPostageOperationForFinalization>>>,
  ): Promise<"effect-applied" | "closed" | "pending"> {
    const context = systemContextForOperation(operation);
    if (operation.subject_kind !== "shipment") {
      throw new ShipmentHistoryPoisonedError("postage-operation-subject-kind-mismatch");
    }
    const loaded = await repository.load(`fulfillment.shipment-${operation.subject_id}`);
    assertCompleteHistoryTenant(loaded.storedEvents, operation.tenant_id);
    if (String(loaded.state.sellerAccountId) !== operation.seller_account_id) {
      throw new ShipmentHistoryPoisonedError("shipment-seller-mismatch");
    }
    const providerResult = operation.provider_result_json;

    if (operation.operation_kind === "purchase-usps-label") {
      if (!providerResult || typeof providerResult !== "object" || Array.isArray(providerResult)) {
        throw new ShipmentHistoryPoisonedError("postage-provider-result-invalid");
      }
      const label = providerResult as PurchasedPostageLabel;
      if (
        typeof label.providerLabelId !== "string" ||
        typeof label.providerShipmentId !== "string" ||
        typeof label.trackingIdentifier !== "string" ||
        typeof label.purchasedAt !== "string"
      ) {
        throw new ShipmentHistoryPoisonedError("postage-provider-result-invalid");
      }
      if (!shipmentKnowsLabel(loaded.state, label)) {
        if (!shipmentAcceptsLabelPurchase(loaded.state)) {
          const unused = await voidUnusedPurchasedLabel(deps.db, {
            claim,
            request: {
              purchaseOperationId: operation.operation_id,
              providerShipmentId: label.providerShipmentId,
              providerLabelId: label.providerLabelId,
              trackingIdentifier: label.trackingIdentifier,
            },
          });
          if (!unused) return "pending";
          await settleUnusedLabelVoid(unused);
          return "closed";
        }
        await commandHandler({
          streamId: `fulfillment.shipment-${operation.subject_id}`,
          command: {
            type: "AttachShipmentLabel",
            shippingMethod: "standard",
            carrierName: label.carrierName,
            labelReference: label.labelReference,
            labelDocumentUrl: label.labelDocumentUrl,
            trackingIdentifier: label.trackingIdentifier,
            postageProviderName: label.providerName,
            postageProviderMode: label.providerMode,
            postageProviderShipmentId: label.providerShipmentId,
            postageProviderLabelId: label.providerLabelId,
            postageRateId: label.providerRateId,
            postageServiceLevel: label.serviceLevel,
            postageAmountCents: label.postageAmountCents,
            postageCurrency: label.postageCurrency,
            addressOverrideAudit: addressOverrideAuditForOperation(operation, loaded.state),
            attachedAt: label.purchasedAt,
          },
          context,
          expectedVersion: loaded.version,
        });
      }
      const completed = await transitionPostageOperation(deps.db, {
        claim,
        from: "provider-succeeded",
        to: "effect-applied",
        completedAt: label.purchasedAt,
      });
      return completed ? "effect-applied" : "pending";
    }

    if (operation.operation_kind === "void-label") {
      if (!providerResult || typeof providerResult !== "object" || Array.isArray(providerResult)) {
        throw new ShipmentHistoryPoisonedError("postage-provider-result-invalid");
      }
      const result = providerResult as Awaited<ReturnType<PostageLabelProvider["voidLabel"]>>;
      const refundStatus = normalizeProviderRefundStatus(result.refundStatus);
      if (!refundStatus && result.refundStatus !== "submitted") {
        throw new ShipmentHistoryPoisonedError("postage-provider-result-invalid");
      }
      if (loaded.state.labelStatus !== "voided" && loaded.state.labelStatus !== "void-rejected") {
        await commandHandler({
          streamId: `fulfillment.shipment-${operation.subject_id}`,
          command: {
            type: "VoidShipmentLabel",
            postageProviderLabelId: postageProviderLabelIdForOperation(operation),
            refundStatus: result.refundStatus,
            refundReference: result.refundReference,
            voidedAt: result.voidedAt,
          },
          context,
          expectedVersion: loaded.version,
        });
      }
      const completed = await transitionPostageOperation(deps.db, {
        claim,
        from: "provider-succeeded",
        to: "effect-applied",
        completedAt: result.voidedAt,
      });
      return completed ? "effect-applied" : "pending";
    }

    const completed = await transitionPostageOperation(deps.db, {
      claim,
      from: "provider-succeeded",
      to: "effect-applied",
      completedAt: new Date().toISOString(),
    });
    return completed ? "effect-applied" : "pending";
  }

  /**
   * Closes a purchase that is certain to have bought nothing, so the shipment can have another, and
   * leaves the reason on the shipment. False when the claim lapsed first and nothing changed.
   */
  async function closeUnboughtPurchase(
    claim: ClaimedPostageOperation,
    from: "invoking" | "ambiguous",
    closed: Readonly<{ reason: string; errorCode: string; message: string }>,
    context: EventStoreContext,
  ) {
    const now = new Date().toISOString();
    const operation = await transitionPostageOperation(deps.db, {
      claim,
      from,
      to: "failed-safe",
      providerInvoked: false,
      closedReason: closed.reason,
      completedAt: now,
    });
    if (!operation) return false;
    try {
      await commandHandler({
        streamId: `fulfillment.shipment-${claim.subject_id}`,
        command: {
          type: "RecordShipmentLabelPurchaseFailed",
          postageProviderName: claim.provider_name,
          postageProviderMode: claim.provider_mode,
          errorCode: closed.errorCode,
          errorMessage: closed.message,
          failedAt: now,
        },
        context,
      });
    } catch (error) {
      // A shipment that no longer waits for a label has no use for the reason.
      if (!(error instanceof FulfillmentDomainError)) throw error;
    }
    return true;
  }

  /**
   * Logs why the carrier's answer to a request is not known, and returns it to be stored: what kind of
   * error, and the provider's status and code. Its text stays out of both, since it can repeat an address.
   */
  function unknownCarrierAnswer(operation: PostageOperationAuthority, error: unknown) {
    const provider = error instanceof PostageLabelProviderError ? error : null;
    const failure = {
      error: error instanceof Error ? error.name : "unknown",
      httpStatus: provider?.httpStatus ?? null,
      providerCode: provider?.providerCode ?? null,
    };
    console.warn("The carrier's answer to a postage request is not known.", {
      shipmentId: operation.subject_id,
      operationId: operation.operation_id,
      operationKind: operation.operation_kind,
      ...failure,
    });
    return { failure };
  }

  /** The error of a purchase that failed before anything was bought, or null when a label may exist. */
  function unboughtPurchaseError(error: unknown) {
    return error instanceof PostageLabelProviderError && error.nothingBought ? error : null;
  }

  /** The label a purchase bought without the insurance it asked for, or null when the error names none. */
  function uninsuredBoughtLabel(error: unknown) {
    return error instanceof PostageLabelProviderError && error.capability === "insurance" ? error.boughtLabel : null;
  }

  /**
   * Ends a purchase whose label came without the insurance asked for. The label is never used: the
   * purchase closes and, in the same statement, the label gets the one void it can have, so no stop
   * in between leaves it bought and unclaimed. The shipment keeps the reason and can have another
   * label. False when the claim lapsed first and nothing changed.
   */
  async function giveBackUninsuredLabel(
    claim: ClaimedPostageOperation,
    from: "invoking" | "ambiguous",
    label: BoughtLabelReference,
    context: EventStoreContext,
  ) {
    const unused = await voidUnusedPurchasedLabel(deps.db, {
      claim,
      from,
      closedReason: labelUninsured,
      request: { purchaseOperationId: claim.operation_id, ...label },
    });
    if (!unused) return false;
    // The platform bears a refund the carrier refuses, so an operator must see when this keeps happening.
    console.warn("A label was sold without the insurance asked for.", {
      shipmentId: claim.subject_id,
      operationId: claim.operation_id,
      providerShipmentId: label.providerShipmentId,
    });
    try {
      await commandHandler({
        streamId: `fulfillment.shipment-${claim.subject_id}`,
        command: {
          type: "RecordShipmentLabelPurchaseFailed",
          postageProviderName: claim.provider_name,
          postageProviderMode: claim.provider_mode,
          errorCode: "postage_label_uninsured",
          errorMessage: labelUninsuredMessage,
          failedAt: new Date().toISOString(),
        },
        context,
      });
    } catch (error) {
      // A shipment that no longer waits for a label has no use for the reason.
      if (!(error instanceof FulfillmentDomainError)) throw error;
    }
    // While the carrier cannot be asked the void stays open, and the reconciliation asks.
    await settleUnusedLabelVoid(unused).catch(() => undefined);
    return true;
  }

  /**
   * Finds out what became of a purchase whose answer never came, by asking the carrier for the label
   * bought with its key. It never buys: a label found is attached, or voided when the shipment no
   * longer takes one, and none closes the purchase once a late answer is out of the question.
   */
  async function settleUnknownPurchase(operation: PostageOperationAuthority) {
    if (
      operation.operation_kind !== "purchase-usps-label" ||
      !operation.provider_idempotency_key ||
      !postageLabelProvider.recoverPurchasedUspsLabel ||
      // Another account knows nothing of it.
      fromAnotherPostageAccount(operation)
    ) {
      return "ambiguous";
    }
    const { insuranceAmount } = postageOperationRequestRecord(operation);
    let label: PurchasedPostageLabel | null;
    try {
      label = await postageLabelProvider.recoverPurchasedUspsLabel({
        idempotencyKey: operation.provider_idempotency_key,
        insuranceAmount: typeof insuranceAmount === "string" ? insuranceAmount : null,
      });
    } catch (error) {
      const uninsured = uninsuredBoughtLabel(error);
      if (!uninsured) throw error;
      const found = await claimAmbiguousPostageOperation(deps.db, operation);
      if (!found) return "pending";
      const context = systemContextForOperation(operation);
      return (await giveBackUninsuredLabel(found, "ambiguous", uninsured, context)) ? "closed" : "pending";
    }
    if (!label && Date.now() - new Date(operation.updated_at).getTime() < unknownPurchaseWaitMs) return "ambiguous";
    const claim = await claimAmbiguousPostageOperation(deps.db, operation);
    if (!claim) return "pending";
    if (!label) {
      const closed = await closeUnboughtPurchase(
        claim,
        "ambiguous",
        {
          reason: providerNotPurchased,
          errorCode: "postage_not_purchased",
          message: "The carrier sold no label for this purchase. You can try again.",
        },
        systemContextForOperation(operation),
      );
      return closed ? "closed" : "pending";
    }
    const succeeded = await transitionPostageOperation(deps.db, {
      claim,
      from: "ambiguous",
      to: "provider-succeeded",
      providerInvoked: true,
      providerShipmentId: label.providerShipmentId,
      providerLabelId: label.providerLabelId,
      trackingIdentifier: label.trackingIdentifier,
      providerResult: label,
    });
    if (!succeeded) return "pending";
    return finalizeAuthoritativePostageOperation(succeeded, succeeded as never);
  }

  /**
   * Finds out what became of a seller's void whose answer never came. The provider reads how the
   * refund stands before it asks, so the carrier is asked once however the first request ended.
   * A shipment that left with the label since keeps it, and the carrier is not asked. Another
   * account can do neither, so it leaves the void alone until its own is clearly gone, then closes
   * it: nobody will hear of that refund here, and the seller is told to ask support.
   */
  async function settleUnknownVoid(operation: PostageOperationAuthority) {
    const accountChanged = fromAnotherPostageAccount(operation);
    if (accountChanged && Date.now() - new Date(operation.updated_at).getTime() < replacedAccountWaitMs) {
      return "ambiguous";
    }
    if (!accountChanged && !postageLabelProvider.refundUspsShipment) return "ambiguous";
    const claim = await claimAmbiguousPostageOperation(deps.db, operation);
    if (!claim) return "pending";
    const { state } = await repository.load(`fulfillment.shipment-${claim.subject_id}`);
    // The carrier's own message may have put the answer on the shipment already.
    const recorded = state.labelStatus === "voided" || state.labelStatus === "void-rejected";
    const refusal = recorded && !accountChanged ? null : staleReservationRefusal(claim, state);
    if (refusal || !postageLabelProvider.refundUspsShipment) {
      const closed = await transitionPostageOperation(deps.db, {
        claim,
        from: "ambiguous",
        to: "failed-safe",
        closedReason: refusal ?? postageAccountChanged,
        completedAt: new Date().toISOString(),
      });
      return closed ? "closed" : "pending";
    }
    const request = postageOperationRequestRecord(claim);
    let refund: UspsShipmentRefund;
    try {
      refund = await postageLabelProvider.refundUspsShipment({
        providerShipmentId: String(request.providerShipmentId),
      });
    } catch (error) {
      unknownCarrierAnswer(claim, error);
      await releasePostageOperationClaim(deps.db, claim);
      throw error;
    }
    const answered = await transitionPostageOperation(deps.db, {
      claim,
      from: "ambiguous",
      to: "provider-succeeded",
      providerInvoked: true,
      providerShipmentId: String(request.providerShipmentId),
      providerLabelId: String(request.providerLabelId),
      trackingIdentifier: String(request.trackingIdentifier),
      providerResult: {
        providerName: claim.provider_name,
        providerMode: claim.provider_mode,
        refundReference: refund.refundReference,
        refundStatus: refund.status,
        voidedAt: new Date().toISOString(),
      },
    });
    if (!answered) return "pending";
    return finalizeAuthoritativePostageOperation(answered, answered as never);
  }

  async function invokeReservedPostageOperation(operation: PostageOperationAuthority, state: FulfillmentShipmentState) {
    const heldByDispute =
      operation.operation_kind === "purchase-usps-label" &&
      state.orderId !== null &&
      (await readOrderPaymentHold(deps.db, state.orderId)) !== null;
    const refusal = staleReservationRefusal(operation, state) ?? (heldByDispute ? paymentDisputed : null);
    const claim = await claimReservedPostageOperation(deps.db, operation);
    if (!claim) return null;
    if (refusal) {
      await transitionPostageOperation(deps.db, {
        claim,
        from: "reserved",
        to: "failed-safe",
        closedReason: refusal,
        completedAt: new Date().toISOString(),
      });
      return null;
    }
    const invoking = await transitionPostageOperation(deps.db, {
      claim,
      from: "reserved",
      to: "invoking",
      providerInvoked: true,
    });
    if (!invoking) return null;
    const request = postageOperationRequestRecord(operation);
    try {
      const providerResult =
        operation.operation_kind === "purchase-usps-label"
          ? await postageLabelProvider.purchaseUspsLabel({
              subjectKind: operation.subject_kind,
              subjectId: operation.subject_id,
              idempotencyKey: operation.provider_idempotency_key!,
              serviceLevel: String(request.serviceLevel),
              deliveryConfirmation: (request.deliveryConfirmation ?? null) as "signature" | null,
              insuranceAmount: (request.insuranceAmount ?? null) as string | null,
              labelSize: (request.labelSize ?? null) as "7x3" | null,
              sender: request.sender as PostageAddress,
              recipient: request.recipient as PostageAddress,
              package: request.package as PostagePackage,
            })
          : await postageLabelProvider.voidLabel({
              providerShipmentId: String(request.providerShipmentId),
              providerLabelId: String(request.providerLabelId),
              trackingIdentifier: String(request.trackingIdentifier),
            });
      return await transitionPostageOperation(deps.db, {
        claim,
        from: "invoking",
        to: "provider-succeeded",
        providerInvoked: true,
        providerShipmentId:
          operation.operation_kind === "purchase-usps-label"
            ? (providerResult as PurchasedPostageLabel).providerShipmentId
            : String(request.providerShipmentId),
        providerLabelId:
          operation.operation_kind === "purchase-usps-label"
            ? (providerResult as PurchasedPostageLabel).providerLabelId
            : String(request.providerLabelId),
        trackingIdentifier:
          operation.operation_kind === "purchase-usps-label"
            ? (providerResult as PurchasedPostageLabel).trackingIdentifier
            : String(request.trackingIdentifier),
        providerResult,
      });
    } catch (error) {
      const unbought = operation.operation_kind === "purchase-usps-label" ? unboughtPurchaseError(error) : null;
      if (
        unbought &&
        (await closeUnboughtPurchase(
          claim,
          "invoking",
          { reason: refusedBeforeBuying, errorCode: unbought.name, message: unbought.message },
          systemContextForOperation(operation),
        ))
      ) {
        return null;
      }
      const uninsured = operation.operation_kind === "purchase-usps-label" ? uninsuredBoughtLabel(error) : null;
      if (
        uninsured &&
        (await giveBackUninsuredLabel(claim, "invoking", uninsured, systemContextForOperation(operation)))
      ) {
        return null;
      }
      const unknown = unknownCarrierAnswer(operation, error);
      await transitionPostageOperation(deps.db, {
        claim,
        from: "invoking",
        to: "ambiguous",
        providerInvoked: true,
        // A purchase keeps only a label here.
        ...(operation.operation_kind === "void-label" ? { providerResult: unknown } : {}),
        closedReason: "invocation-outcome-unknown",
      });
      return null;
    }
  }

  /** Finds what a stored carrier event is about and applies it. The caller has reserved the event. */
  async function settleReservedCarrierEvent(
    event: PostageProviderWebhookEvent,
    payloadHash: string,
    context: EventStoreContext,
  ): Promise<PostageProviderWebhookProcessingResult> {
    const claimToken = randomUUID();
    const now = new Date();
    const claim = await deps.db.query<{ provider_event_id: string }>(
      `UPDATE fulfillment_postage_provider_events
       SET claim_token = $3, claim_generation = claim_generation + 1,
           claim_expires_at = $4, receipt_version = receipt_version + 1
       WHERE provider_event_id = $1 AND payload_hash = $2
         AND handoff_state IN ('reserved', 'outbound-pending', 'return-pending', 'unmatched')
         AND (claim_token IS NULL OR claim_expires_at <= $5)
       RETURNING provider_event_id`,
      [
        event.providerEventId,
        payloadHash,
        claimToken,
        new Date(now.getTime() + 60_000).toISOString(),
        now.toISOString(),
      ],
    );
    if (!claim.rows[0]) {
      return {
        status: "duplicate",
        providerEventId: event.providerEventId,
        eventKind: event.eventKind,
        shipmentId: null,
        processingResult: "pending",
      };
    }

    const match = await findSubjectForPostageProviderEvent(deps.db, event);
    if (match.ambiguous) {
      await deps.db.query(
        `UPDATE fulfillment_postage_provider_events
         SET handoff_state = 'quarantined', processing_result = 'multiple-authority-matches',
             receipt_version = receipt_version + 1
         WHERE provider_event_id = $1 AND payload_hash = $2 AND claim_token = $3`,
        [event.providerEventId, payloadHash, claimToken],
      );
      return {
        status: "recorded",
        providerEventId: event.providerEventId,
        eventKind: event.eventKind,
        shipmentId: null,
        processingResult: "quarantined",
      };
    }
    const subject = match.subject;
    let shipment = subject?.subject_kind === "shipment" ? subject : null;

    let processingResult = "recorded";
    let returnShipmentId: string | null = null;
    let processedSubject: Readonly<{
      subject_kind: PostageOperationSubjectKind;
      subject_id: string;
      tracking_identifier?: string | null;
    }> | null = subject;
    if (!subject) {
      if (event.eventKind === "tracking-status" && deps.returnTrackingFallback) {
        const fallback = await deps.returnTrackingFallback(event, context);
        returnShipmentId = fallback.returnShipmentId;
        processedSubject = fallback.returnShipmentId
          ? {
              subject_kind: "return-shipment",
              subject_id: fallback.returnShipmentId,
              tracking_identifier: event.trackingIdentifier ?? null,
            }
          : null;
        // A return whose page is not there yet is found by a later try.
        processingResult = ["unmatched", "pending"].includes(fallback.processingResult)
          ? "unmatched"
          : `return:${fallback.processingResult}`;
      } else {
        processingResult = "unmatched";
      }
    } else if (shipment) {
      try {
        const loaded = await repository.load(`fulfillment.shipment-${shipment.shipment_id}`);
        assertCompleteHistoryTenant(loaded.storedEvents, shipment.tenant_id);
        if (String(loaded.state.sellerAccountId) !== shipment.seller_account_id) {
          throw new ShipmentHistoryPoisonedError("shipment-seller-mismatch");
        }
        const effectContext = systemContextForOperation({
          tenant_id: shipment.tenant_id,
          seller_account_id: shipment.seller_account_id,
        });
        shipment = withStoredShipmentState(shipment, loaded.state);
        if (!shipment.matched_void_operation_key && !showsLabelOf(event, shipment)) {
          // The label is not on the shipment yet, or it left it.
          processingResult = "unmatched";
          processedSubject = null;
          shipment = null;
        } else if (event.eventKind === "tracking-status") {
          processingResult = await applyPostageProviderTrackingEvent(commandHandler, event, shipment, effectContext);
        } else if (event.eventKind === "refund-status") {
          processingResult = await applyPostageProviderRefundEvent(
            deps.db,
            commandHandler,
            event,
            shipment,
            effectContext,
          );
        }
      } catch (error) {
        if (
          error instanceof ShipmentLabelRefundTerminalConflictError ||
          error instanceof PostageVoidOperationInterleavingError
        ) {
          const conflictResult =
            error instanceof ShipmentLabelRefundTerminalConflictError
              ? "terminal-refund-status-conflict"
              : "postage-void-operation-interleaving";
          await deps.db.query(
            `UPDATE fulfillment_postage_provider_events
             SET handoff_state = 'quarantined', processing_result = $4,
                 receipt_version = receipt_version + 1
             WHERE provider_event_id = $1 AND payload_hash = $2 AND claim_token = $3`,
            [event.providerEventId, payloadHash, claimToken, conflictResult],
          );
          return {
            status: "recorded",
            providerEventId: event.providerEventId,
            eventKind: event.eventKind,
            shipmentId: subject.subject_id,
            processingResult: conflictResult,
          };
        }
        if (!(error instanceof ShipmentHistoryPoisonedError)) throw error;
        await quarantineShipmentTenantBinding(deps.db, {
          shipmentId: subject.subject_id,
          tenantId: subject.tenant_id,
          reasonCode: "postage-webhook-authority-mismatch",
        });
        await deps.db.query(
          `UPDATE fulfillment_postage_provider_events
           SET handoff_state = 'quarantined', processing_result = 'authority-mismatch',
               receipt_version = receipt_version + 1
           WHERE provider_event_id = $1 AND payload_hash = $2 AND claim_token = $3`,
          [event.providerEventId, payloadHash, claimToken],
        );
        return {
          status: "recorded",
          providerEventId: event.providerEventId,
          eventKind: event.eventKind,
          shipmentId: null,
          processingResult: "quarantined",
        };
      }
    }

    await recordProcessedPostageProviderEvent(
      deps.db,
      event,
      processedSubject,
      processingResult,
      payloadHash,
      claimToken,
    );

    return {
      status: "recorded",
      providerEventId: event.providerEventId,
      eventKind: event.eventKind,
      shipmentId: shipment?.shipment_id ?? returnShipmentId,
      subjectKind: processedSubject?.subject_kind ?? null,
      subjectId: processedSubject?.subject_id ?? null,
      processingResult,
    };
  }

  return {
    commandHandler,
    shipmentGroupAdmissionAuthority,
    shipmentGroupAdmissionHandlers,
    processPostageProviderWebhook: async (input, context) => {
      const event = await postageWebhookGateway.processPostageProviderWebhook(input);
      if (!event) {
        return { status: "ignored", processingResult: "ignored" };
      }

      const reservation = await reservePostageProviderEvent(deps.db, event);
      if (!reservation.hashMatches) {
        return {
          status: "duplicate",
          providerEventId: event.providerEventId,
          eventKind: event.eventKind,
          shipmentId: null,
          processingResult: "quarantined-hash-mismatch",
        };
      }
      if (!reservation.inserted && ["completed", "quarantined"].includes(reservation.handoff_state)) {
        return {
          status: "duplicate",
          providerEventId: event.providerEventId,
          eventKind: event.eventKind,
          shipmentId: null,
          processingResult: reservation.processing_result,
        };
      }
      return settleReservedCarrierEvent(event, reservation.payloadHash, context);
    },
    retryUnmatchedCarrierEvents: (params, context) =>
      retryUnmatchedCarrierEvents(
        deps.db,
        (event, payloadHash) => settleReservedCarrierEvent(event, payloadHash, context),
        params,
      ),
    settleUndecidedLabelRefunds: async (context) => {
      const { readUspsShipmentRefund } = postageLabelProvider;
      if (!readUspsShipmentRefund) return { checked: 0, settled: 0, waiting: 0, failed: 0, problems: [] };
      return settleUndecidedLabelRefunds(deps.db, async (undecided) => {
        // Another account knows nothing of it.
        if (fromAnotherPostageAccount(undecided)) return { state: "waiting", why: "other-postage-account" };
        const providerShipmentId = undecided.provider_shipment_id;
        const refund = await readUspsShipmentRefund({ providerShipmentId });
        if (!refund) return { state: "waiting", why: "no-refund-at-carrier" };
        if (refund.status === "submitted") return { state: "waiting", why: "undecided" };
        const decidedAt = new Date().toISOString();
        const event: PostageProviderWebhookEvent = {
          // The carrier's own events have ids of theirs. A look that stopped halfway is finished by the event retry.
          providerEventId: `refund-check:${undecided.operation_id}:${decidedAt}`,
          providerName: undecided.provider_name,
          providerMode: postageLabelProvider.providerMode,
          eventKind: "refund-status",
          providerObjectReference: refund.refundReference ?? providerShipmentId,
          providerShipmentId,
          status: refund.status,
          occurredAt: decidedAt,
          payload: {},
        };
        const reservation = await reservePostageProviderEvent(deps.db, event);
        const applied = await settleReservedCarrierEvent(event, reservation.payloadHash, context);
        const processingResult = applied.processingResult ?? applied.status;
        return processingResult.startsWith("refund-") || processingResult === "terminal-refund-status-ignored"
          ? { state: "settled" }
          : { state: "not-applied", detail: processingResult };
      });
    },
    createShipmentForReadyOrder: async (params) => {
      const sourceShipmentId = params.sourceIdentity
        ? deterministicShipmentId(params.sourceIdentity.eventId, params.orderId)
        : null;
      if (sourceShipmentId) {
        const existing = await repository.load(`fulfillment.shipment-${sourceShipmentId}`);
        if (existing.version > 0) {
          assertCompleteHistoryTenant(existing.storedEvents, String(params.context.tenantId));
          if (String(existing.state.orderId) !== params.orderId) {
            throw new ShipmentHistoryPoisonedError("Shipment source identity was reused for a different order.");
          }
          return { shipmentId: null };
        }
      }
      const existingShipmentId = await findExistingShipmentIdForOrder(deps.db, params.orderId);
      if (existingShipmentId) {
        return { shipmentId: null };
      }

      const order = await loadReadyOrderSnapshot(deps.db, params.orderId);
      if (!order) {
        return { shipmentId: null };
      }

      const shipmentId = sourceShipmentId ?? (createId("shp") as ShipmentId);
      await commandHandler({
        streamId: `fulfillment.shipment-${shipmentId}`,
        command: {
          type: "CreateShipment",
          shipmentId,
          orderId: order.order_id as OrderId,
          buyerAccountId: order.buyer_account_id as AccountId,
          sellerAccountId: order.seller_account_id as AccountId,
          shippingOption: order.shipping_option,
          shippingDestinationSnapshot: order.shipping_destination_snapshot,
          shippingOriginSnapshot: order.shipping_origin_snapshot,
          shippingPlanSnapshot: order.shipping_plan_snapshot,
          lines: order.lines.map((line) => ({
            lineId: createId("spl"),
            orderLineId: line.order_line_id,
            catalogItemId: line.catalog_catalog_item_id as CatalogItemId,
            productId: line.product_id as ProductKey,
            itemTitle: line.item_title,
            itemSubtitle: line.item_subtitle,
            productSummary: line.product_summary,
            quantity: line.quantity,
            packingConfirmedQuantity: 0,
            packingConfirmedAt: null,
          })),
          createdAt: params.readyForFulfillmentAt,
        },
        context: params.context,
      });

      return { shipmentId };
    },
    cancelShipmentForCancelledOrder: async (params) => {
      if (
        !params.sourceIdentity.eventId ||
        !params.sourceIdentity.streamId ||
        !Number.isInteger(params.sourceIdentity.streamVersion) ||
        params.sourceIdentity.streamVersion < 1 ||
        !["ordering.order.cancelled", "payments.payment-fraud-warning-received"].includes(
          params.sourceIdentity.eventType,
        )
      ) {
        throw new ShipmentHistoryPoisonedError("Shipment cancellation source identity is invalid.");
      }
      const cancelled: ShipmentId[] = [];
      for (const shipmentId of await listShipmentIdsForOrder(deps.db, params.orderId)) {
        const loaded = await repository.load(`fulfillment.shipment-${shipmentId}`);
        assertCompleteHistoryTenant(loaded.storedEvents, String(params.context.tenantId));
        if (String(loaded.state.orderId) !== params.orderId) {
          throw new ShipmentHistoryPoisonedError("Shipment cancellation source identity was reused for another order.");
        }
        const result = await commandHandler({
          streamId: `fulfillment.shipment-${shipmentId}`,
          command: {
            type: "CancelShipment",
            cancelledAt: params.cancelledAt,
            cancellationSignal: {
              orderId: params.orderId as OrderId,
              reason: params.reason,
              origin: params.origin,
            },
          },
          context: params.context,
          expectedVersion: loaded.version,
        });
        if (result.newEvents.length > 0) cancelled.push(shipmentId as ShipmentId);
      }

      return { shipmentIds: cancelled };
    },
    cancelShipment: async (params, context) => {
      await requireSellerShipment(
        params.shipmentId,
        params.sellerAccountId,
        params.mutationAttemptId ? context : undefined,
      );
      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "cancel-shipment",
            admit: assertShipmentCanBeCancelled,
            command: () => ({ type: "CancelShipment", cancelledAt: new Date().toISOString() }),
            successStatus: "cancelled",
          },
          context,
        );
      }
      assertShipmentCanBeCancelled((await repository.load(`fulfillment.shipment-${params.shipmentId}`)).state);
      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: { type: "CancelShipment", cancelledAt: new Date().toISOString() },
        context,
      });
      return { shipmentId: params.shipmentId, version: result.version };
    },
    packShipment: async (params, context) => {
      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "prepare-package",
            admit: refuseWhilePaymentDisputed,
            request: { packageCount: params.packageCount },
            command: () => ({
              type: "PrepareShipmentPackage",
              packageCount: params.packageCount,
              preparedAt: new Date().toISOString(),
            }),
            successStatus: "packed",
          },
          context,
        );
      }
      await requireSellerShipment(params.shipmentId, params.sellerAccountId);
      await refuseStoredWhilePaymentDisputed(params.shipmentId);

      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "PrepareShipmentPackage",
          packageCount: params.packageCount,
          preparedAt: new Date().toISOString(),
        },
        context,
      });

      return { shipmentId: params.shipmentId, version: result.version };
    },
    startPackingShipment: async (params, context) => {
      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "start-packing",
            admit: refuseWhilePaymentDisputed,
            command: () => ({ type: "StartShipmentPacking", startedAt: new Date().toISOString() }),
            successStatus: "packing",
          },
          context,
        );
      }
      await requireSellerShipment(params.shipmentId, params.sellerAccountId);
      await refuseStoredWhilePaymentDisputed(params.shipmentId);

      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "StartShipmentPacking",
          startedAt: new Date().toISOString(),
        },
        context,
      });

      return { shipmentId: params.shipmentId, version: result.version };
    },
    confirmPackingLine: async (params, context) => {
      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "confirm-packing-line",
            admit: refuseWhilePaymentDisputed,
            target: params.lineId,
            command: () => ({
              type: "ConfirmShipmentPackingLine",
              lineId: params.lineId as ShipmentLineId,
              confirmedAt: new Date().toISOString(),
            }),
            successStatus: "confirmed",
          },
          context,
        );
      }
      await requireSellerShipment(params.shipmentId, params.sellerAccountId);
      await refuseStoredWhilePaymentDisputed(params.shipmentId);

      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "ConfirmShipmentPackingLine",
          lineId: params.lineId as ShipmentLineId,
          confirmedAt: new Date().toISOString(),
        },
        context,
      });

      return { shipmentId: params.shipmentId, version: result.version };
    },
    unconfirmPackingLine: async (params, context) => {
      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "unconfirm-packing-line",
            target: params.lineId,
            command: () => ({
              type: "UnconfirmShipmentPackingLine",
              lineId: params.lineId as ShipmentLineId,
              unconfirmedAt: new Date().toISOString(),
            }),
            successStatus: "unconfirmed",
          },
          context,
        );
      }
      await requireSellerShipment(params.shipmentId, params.sellerAccountId);

      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "UnconfirmShipmentPackingLine",
          lineId: params.lineId as ShipmentLineId,
          unconfirmedAt: new Date().toISOString(),
        },
        context,
      });

      return { shipmentId: params.shipmentId, version: result.version };
    },
    setPackingLineQuantity: async (params, context) => {
      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "set-packing-line-quantity",
            admit: refuseWhilePaymentDisputed,
            target: params.lineId,
            request: { confirmedQuantity: params.confirmedQuantity },
            command: () => ({
              type: "SetShipmentPackingLineQuantity",
              lineId: params.lineId as ShipmentLineId,
              confirmedQuantity: params.confirmedQuantity,
              setAt: new Date().toISOString(),
            }),
            successStatus: "quantity-set",
          },
          context,
        );
      }
      await requireSellerShipment(params.shipmentId, params.sellerAccountId);
      await refuseStoredWhilePaymentDisputed(params.shipmentId);

      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "SetShipmentPackingLineQuantity",
          lineId: params.lineId as ShipmentLineId,
          confirmedQuantity: params.confirmedQuantity,
          setAt: new Date().toISOString(),
        },
        context,
      });

      return { shipmentId: params.shipmentId, version: result.version };
    },
    purchaseUspsLabel: async (params, context) => {
      const shipment = await requireSellerShipment(
        params.shipmentId,
        params.sellerAccountId,
        params.mutationAttemptId ? context : undefined,
      );
      const { senderSnapshot, recipientSnapshot, submittedSender, submittedRecipient } = readLabelAddresses(
        shipment,
        params,
      );
      const senderChanged = !addressSnapshotsEqual(senderSnapshot, submittedSender);
      const recipientChanged = !addressSnapshotsEqual(recipientSnapshot, submittedRecipient);
      const changedSide = changedAddressSnapshotSide(senderChanged, recipientChanged);
      const overrideReason = params.overrideReason?.trim() ?? "";
      if (changedSide && overrideReason.length === 0) {
        throw new FulfillmentDomainError(
          "Address override reason is required when label addresses differ from shipment snapshots.",
        );
      }
      const purchasedAt = new Date().toISOString();
      const addressOverrideAudit = changedSide
        ? {
            originalSenderSnapshot: senderSnapshot,
            submittedSenderAddress: submittedSender,
            originalRecipientSnapshot: recipientSnapshot,
            submittedRecipientAddress: submittedRecipient,
            changedSide,
            reason: overrideReason,
            actor: context.audit.performedByUserId,
            timestamp: purchasedAt,
          }
        : null;
      const sender = postageAddressFromSnapshot(submittedSender);
      const recipient = postageAddressFromSnapshot(submittedRecipient);
      const labelPackage = params.package ?? postagePackageFromShippingPlan(shipment.shipping_plan_snapshot);
      const serviceLevel = params.serviceLevel ?? defaultUspsServiceLevel(labelPackage);
      const deliveryConfirmation = postageDeliveryConfirmationFromShippingPlan(shipment.shipping_plan_snapshot);
      const insuranceAmount = postageInsuranceAmountFromShippingPlan(shipment.shipping_plan_snapshot);
      const labelSize = postageLabelSizeFromPackage(labelPackage);
      try {
        assertPostagePolicyCompliance(shipment.shipping_plan_snapshot, labelPackage, serviceLevel);
      } catch (error) {
        await commandHandler({
          streamId: `fulfillment.shipment-${params.shipmentId}`,
          command: {
            type: "RecordShipmentLabelPurchaseFailed",
            postageProviderName: postageLabelProvider.providerName,
            postageProviderMode: postageLabelProvider.providerMode,
            errorCode: postageLabelFailureErrorCode(error),
            errorMessage: error instanceof Error ? error.message : "Label purchase failed.",
            failedAt: new Date().toISOString(),
          },
          context,
        });
        throw new FulfillmentDomainError(error instanceof Error ? error.message : "Label purchase failed.");
      }
      const authoritativeRequest = postageLabelOperationRequest({
        subjectKind: "shipment",
        subjectId: params.shipmentId,
        serviceLevel,
        deliveryConfirmation,
        insuranceAmount,
        labelSize,
        sender,
        recipient,
        labelPackage,
        addressOverrideAudit,
        shippingPlanSnapshot: shipment.shipping_plan_snapshot,
      });

      if (params.mutationAttemptId) {
        const tenantId = String(context.tenantId);
        const keyDigest = fulfillmentMutationKeyDigest({
          tenantId,
          sellerAccountId: params.sellerAccountId,
          subjectKind: "shipment",
          key: params.mutationAttemptId,
        });
        const priorOperation = await findPostageOperationByDigest(deps.db, {
          tenantId,
          sellerAccountId: params.sellerAccountId,
          subjectKind: "shipment",
          subjectId: params.shipmentId,
          keyDigest,
        });
        // A repeat is about the label it asked for first, also after that one was voided.
        const targetKey =
          priorOperation?.target_key ?? `purchase:${params.shipmentId}:${shipment.label_voided_at ?? "initial"}`;
        const requestHash = fulfillmentMutationRequestHash({
          commandKind: "purchase-usps-label",
          tenantId,
          sellerAccountId: params.sellerAccountId,
          shipmentId: params.shipmentId,
          target: targetKey,
          // The override's time is this attempt's. The same purchase asked again is not another one.
          request: {
            ...authoritativeRequest,
            addressOverride: addressOverrideAudit
              ? {
                  changedSide: addressOverrideAudit.changedSide,
                  reason: addressOverrideAudit.reason,
                  actor: addressOverrideAudit.actor,
                }
              : null,
          },
        });
        if (!priorOperation) {
          await requireStoredShipmentAcceptsLabelPurchase(params.shipmentId);
          // Read after the shipment: when this key made the step that let it take a label, that is found here.
          const otherStep = await readFulfillmentMutationAttempt({
            eventStore: deps.eventStore,
            context,
            key: params.mutationAttemptId,
            subjectKind: "shipment",
            subjectId: params.shipmentId,
            sellerAccountId: params.sellerAccountId,
          });
          if (otherStep) throw new FulfillmentMutationConflictError(keyUsedForAnotherRequest);
        }
        const reservation = await reservePostageOperation(deps.db, {
          tenantId,
          sellerAccountId: params.sellerAccountId,
          subjectKind: "shipment",
          subjectId: params.shipmentId,
          keyDigest,
          requestHash,
          targetKey,
          operationKind: "purchase-usps-label",
          providerName: postageLabelProvider.providerName,
          providerMode: postageLabelProvider.providerMode,
          request: authoritativeRequest,
          now: purchasedAt,
        });
        let operation = reservation.operation;
        if (reservation.targetConflict) {
          throw new FulfillmentDomainError("Another immutable postage operation already owns this label target.");
        }
        if (!reservation.created) {
          if (operation.status === "effect-applied" && operation.tracking_identifier) {
            return {
              shipmentId: params.shipmentId,
              version: await getShipmentVersion(params.shipmentId),
              trackingIdentifier: operation.tracking_identifier,
            };
          }
          if (operation.status === "provider-succeeded" && operation.provider_result_json) {
            const label = operation.provider_result_json as PurchasedPostageLabel;
            const loaded = await repository.load(`fulfillment.shipment-${params.shipmentId}`);
            assertCompleteHistoryTenant(loaded.storedEvents, tenantId);
            const attached = shipmentKnowsLabel(loaded.state, label);
            // The reconciliation gives it back.
            if (!attached && !shipmentAcceptsLabelPurchase(loaded.state)) {
              throw new FulfillmentDomainError(labelNotNeeded);
            }
            const claim = await takeOverBoughtPostageOperation(deps.db, operation);
            if (!attached) {
              if (!claim) throw new FulfillmentDomainError("Postage label purchase is pending durable reconciliation.");
              await commandHandler({
                streamId: `fulfillment.shipment-${params.shipmentId}`,
                command: {
                  type: "AttachShipmentLabel",
                  shippingMethod: "standard",
                  carrierName: label.carrierName,
                  labelReference: label.labelReference,
                  labelDocumentUrl: label.labelDocumentUrl,
                  trackingIdentifier: label.trackingIdentifier,
                  postageProviderName: label.providerName,
                  postageProviderMode: label.providerMode,
                  postageProviderShipmentId: label.providerShipmentId,
                  postageProviderLabelId: label.providerLabelId,
                  postageRateId: label.providerRateId,
                  postageServiceLevel: label.serviceLevel,
                  postageAmountCents: label.postageAmountCents,
                  postageCurrency: label.postageCurrency,
                  addressOverrideAudit: addressOverrideAuditForOperation(operation, loaded.state),
                  attachedAt: label.purchasedAt,
                },
                context,
                expectedVersion: loaded.version,
              });
            }
            if (claim) {
              await transitionPostageOperation(deps.db, {
                claim,
                from: "provider-succeeded",
                to: "effect-applied",
                completedAt: label.purchasedAt,
              });
            }
            return {
              shipmentId: params.shipmentId,
              version: await getShipmentVersion(params.shipmentId),
              trackingIdentifier: label.trackingIdentifier,
            };
          }
          throw unfinishedPostageOperation(operation, "purchase");
        }

        const claim = await startPostageOperation(operation, "purchase", async () => {
          // Asked again now that the purchase is stored: the payment may have been disputed since the first look.
          const hold = await readOrderPaymentHold(deps.db, shipment.order_id);
          if (hold) throw new PaymentDisputedError(hold);
        });

        let purchasedLabel: PurchasedPostageLabel;
        try {
          purchasedLabel = await postageLabelProvider.purchaseUspsLabel({
            subjectKind: "shipment",
            subjectId: params.shipmentId,
            idempotencyKey: operation.provider_idempotency_key!,
            serviceLevel,
            deliveryConfirmation,
            insuranceAmount,
            labelSize,
            sender,
            recipient,
            package: labelPackage,
          });
        } catch (error) {
          const unbought = unboughtPurchaseError(error);
          if (
            unbought &&
            (await closeUnboughtPurchase(
              claim,
              "invoking",
              { reason: refusedBeforeBuying, errorCode: unbought.name, message: unbought.message },
              context,
            ))
          ) {
            throw new FulfillmentDomainError(unbought.message);
          }
          const uninsured = uninsuredBoughtLabel(error);
          if (uninsured && (await giveBackUninsuredLabel(claim, "invoking", uninsured, context))) {
            throw new FulfillmentDomainError(labelUninsuredMessage);
          }
          unknownCarrierAnswer(claim, error);
          await transitionPostageOperation(deps.db, {
            claim,
            from: "invoking",
            to: "ambiguous",
            providerInvoked: true,
            closedReason: "invocation-outcome-unknown",
          });
          throw new FulfillmentDomainError("Postage label purchase outcome is ambiguous; reconciliation is required.");
        }
        const providerSucceeded = await transitionPostageOperation(deps.db, {
          claim,
          from: "invoking",
          to: "provider-succeeded",
          providerInvoked: true,
          providerShipmentId: purchasedLabel.providerShipmentId,
          providerLabelId: purchasedLabel.providerLabelId,
          trackingIdentifier: purchasedLabel.trackingIdentifier,
          providerResult: purchasedLabel,
        });
        if (!providerSucceeded) {
          throw new FulfillmentDomainError(
            "Postage label purchase claim was lost after invocation; reconciliation is required.",
          );
        }
        operation = providerSucceeded;

        const loaded = await repository.load(`fulfillment.shipment-${params.shipmentId}`);
        assertCompleteHistoryTenant(loaded.storedEvents, tenantId);
        if (loaded.state.postageProviderLabelId !== purchasedLabel.providerLabelId) {
          await commandHandler({
            streamId: `fulfillment.shipment-${params.shipmentId}`,
            command: {
              type: "AttachShipmentLabel",
              shippingMethod: "standard",
              carrierName: purchasedLabel.carrierName,
              labelReference: purchasedLabel.labelReference,
              labelDocumentUrl: purchasedLabel.labelDocumentUrl,
              trackingIdentifier: purchasedLabel.trackingIdentifier,
              postageProviderName: purchasedLabel.providerName,
              postageProviderMode: purchasedLabel.providerMode,
              postageProviderShipmentId: purchasedLabel.providerShipmentId,
              postageProviderLabelId: purchasedLabel.providerLabelId,
              postageRateId: purchasedLabel.providerRateId,
              postageServiceLevel: purchasedLabel.serviceLevel,
              postageAmountCents: purchasedLabel.postageAmountCents,
              postageCurrency: purchasedLabel.postageCurrency,
              addressOverrideAudit,
              attachedAt: purchasedLabel.purchasedAt,
            },
            context,
            expectedVersion: loaded.version,
          });
        }
        const completed = await transitionPostageOperation(deps.db, {
          claim,
          from: "provider-succeeded",
          to: "effect-applied",
          completedAt: purchasedLabel.purchasedAt,
        });
        if (!completed) throw new FulfillmentDomainError("Postage label finalization requires reconciliation.");
        return {
          shipmentId: params.shipmentId,
          version: await getShipmentVersion(params.shipmentId),
          trackingIdentifier: purchasedLabel.trackingIdentifier,
        };
      }
      const operationKey = buildPurchaseUspsLabelOperationKey(shipment);
      const operation = await recordFulfillmentPostageLabelOperationPending(deps.db, {
        operationKey,
        operationKind: "purchase-usps-label",
        subjectKind: "shipment",
        subjectId: params.shipmentId,
        providerName: postageLabelProvider.providerName,
        providerMode: postageLabelProvider.providerMode,
        idempotencyKey: operationKey,
        request: postageLabelOperationRequest({
          subjectKind: "shipment",
          subjectId: params.shipmentId,
          serviceLevel,
          deliveryConfirmation,
          insuranceAmount,
          labelSize,
          labelPackage,
          addressOverrideAudit: addressOverrideAudit
            ? {
                changedSide: addressOverrideAudit.changedSide,
                reason: addressOverrideAudit.reason,
                actor: addressOverrideAudit.actor,
                timestamp: addressOverrideAudit.timestamp,
              }
            : null,
          shippingPlanSnapshot: shipment.shipping_plan_snapshot,
        }),
        createdAt: purchasedAt,
      });

      if (!operation.operation_reserved) {
        if (operation.status === "succeeded") {
          if (!operation.tracking_identifier) {
            throw new FulfillmentDomainError("Postage label purchase already completed without tracking metadata.");
          }
          return {
            shipmentId: params.shipmentId,
            version: await getShipmentVersion(params.shipmentId),
            trackingIdentifier: operation.tracking_identifier,
          };
        }

        if (operation.status === "provider-succeeded" || operationHasProviderLabel(operation)) {
          const recoveredLabel = await recoverPurchasedLabelForOperation(operation);
          if (!recoveredLabel) {
            throw new FulfillmentDomainError(
              "Postage label purchase is pending provider reconciliation; retry after recovery completes.",
            );
          }
          return attachPurchasedLabelForOperation(operation, recoveredLabel, addressOverrideAudit, context);
        }

        throw new FulfillmentDomainError(
          "Postage label purchase is already in progress; retry after recovery completes.",
        );
      }
      try {
        await requireStoredShipmentAcceptsLabelPurchase(params.shipmentId);
      } catch (error) {
        await recordFulfillmentPostageLabelOperationFailed(deps.db, {
          operationKey,
          errorMessage: error instanceof Error ? error.message : "Label purchase was refused.",
        });
        throw error;
      }

      let purchasedLabel;
      try {
        purchasedLabel = await postageLabelProvider.purchaseUspsLabel({
          subjectKind: "shipment",
          subjectId: params.shipmentId,
          idempotencyKey: operationKey,
          serviceLevel,
          deliveryConfirmation,
          insuranceAmount,
          labelSize,
          sender,
          recipient,
          package: labelPackage,
        });
      } catch (error) {
        await commandHandler({
          streamId: `fulfillment.shipment-${params.shipmentId}`,
          command: {
            type: "RecordShipmentLabelPurchaseFailed",
            postageProviderName: postageLabelProvider.providerName,
            postageProviderMode: postageLabelProvider.providerMode,
            errorCode: postageLabelFailureErrorCode(error),
            errorMessage: error instanceof Error ? error.message : "Label purchase failed.",
            failedAt: new Date().toISOString(),
          },
          context,
        });
        throw new FulfillmentDomainError(error instanceof Error ? error.message : "Label purchase failed.");
      }
      await recordFulfillmentPostageLabelOperationProviderSucceeded(deps.db, {
        operationKey,
        providerShipmentId: purchasedLabel.providerShipmentId,
        providerLabelId: purchasedLabel.providerLabelId,
        trackingIdentifier: purchasedLabel.trackingIdentifier,
        updatedAt: purchasedLabel.purchasedAt,
      });

      return attachPurchasedLabelForOperation(operation, purchasedLabel, addressOverrideAudit, context);
    },
    listStalePostageOperationLocators: async (params) => listStalePostageOperationLocators(deps.db, params),
    reconcilePostageOperationLocator: async (locator) => {
      const operation = await findPostageOperationByLocator(deps.db, locator);
      if (!operation) return { outcome: "missing" };
      try {
        if (operation.subject_kind !== "shipment") {
          throw new ShipmentHistoryPoisonedError("postage-operation-subject-kind-mismatch");
        }
        const loaded = await repository.load(`fulfillment.shipment-${operation.subject_id}`);
        assertCompleteHistoryTenant(loaded.storedEvents, operation.tenant_id);
        if (
          operation.operation_id !== locator.operationId ||
          operation.tenant_id !== locator.tenantId ||
          operation.subject_kind !== locator.subjectKind ||
          operation.subject_id !== locator.subjectId ||
          String(loaded.state.sellerAccountId) !== operation.seller_account_id
        ) {
          throw new ShipmentHistoryPoisonedError("postage-operation-authority-mismatch");
        }

        if (operation.status === "invoking") {
          const expired = await expireInvokingPostageOperation(deps.db, operation.operation_id, operation.tenant_id);
          return { outcome: expired ? "ambiguous" : "pending" };
        }
        if (
          operation.operation_kind === "orphan-label-void" &&
          (operation.status === "reserved" || operation.status === "ambiguous")
        ) {
          return { outcome: await settleUnusedLabelVoid(operation) };
        }
        if (operation.status === "reserved") {
          const succeeded = await invokeReservedPostageOperation(operation, loaded.state);
          if (!succeeded) {
            const current = await findPostageOperationByLocator(deps.db, locator);
            if (current?.status === "failed-safe") return { outcome: "closed" };
            return { outcome: current?.status === "ambiguous" ? "ambiguous" : "pending" };
          }
          return { outcome: await finalizeAuthoritativePostageOperation(succeeded, succeeded as never) };
        }
        if (operation.status === "provider-succeeded") {
          const claim = await claimPostageOperationForFinalization(deps.db, operation);
          if (!claim) return { outcome: "pending" };
          return { outcome: await finalizeAuthoritativePostageOperation(claim, claim) };
        }
        if (operation.status === "ambiguous") {
          const settle = operation.operation_kind === "void-label" ? settleUnknownVoid : settleUnknownPurchase;
          return { outcome: await settle(operation) };
        }
        return { outcome: "effect-applied" };
      } catch (error) {
        if (error instanceof ShipmentHistoryPoisonedError) {
          await quarantineShipmentTenantBinding(deps.db, {
            shipmentId: operation.subject_id,
            tenantId: operation.tenant_id,
            reasonCode: "postage-operation-authority-mismatch",
          });
          return { outcome: "quarantined" };
        }
        throw error;
      }
    },
    voidLabel: async (params, context) => {
      const shipment = await requireSellerShipment(
        params.shipmentId,
        params.sellerAccountId,
        params.mutationAttemptId ? context : undefined,
      );
      if (params.mutationAttemptId) {
        const tenantId = String(context.tenantId);
        const { shipmentId, sellerAccountId } = params;
        const subject = { tenantId, sellerAccountId, subjectKind: "shipment" } as const;
        const keyDigest = fulfillmentMutationKeyDigest({ ...subject, key: params.mutationAttemptId });
        const prior = await findPostageOperationByDigest(deps.db, { ...subject, subjectId: shipmentId, keyDigest });
        // The shipment has no label any more, so a repeat of a finished void is answered before one is looked for.
        if (prior?.operation_kind === "void-label" && prior.status === "effect-applied") {
          return { shipmentId, version: await getShipmentVersion(shipmentId) };
        }
      }
      const loaded = await repository.load(`fulfillment.shipment-${params.shipmentId}`);
      if (
        !shipment.postage_provider_shipment_id ||
        !shipment.postage_provider_label_id ||
        !shipment.tracking_identifier
      ) {
        throw new FulfillmentDomainError("Shipment does not have a purchased label.");
      }

      const voidRequestedAt = new Date().toISOString();
      decideFulfillmentShipment(loaded.state, {
        type: "VoidShipmentLabel",
        postageProviderLabelId: shipment.postage_provider_label_id,
        refundStatus: "submitted",
        voidedAt: voidRequestedAt,
      });
      // The configured account knows nothing of the label, so its answer would never settle the void.
      const boughtElsewhere =
        shipment.postage_provider_name &&
        shipment.postage_provider_mode &&
        (shipment.postage_provider_name !== postageLabelProvider.providerName ||
          shipment.postage_provider_mode !== postageLabelProvider.providerMode);
      if (boughtElsewhere && !params.mutationAttemptId) throw new FulfillmentDomainError(labelOfAnotherAccount);
      if (params.mutationAttemptId) {
        const tenantId = String(context.tenantId);
        assertCompleteHistoryTenant(loaded.storedEvents, tenantId);
        const keyDigest = fulfillmentMutationKeyDigest({
          tenantId,
          sellerAccountId: params.sellerAccountId,
          subjectKind: "shipment",
          key: params.mutationAttemptId,
        });
        // A repeat of a void made before the change still gets that void's answer.
        const repeated =
          boughtElsewhere &&
          (await findPostageOperationByDigest(deps.db, {
            tenantId,
            sellerAccountId: params.sellerAccountId,
            subjectKind: "shipment",
            subjectId: params.shipmentId,
            keyDigest,
          }));
        if (boughtElsewhere && !repeated) throw new FulfillmentDomainError(labelOfAnotherAccount);
        const targetKey = `void:${params.shipmentId}:${shipment.postage_provider_label_id}`;
        const request = {
          providerShipmentId: shipment.postage_provider_shipment_id,
          providerLabelId: shipment.postage_provider_label_id,
          trackingIdentifier: shipment.tracking_identifier,
        };
        const requestHash = fulfillmentMutationRequestHash({
          commandKind: "void-label",
          tenantId,
          sellerAccountId: params.sellerAccountId,
          shipmentId: params.shipmentId,
          target: targetKey,
          request,
        });
        const reservation = await reservePostageOperation(deps.db, {
          tenantId,
          sellerAccountId: params.sellerAccountId,
          subjectKind: "shipment",
          subjectId: params.shipmentId,
          keyDigest,
          requestHash,
          targetKey,
          operationKind: "void-label",
          providerName: postageLabelProvider.providerName,
          providerMode: postageLabelProvider.providerMode,
          request,
          now: voidRequestedAt,
        });
        if (reservation.targetConflict) {
          throw new FulfillmentDomainError("Another immutable postage operation already owns this label target.");
        }
        const operation = reservation.operation;
        if (!reservation.created) {
          if (operation.status === "effect-applied") {
            return { shipmentId: params.shipmentId, version: await getShipmentVersion(params.shipmentId) };
          }
          if (operation.status === "provider-succeeded" && operation.provider_result_json) {
            const result = operation.provider_result_json as Awaited<ReturnType<PostageLabelProvider["voidLabel"]>>;
            const current = await repository.load(`fulfillment.shipment-${params.shipmentId}`);
            assertCompleteHistoryTenant(current.storedEvents, tenantId);
            await commandHandler({
              streamId: `fulfillment.shipment-${params.shipmentId}`,
              command: {
                type: "VoidShipmentLabel",
                postageProviderLabelId: postageProviderLabelIdForOperation(operation),
                refundStatus: result.refundStatus,
                refundReference: result.refundReference,
                voidedAt: result.voidedAt,
              },
              context,
              expectedVersion: current.version,
            });
            return { shipmentId: params.shipmentId, version: await getShipmentVersion(params.shipmentId) };
          }
          throw unfinishedPostageOperation(operation, "void");
        }
        const claim = await startPostageOperation(operation, "void");
        let voidedLabel: Awaited<ReturnType<PostageLabelProvider["voidLabel"]>>;
        try {
          voidedLabel = await postageLabelProvider.voidLabel(request);
        } catch (error) {
          await transitionPostageOperation(deps.db, {
            claim,
            from: "invoking",
            to: "ambiguous",
            providerInvoked: true,
            providerResult: unknownCarrierAnswer(claim, error),
            closedReason: "invocation-outcome-unknown",
          });
          throw new FulfillmentDomainError("Postage label void outcome is ambiguous; reconciliation is required.");
        }
        if (
          !(await transitionPostageOperation(deps.db, {
            claim,
            from: "invoking",
            to: "provider-succeeded",
            providerInvoked: true,
            providerShipmentId: shipment.postage_provider_shipment_id,
            providerLabelId: shipment.postage_provider_label_id,
            trackingIdentifier: shipment.tracking_identifier,
            providerResult: voidedLabel,
          }))
        ) {
          throw new FulfillmentDomainError("Postage label void result requires reconciliation.");
        }
        const result = await commandHandler({
          streamId: `fulfillment.shipment-${params.shipmentId}`,
          command: {
            type: "VoidShipmentLabel",
            postageProviderLabelId: shipment.postage_provider_label_id,
            refundStatus: voidedLabel.refundStatus,
            refundReference: voidedLabel.refundReference,
            voidedAt: voidedLabel.voidedAt,
          },
          context,
          expectedVersion: loaded.version,
        });
        if (
          !(await transitionPostageOperation(deps.db, {
            claim,
            from: "provider-succeeded",
            to: "effect-applied",
            completedAt: voidedLabel.voidedAt,
          }))
        ) {
          throw new FulfillmentDomainError("Postage label void finalization requires reconciliation.");
        }
        return { shipmentId: params.shipmentId, version: result.version };
      }
      const operationKey = `shipment:${params.shipmentId}:void-label:${voidRequestedAt}`;
      await recordFulfillmentPostageLabelOperationPending(deps.db, {
        operationKey,
        operationKind: "void-label",
        subjectKind: "shipment",
        subjectId: params.shipmentId,
        providerName: postageLabelProvider.providerName,
        providerMode: postageLabelProvider.providerMode,
        idempotencyKey: operationKey,
        request: {
          providerShipmentId: shipment.postage_provider_shipment_id,
          providerLabelId: shipment.postage_provider_label_id,
          trackingIdentifier: shipment.tracking_identifier,
        },
        createdAt: voidRequestedAt,
      });

      let voidedLabel;
      try {
        voidedLabel = await postageLabelProvider.voidLabel({
          providerShipmentId: shipment.postage_provider_shipment_id,
          providerLabelId: shipment.postage_provider_label_id,
          trackingIdentifier: shipment.tracking_identifier,
        });
        await recordFulfillmentPostageLabelOperationProviderSucceeded(deps.db, {
          operationKey,
          providerShipmentId: shipment.postage_provider_shipment_id,
          providerLabelId: shipment.postage_provider_label_id,
          trackingIdentifier: shipment.tracking_identifier,
          updatedAt: voidedLabel.voidedAt,
        });
      } catch (error) {
        await recordFulfillmentPostageLabelOperationFailed(deps.db, {
          operationKey,
          errorMessage: error instanceof Error ? error.message : "Label void failed.",
        });
        throw error;
      }

      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "VoidShipmentLabel",
          postageProviderLabelId: shipment.postage_provider_label_id,
          refundStatus: voidedLabel.refundStatus,
          refundReference: voidedLabel.refundReference,
          voidedAt: voidedLabel.voidedAt,
        },
        context,
        expectedVersion: loaded.version,
      });
      const terminalRefundStatus = normalizeProviderRefundStatus(voidedLabel.refundStatus);
      if (terminalRefundStatus === "refunded") {
        await recordFulfillmentPostageLabelOperationSucceeded(deps.db, {
          operationKey,
          providerShipmentId: shipment.postage_provider_shipment_id,
          providerLabelId: shipment.postage_provider_label_id,
          trackingIdentifier: shipment.tracking_identifier,
          completedAt: voidedLabel.voidedAt,
        });
      } else if (terminalRefundStatus === "rejected") {
        await recordFulfillmentPostageLabelOperationFailed(deps.db, {
          operationKey,
          errorMessage: "Postage label refund was rejected by the provider.",
          completedAt: voidedLabel.voidedAt,
        });
      }

      return { shipmentId: params.shipmentId, version: result.version };
    },
    dispatchShipment: async (params, context) => {
      const shipment = await requireSellerShipment(
        params.shipmentId,
        params.sellerAccountId,
        params.mutationAttemptId ? context : undefined,
      );
      const refuseDuringPaymentReview = async () => {
        if (await hasActivePaymentFraudReviewHold(deps.db, shipment.order_id)) {
          throw new FulfillmentDomainError("Shipment dispatch is blocked while Stripe reviews the payment.");
        }
      };

      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "dispatch-shipment",
            admit: async (state) => {
              await refuseWhilePaymentDisputed(state);
              await refuseDuringPaymentReview();
            },
            command: () => ({ type: "DispatchShipment", dispatchedAt: new Date().toISOString() }),
            successStatus: "dispatched",
          },
          context,
        );
      }

      await refuseStoredWhilePaymentDisputed(params.shipmentId);
      await refuseDuringPaymentReview();
      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "DispatchShipment",
          dispatchedAt: new Date().toISOString(),
        },
        context,
      });

      return { shipmentId: params.shipmentId, version: result.version };
    },
    deliverShipment: async (params, context) => {
      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "deliver-shipment",
            admit: refuseWhilePaymentDisputed,
            command: () => ({ type: "RecordShipmentDelivery", deliveredAt: new Date().toISOString() }),
            successStatus: "delivered",
          },
          context,
        );
      }
      await requireSellerShipment(params.shipmentId, params.sellerAccountId);
      await refuseStoredWhilePaymentDisputed(params.shipmentId);

      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "RecordShipmentDelivery",
          deliveredAt: new Date().toISOString(),
        },
        context,
      });

      return { shipmentId: params.shipmentId, version: result.version };
    },
    returnShipment: async (params, context) => {
      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "return-shipment",
            request: { reason: params.reason ?? null },
            command: () => ({
              type: "ReturnShipment",
              reason: params.reason ?? null,
              returnedAt: new Date().toISOString(),
            }),
            successStatus: "returned",
          },
          context,
        );
      }
      await requireSellerShipment(params.shipmentId, params.sellerAccountId);

      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "ReturnShipment",
          reason: params.reason ?? null,
          returnedAt: new Date().toISOString(),
        },
        context,
      });

      return { shipmentId: params.shipmentId, version: result.version };
    },
    raiseShipmentException: async (params, context) => {
      if (params.mutationAttemptId) {
        return executeAttempt(
          {
            ...params,
            mutationAttemptId: params.mutationAttemptId,
            commandKind: "raise-shipment-exception",
            request: { exceptionType: params.exceptionType, notes: params.notes ?? null },
            command: () => ({
              type: "RaiseShipmentException",
              exceptionType: params.exceptionType as ShipmentExceptionType,
              notes: params.notes ?? null,
              raisedAt: new Date().toISOString(),
            }),
            successStatus: "exception-raised",
          },
          context,
        );
      }
      await requireSellerShipment(params.shipmentId, params.sellerAccountId);

      const result = await commandHandler({
        streamId: `fulfillment.shipment-${params.shipmentId}`,
        command: {
          type: "RaiseShipmentException",
          exceptionType: params.exceptionType as ShipmentExceptionType,
          notes: params.notes ?? null,
          raisedAt: new Date().toISOString(),
        },
        context,
      });

      return { shipmentId: params.shipmentId, version: result.version };
    },
    chooseNextStep: async ({ mutationAttemptId, ...params }, context) =>
      chooseNextShipmentStep({ ...params, key: mutationAttemptId, eventStore: deps.eventStore, context }),
    readChosenStep: async ({ mutationAttemptId, ...params }, context) =>
      readChosenShipmentStep({ ...params, key: mutationAttemptId, eventStore: deps.eventStore, context }),
    recoverShipmentMutation: async (params, context) => {
      const streamId = `fulfillment.shipment-${params.shipmentId}`;
      const loadShipment = () => repository.load(streamId);
      const tenantId = String(context.tenantId);
      // Whose shipment it is comes first, and what became of it after.
      const history = await readCompleteStream(deps.eventStore, { streamId });
      try {
        assertCompleteHistoryTenant(history, tenantId);
        if (history[0]!.payload.sellerAccountId !== params.sellerAccountId) {
          throw new ShipmentHistoryPoisonedError();
        }
      } catch {
        throw new FulfillmentDomainError("Shipment mutation recovery is unavailable.");
      }
      const current = (shipment: Awaited<ReturnType<typeof loadShipment>>) => {
        const latest = shipment.storedEvents.at(-1);
        return {
          shipmentVersion: shipment.version,
          shipmentStatus: shipment.state.status ?? "unknown",
          commitReceipt: latest ? { eventId: latest.eventId, globalPosition: String(latest.globalPosition) } : null,
        };
      };
      const attempt = await readFulfillmentMutationAttempt({
        eventStore: deps.eventStore,
        context,
        key: params.mutationAttemptId,
        subjectKind: "shipment",
        subjectId: params.shipmentId,
        sellerAccountId: params.sellerAccountId,
      });
      if (attempt) {
        return {
          schemaVersion: 1,
          shipmentId: params.shipmentId,
          // Loaded only now: the attempt may have been applied after the first read.
          ...current(await loadShipment()),
          status: attempt.resultClass,
          receiptKind: "shipment-attempt",
          commandKind: attempt.commandKind,
          result: attempt.response,
          actions: attempt.resultClass === "failed-safe" ? ["correct-and-new-attempt"] : ["read-current-shipment"],
        };
      }
      const keyDigest = fulfillmentMutationKeyDigest({
        tenantId,
        sellerAccountId: params.sellerAccountId,
        subjectKind: "shipment",
        key: params.mutationAttemptId,
      });
      const operation = await findPostageOperationByDigest(deps.db, {
        tenantId,
        sellerAccountId: params.sellerAccountId,
        subjectKind: "shipment",
        subjectId: params.shipmentId,
        keyDigest,
      });
      if (operation) {
        const status = postageOperationRecoveryStatus(operation);
        return {
          schemaVersion: 1,
          shipmentId: params.shipmentId,
          ...current(await loadShipment()),
          status,
          receiptKind: "postage-operation",
          commandKind: operation.operation_kind,
          result: null,
          actions: status === "ambiguous" ? ["read-status", "contact-support"] : ["read-current-shipment"],
        };
      }
      return {
        schemaVersion: 1,
        shipmentId: params.shipmentId,
        ...current(await loadShipment()),
        status: "confirming",
        receiptKind: "absent",
        commandKind: null,
        result: null,
        actions: ["refresh-status", "explicit-same-attempt-retry"],
      };
    },
    listBuyerShipments: (params) => listBuyerShipments(deps.db, params),
    getBuyerShipment: (shipmentId, buyerAccountId) => getBuyerShipment(deps.db, shipmentId, buyerAccountId),
    listSellerShipments: (params) => listSellerShipments(deps.db, params),
    getSellerShipment: (shipmentId, sellerAccountId) => getSellerShipment(deps.db, shipmentId, sellerAccountId),
    getSellerCommandCenter: async (params) =>
      buildFulfillmentCommandCenter(await listSellerCommandCenterShipments(deps.db, params)),
    listSellerPackingSlips: (params) => listSellerPackingSlips(deps.db, params),
    projectors: [
      createProjectionHandlerSet({
        projectionName: "fulfillment-shipment-projection",
        handlers: buildFulfillmentShipmentProjectionHandlers(deps.db),
      }),
      createProjectionHandlerSet({
        projectionName: FULFILLMENT_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildFulfillmentTransactionalEmailProjectionHandlers(
          notificationOutbox,
          FULFILLMENT_TRANSACTIONAL_EMAIL_PROJECTION,
        ),
      }),
    ],
  };
}

function createUnconfiguredPostageLabelProvider(): PostageLabelProvider {
  const fail = async (): Promise<never> => {
    throw new Error("Postage label provider adapter is not configured.");
  };

  return {
    providerName: "unconfigured",
    providerMode: "test",
    purchaseUspsLabel: fail,
    voidLabel: fail,
  };
}
