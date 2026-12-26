import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  PostageLabelProviderError,
  type PostageAddress,
  type PostageLabelProvider,
  type PostagePackage,
  type PurchasedPostageLabel,
  type VoidedPostageLabel,
} from "@chase-sets/postage-labels";
import { normalizeAddressSnapshot, type AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import { assertReturnDirective, type ReturnDirective } from "@chase-sets/primitives/platform-coverage";
import type {
  OrderId,
  RemedyId,
  ReturnShipmentId,
  ShipmentId,
  SupportRequestId,
} from "@chase-sets/primitives/typed-ids";
import {
  FulfillmentDomainError,
  type ReturnShipmentLabelFailureReason,
  type UnsettledReturnLabelReason,
} from "../domain/common";
import {
  decideReturnShipment,
  evolveReturnShipment,
  initialReturnShipmentState,
  type ReturnShipmentEvent,
  type ReturnShipmentFactMetadata,
  type ReturnShipmentPackageRequirements,
  type ReturnShipmentState,
} from "../domain/domain";
import {
  normalizeReturnDestinationSnapshot,
  selectReturnFacility,
  type ReturnDestinationSnapshot,
  type ReturnFacility,
  type ReturnFacilityDirectory,
} from "../domain/facility-directory";
import { problemOf, type ReturnShipmentPassProblem } from "./problem";
import { returnShipmentStreamId } from "./runtime";
import {
  claimUnusedReturnLabelVoid,
  listStaleReturnShipmentLabelOperations,
  openUnusedReturnLabelVoid,
  recordReturnShipmentLabelOperationFailed,
  recordReturnShipmentLabelOperationPending,
  recordReturnShipmentLabelOperationProviderSucceeded,
  recordReturnShipmentLabelOperationSucceeded,
  recordReturnShipmentLabelOperationUnanswered,
  recordUnusedReturnLabelVoidAnswer,
  returnShipmentLabelOperationHasProviderLabel,
  type ReturnShipmentLabelOperationRecord,
} from "../read-model/label-operations";
import {
  validateReturnShipmentLinkage,
  type ReturnShipmentLinkage,
  type ReturnShipmentLinkageSource,
} from "../read-model/linkage";

/**
 * The authorized directive that Support hands Fulfillment to route a returned item
 * to a platform facility. It carries the four orthogonal support decisions already
 * made upstream — remedy, cost payer, destination policy, and package plan — plus a
 * stable `returnShipmentId` and `idempotencyKey` so retries converge on one shipment
 * and one purchased label. Fulfillment selects the concrete facility and buys the
 * label; it never decides who pays or whether a refund is owed.
 */
export type ReturnLabelDirective = Readonly<{
  returnShipmentId: ReturnShipmentId;
  remedyId: RemedyId;
  supportRequestId: SupportRequestId;
  orderId: OrderId;
  outboundShipmentId: ShipmentId;
  affectedOrderLineIds: readonly string[];
  returnDirective?: ReturnDirective;
  destinationSnapshot?: ReturnDestinationSnapshot;
  returnProgram: string;
  carrier: string;
  region: string;
  serviceLevel: string;
  shipFromSnapshot: AddressSnapshot;
  packageRequirements: ReturnShipmentPackageRequirements;
  costPayer: string;
  costAllocationReference?: string | null;
  estimatedPostageAmountCents?: number | null;
  selectionPolicyVersion: string;
  shipByDeadlineAt: string;
  returnByDeadlineAt: string;
  directiveExpiresAt?: string | null;
  policyVersion: string;
  idempotencyKey: string;
}>;

export type IssueReturnLabelResult =
  | Readonly<{
      outcome: "label-ready";
      returnShipmentId: string;
      version: number;
      trackingIdentifier: string;
      labelDocumentUrl: string;
      postageAmountCents: number | null;
    }>
  | Readonly<{
      outcome: "failed";
      returnShipmentId: string | null;
      failureReason: ReturnShipmentLabelFailureReason;
      failureDetail: string;
    }>
  | Readonly<{ outcome: "in-progress"; returnShipmentId: string }>;

export type VoidReturnLabelResult =
  | Readonly<{ outcome: "voided"; returnShipmentId: string; version: number; refundStatus: string }>
  /** The label still stands: a carrier refuses one that was used, so its parcel may be on the way. */
  | Readonly<{ outcome: "refused"; returnShipmentId: string; reason: "refund-refused" }>
  | Readonly<{ outcome: "noop"; returnShipmentId: string; reason: string }>;

export type ReturnShipmentLabelPurchaseServiceDeps = Readonly<{
  eventStore: EventStore;
  db: PgQueryable;
  postageLabelProvider: PostageLabelProvider;
  facilityDirectory: ReturnFacilityDirectory;
  loadLinkageSource: (linkage: ReturnShipmentLinkage) => Promise<ReturnShipmentLinkageSource>;
  now?: () => string;
}>;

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

function postagePackageFromRequirements(requirements: ReturnShipmentPackageRequirements): PostagePackage {
  return {
    mailpieceClass: "parcel",
    lengthInches: requirements.lengthInches,
    widthInches: requirements.widthInches,
    heightInches: requirements.heightInches,
    weightOunces: requirements.weightOunces,
  };
}

function purchaseFailureReasonFromError(error: unknown): ReturnShipmentLabelFailureReason {
  if (error instanceof PostageLabelProviderError) {
    if (error.kind === "validation") {
      return "label-purchase-rejected";
    }
    if (error.kind === "capability") {
      return "unsupported-parcel";
    }
    return "provider-error";
  }
  return "provider-error";
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** What a log may say of a failed purchase. A message can repeat an address or the provider's text, so never that. */
function loggablePurchaseFailure(error: unknown) {
  if (error instanceof PostageLabelProviderError && (error.providerCode !== null || error.httpStatus !== null))
    return { code: error.providerCode, status: error.httpStatus };
  return { error: error instanceof Error ? error.name : "unknown" };
}

/** The same for what the purchase's own record keeps while its label is looked for. */
function storablePurchaseFailure(error: unknown): string {
  const { code, status } = loggablePurchaseFailure(error);
  const answer = [code, status && `HTTP ${status}`].filter(Boolean).join(", ");
  return answer
    ? `The postage provider answered ${answer}, and no label was found.`
    : "The postage provider's answer was lost, and no label was found.";
}

function facilityIsActiveAt(facility: ReturnFacility, asOf: string): boolean {
  const asOfMs = Date.parse(asOf);
  if (Date.parse(facility.effectiveAt) > asOfMs) {
    return false;
  }
  return facility.retiredAt === null || Date.parse(facility.retiredAt) > asOfMs;
}

/**
 * Distinguishes "no facility serves this route" from "a facility serves the route
 * but cannot accept this parcel" so Support sees the actionable reason. A parcel that
 * every otherwise-eligible facility rejects is `unsupported-parcel`; anything else is
 * `no-eligible-facility`.
 */
function classifyUnselectableFacility(
  directory: ReturnFacilityDirectory,
  directive: ReturnLabelDirective,
  asOf: string,
): ReturnShipmentLabelFailureReason {
  const program = directive.returnProgram.trim().toLowerCase();
  const carrier = directive.carrier.trim().toLowerCase();
  const region = directive.region.trim().toLowerCase();
  const routeMatch = directory.facilities.some(
    (facility) =>
      facilityIsActiveAt(facility, asOf) &&
      facility.supportedReturnPrograms.includes(program) &&
      facility.supportedCarriers.includes(carrier) &&
      facility.supportedRegions.includes(region),
  );
  return routeMatch ? "unsupported-parcel" : "no-eligible-facility";
}

export type ReturnShipmentLabelPurchaseService = Readonly<{
  issueReturnLabel: (directive: ReturnLabelDirective, context: EventStoreContext) => Promise<IssueReturnLabelResult>;
  voidReturnLabel: (
    params: Readonly<{ returnShipmentId: ReturnShipmentId | string; reason?: string | null }>,
    context: EventStoreContext,
  ) => Promise<VoidReturnLabelResult>;
  reconcileStaleReturnLabelPurchases: (
    params?: Readonly<{ staleBefore?: string; staleAfterMs?: number; limit?: number }>,
    context?: EventStoreContext,
  ) => Promise<ReturnLabelPurchaseReconciliation>;
}>;

export type ReturnLabelPurchaseReconciliation = Readonly<{
  /** Stale purchases, and voids of unused labels that were due. */
  checked: number;
  attached: number;
  /** Purchases that ended without a label here, also when support has to check whether there is one. */
  failed: number;
  /** Unused labels the carrier newly took back, or agreed to look at. */
  voided: number;
  /** Unused labels that stay as they are: the carrier refused the refund, or another postage account bought them. */
  refused: number;
  problems: readonly ReturnShipmentPassProblem[];
}>;

/** How long a purchase the carrier shows no label for stays open: well past any request still on its way. */
const unknownPurchaseWaitMs = 30 * 60 * 1000;
/** A carrier can take weeks to decide a refund, and no webhook says so for a return. */
const undecidedRefundWaitMs = 24 * 60 * 60 * 1000;
/** The account that bought a label asks daily at the least. A deploy, a rollback or a wrong setting is over sooner. */
const replacedAccountWaitMs = 48 * 60 * 60 * 1000;
const unsettledLabelDetails: Readonly<Record<UnsettledReturnLabelReason, string>> = {
  "unused-label-refund-refused": "The carrier would not refund a label this return never used.",
  "unused-label-account-changed":
    "A label this return never used was bought with another postage account, so its refund has to be checked there, and requested if there is none.",
  "label-purchase-unconfirmed":
    "A label for this return may have been bought, but the postage account in use now cannot find it, so it has to be checked in the account that was used then.",
};

const boughtElsewhere =
  "This return label was bought with another postage account, so its refund has to be requested there.";

type KnownLabel = Pick<PurchasedPostageLabel, "providerShipmentId" | "providerLabelId" | "trackingIdentifier">;

/**
 * What became of one operation. `waiting` counts nowhere: it is still open, or was counted before. `unrecorded` is
 * why a label may stay paid for when the return's record has no room to say so, and then the pass says it.
 */
type SettledOutcome =
  | "attached"
  | "failed"
  | "voided"
  | "refused"
  | "waiting"
  | Readonly<{ unrecorded: UnsettledReturnLabelReason }>;

/** The label a purchase is known to have bought, whether or not it can be looked up now. */
function recordedLabel(operation: ReturnShipmentLabelOperationRecord): KnownLabel | null {
  const { provider_shipment_id, provider_label_id, tracking_identifier } = operation;
  if (!provider_shipment_id || !provider_label_id || !tracking_identifier) return null;
  return {
    providerShipmentId: provider_shipment_id,
    providerLabelId: provider_label_id,
    trackingIdentifier: tracking_identifier,
  };
}

/** Whether the return has this label, or had it and gave it up itself. */
function returnKnowsLabel(state: ReturnShipmentState, label: KnownLabel): boolean {
  const tracking = (value: string | null) => value?.replace(/\s+/g, "").toUpperCase() || null;
  return (
    state.postageProviderShipmentId === label.providerShipmentId ||
    state.postageProviderLabelId === label.providerLabelId ||
    (tracking(label.trackingIdentifier) !== null &&
      tracking(state.trackingIdentifier) === tracking(label.trackingIdentifier))
  );
}

/** Who a pass that no request asked for acts as. */
const RECONCILIATION_CONTEXT: EventStoreContext = {
  tenantId: "tnt_fulfillment" as never,
  audit: { performedByUserId: "usr_fulfillment_system" as never, forAccountId: "acc_fulfillment_system" as never },
};

export function createReturnShipmentLabelPurchaseService(
  deps: ReturnShipmentLabelPurchaseServiceDeps,
): ReturnShipmentLabelPurchaseService {
  const now = deps.now ?? (() => new Date().toISOString());
  const provider = deps.postageLabelProvider;
  const { commandHandler, repository } = createAggregateCommandHandler({
    eventStore: deps.eventStore,
    codec: createPassthroughDomainEventCodec<ReturnShipmentEvent>(),
    initialState: () => initialReturnShipmentState,
    evolve: evolveReturnShipment,
    decide: decideReturnShipment,
  });

  function metadataFor(directive: ReturnLabelDirective, causationSuffix: string): ReturnShipmentFactMetadata {
    return {
      correlationRemedyId: directive.remedyId,
      causationId: `${directive.idempotencyKey}:${causationSuffix}`,
      idempotencyKey: directive.idempotencyKey,
      policyVersion: directive.policyVersion,
    };
  }

  function purchaseOperationKey(returnShipmentId: string): string {
    return `return-shipment:${returnShipmentId}:purchase-label`;
  }

  /** Another account can neither look a label up nor ask for its refund. */
  function isThisAccount(name: string | null, mode: string | null): boolean {
    return name === provider.providerName && mode === provider.providerMode;
  }

  function boughtWithThisAccount(operation: ReturnShipmentLabelOperationRecord): boolean {
    return isThisAccount(operation.provider_name, operation.provider_mode);
  }

  function policyVersionOf(state: ReturnShipmentState): string {
    return state.policyVersion ?? "return-policy";
  }

  async function recordFailureFact(
    directive: ReturnLabelDirective,
    failureReason: ReturnShipmentLabelFailureReason,
    failureDetail: string,
    context: EventStoreContext,
  ): Promise<void> {
    // A failure fact can only be recorded once the shipment stream exists and is
    // still awaiting a label; pre-request failures are returned to the caller only.
    const loaded = await repository.load(returnShipmentStreamId(directive.returnShipmentId));
    if (loaded.state.status !== "requested" || loaded.state.labelStatus === "ready") {
      return;
    }
    await commandHandler({
      streamId: returnShipmentStreamId(directive.returnShipmentId),
      command: {
        type: "RecordReturnShipmentLabelPurchaseFailed",
        failureReason,
        failureDetail,
        postageProviderName: provider.providerName,
        postageProviderMode: provider.providerMode,
        metadata: metadataFor(directive, `label-failure:${failureReason}`),
        failedAt: now(),
      },
      context,
    });
  }

  async function attachReadyLabel(
    directive: ReturnLabelDirective,
    operationKey: string,
    label: PurchasedPostageLabel,
    context: EventStoreContext,
  ): Promise<IssueReturnLabelResult> {
    const loaded = await repository.load(returnShipmentStreamId(directive.returnShipmentId));
    if (loaded.state.labelStatus === "ready") {
      // The purchase of a label the return does not use stays open, and the reconciliation gives it back.
      if (returnKnowsLabel(loaded.state, label)) {
        await recordReturnShipmentLabelOperationSucceeded(deps.db, {
          operationKey,
          providerShipmentId: label.providerShipmentId,
          providerLabelId: label.providerLabelId,
          trackingIdentifier: label.trackingIdentifier,
          completedAt: label.purchasedAt,
        });
      }
      return {
        outcome: "label-ready",
        returnShipmentId: directive.returnShipmentId,
        version: loaded.version,
        trackingIdentifier: loaded.state.trackingIdentifier ?? label.trackingIdentifier,
        labelDocumentUrl: loaded.state.labelDocumentUrl ?? label.labelDocumentUrl,
        postageAmountCents: loaded.state.postageAmountCents,
      };
    }
    if (loaded.state.status !== "requested") {
      throw new FulfillmentDomainError("Return shipment is no longer awaiting a label.");
    }
    const result = await commandHandler({
      streamId: returnShipmentStreamId(directive.returnShipmentId),
      command: {
        type: "MarkReturnShipmentLabelReady",
        carrierName: label.carrierName,
        trackingIdentifier: label.trackingIdentifier,
        labelProviderReference: label.labelReference,
        labelDocumentUrl: label.labelDocumentUrl,
        postageProviderName: label.providerName,
        postageProviderMode: label.providerMode,
        postageProviderShipmentId: label.providerShipmentId,
        postageProviderLabelId: label.providerLabelId,
        postageAmountCents: label.postageAmountCents,
        estimatedPostageAmountCents: directive.estimatedPostageAmountCents ?? null,
        postageCurrency: label.postageCurrency,
        metadata: metadataFor(directive, "label-ready"),
        readyAt: label.purchasedAt,
      },
      context,
    });
    await recordReturnShipmentLabelOperationSucceeded(deps.db, {
      operationKey,
      providerShipmentId: label.providerShipmentId,
      providerLabelId: label.providerLabelId,
      trackingIdentifier: label.trackingIdentifier,
      completedAt: label.purchasedAt,
    });
    return {
      outcome: "label-ready",
      returnShipmentId: directive.returnShipmentId,
      version: result.version,
      trackingIdentifier: label.trackingIdentifier,
      labelDocumentUrl: label.labelDocumentUrl,
      postageAmountCents: label.postageAmountCents,
    };
  }

  async function recoverProviderLabel(
    operation: ReturnShipmentLabelOperationRecord,
  ): Promise<PurchasedPostageLabel | null> {
    if (!provider.recoverPurchasedUspsLabel) {
      return null;
    }
    const recovered = await provider.recoverPurchasedUspsLabel({ idempotencyKey: operation.idempotency_key });
    if (!recovered) {
      return null;
    }
    await recordReturnShipmentLabelOperationProviderSucceeded(deps.db, {
      operationKey: operation.operation_key,
      providerShipmentId: recovered.providerShipmentId,
      providerLabelId: recovered.providerLabelId,
      trackingIdentifier: recovered.trackingIdentifier,
      updatedAt: recovered.purchasedAt,
    });
    return recovered;
  }

  async function ensureRequested(
    directive: ReturnLabelDirective,
    context: EventStoreContext,
  ): Promise<
    | Readonly<{ ok: true; state: ReturnShipmentState; version: number }>
    | Readonly<{ ok: false; result: IssueReturnLabelResult }>
  > {
    const returnDirective = assertReturnDirective(directive.returnDirective ?? "return-to-platform");
    const linkage: ReturnShipmentLinkage = {
      supportRequestId: directive.supportRequestId,
      remedyId: directive.remedyId,
      orderId: directive.orderId,
      outboundShipmentId: directive.outboundShipmentId,
      affectedOrderLineIds: directive.affectedOrderLineIds,
      returnDirective,
    };
    const streamId = returnShipmentStreamId(directive.returnShipmentId);
    const existing = await repository.load(streamId);
    if (existing.state.status !== null) {
      const state = existing.state;
      const sameAffectedLines =
        state.affectedOrderLineIds.length === directive.affectedOrderLineIds.length &&
        state.affectedOrderLineIds.every((lineId) => directive.affectedOrderLineIds.includes(lineId));
      if (
        state.remedyId !== directive.remedyId ||
        state.supportRequestId !== directive.supportRequestId ||
        state.orderId !== directive.orderId ||
        state.outboundShipmentId !== directive.outboundShipmentId ||
        (state.affectedOrderLineIds.length > 0 && !sameAffectedLines)
      ) {
        return {
          ok: false,
          result: {
            outcome: "failed",
            returnShipmentId: null,
            failureReason: "invalid-return-linkage",
            failureDetail: "The return-shipment identity is already linked to a different support case or order.",
          },
        };
      }
      if (state.affectedOrderLineIds.length === 0) {
        const legacyLinkageValidation = validateReturnShipmentLinkage(linkage, await deps.loadLinkageSource(linkage));
        if (!legacyLinkageValidation.ok) {
          return {
            ok: false,
            result: {
              outcome: "failed",
              returnShipmentId: null,
              failureReason: "invalid-return-linkage",
              failureDetail: legacyLinkageValidation.detail,
            },
          };
        }
      }
      return { ok: true, state: existing.state, version: existing.version };
    }

    const linkageValidation = validateReturnShipmentLinkage(linkage, await deps.loadLinkageSource(linkage));
    if (!linkageValidation.ok) {
      return {
        ok: false,
        result: {
          outcome: "failed",
          returnShipmentId: null,
          failureReason: "invalid-return-linkage",
          failureDetail: linkageValidation.detail,
        },
      };
    }

    const asOf = now();
    if (directive.directiveExpiresAt && Date.parse(asOf) > Date.parse(directive.directiveExpiresAt)) {
      return {
        ok: false,
        result: {
          outcome: "failed",
          returnShipmentId: null,
          failureReason: "expired-directive",
          failureDetail: "The return directive expired before a label could be created.",
        },
      };
    }

    let destinationSnapshot: ReturnDestinationSnapshot;
    if (returnDirective === "return-to-seller") {
      if (!directive.destinationSnapshot || directive.destinationSnapshot.destinationType !== "seller") {
        return {
          ok: false,
          result: {
            outcome: "failed",
            returnShipmentId: null,
            failureReason: "invalid-return-linkage",
            failureDetail: "A seller return must include the immutable seller destination snapshot.",
          },
        };
      }
      destinationSnapshot = normalizeReturnDestinationSnapshot(directive.destinationSnapshot);
    } else {
      const selection = selectReturnFacility(
        deps.facilityDirectory,
        {
          returnProgram: directive.returnProgram,
          carrier: directive.carrier,
          region: directive.region,
          packageWeightOunces: directive.packageRequirements.weightOunces,
          packageLengthInches: directive.packageRequirements.lengthInches,
          packageWidthInches: directive.packageRequirements.widthInches,
          packageHeightInches: directive.packageRequirements.heightInches,
        },
        { asOf, selectionPolicyVersion: directive.selectionPolicyVersion },
      );
      if (selection.outcome !== "selected") {
        return {
          ok: false,
          result: {
            outcome: "failed",
            returnShipmentId: null,
            failureReason: classifyUnselectableFacility(deps.facilityDirectory, directive, asOf),
            failureDetail: selection.reason,
          },
        };
      }
      destinationSnapshot = selection.snapshot;
    }

    let shipFromSnapshot: AddressSnapshot;
    try {
      shipFromSnapshot = normalizeAddressSnapshot(directive.shipFromSnapshot, "Return ship-from");
    } catch (error) {
      return {
        ok: false,
        result: {
          outcome: "failed",
          returnShipmentId: null,
          failureReason: "invalid-buyer-address",
          failureDetail: errorMessage(error, "The buyer return address is invalid."),
        },
      };
    }

    try {
      await commandHandler({
        streamId,
        command: {
          type: "RequestReturnShipment",
          returnShipmentId: directive.returnShipmentId,
          remedyId: directive.remedyId,
          supportRequestId: directive.supportRequestId,
          orderId: directive.orderId,
          outboundShipmentId: directive.outboundShipmentId,
          affectedOrderLineIds: directive.affectedOrderLineIds,
          returnDirective,
          shipFromSnapshot,
          destinationSnapshot,
          packageRequirements: directive.packageRequirements,
          costPayer: directive.costPayer,
          costAllocationReference: directive.costAllocationReference ?? null,
          shipByDeadlineAt: directive.shipByDeadlineAt,
          returnByDeadlineAt: directive.returnByDeadlineAt,
          metadata: metadataFor(directive, "request"),
          requestedAt: asOf,
        },
        context,
      });
    } catch (error) {
      // A failed answer ends the request for good, so only the return shipment's own refusal may give one.
      if (!(error instanceof FulfillmentDomainError)) {
        throw error;
      }
      return {
        ok: false,
        result: {
          outcome: "failed",
          returnShipmentId: null,
          failureReason: "duplicate-authorization",
          failureDetail: errorMessage(error, "The return directive conflicts with an existing reverse shipment."),
        },
      };
    }
    const reloaded = await repository.load(streamId);
    return { ok: true, state: reloaded.state, version: reloaded.version };
  }

  async function issueReturnLabel(
    directive: ReturnLabelDirective,
    context: EventStoreContext,
  ): Promise<IssueReturnLabelResult> {
    const requested = await ensureRequested(directive, context);
    if (!requested.ok) {
      return requested.result;
    }
    const state = requested.state;
    const returnShipmentId = directive.returnShipmentId;

    if (state.labelStatus === "ready") {
      return {
        outcome: "label-ready",
        returnShipmentId,
        version: requested.version,
        trackingIdentifier: state.trackingIdentifier ?? "",
        labelDocumentUrl: state.labelDocumentUrl ?? "",
        postageAmountCents: state.postageAmountCents,
      };
    }
    if (state.status !== "requested") {
      return {
        outcome: "failed",
        returnShipmentId,
        failureReason: "policy-cancelled",
        failureDetail: `Return shipment is ${state.status ?? "unknown"} and can no longer receive a label.`,
      };
    }
    if (directive.directiveExpiresAt && Date.parse(now()) > Date.parse(directive.directiveExpiresAt)) {
      await recordFailureFact(
        directive,
        "expired-directive",
        "The return directive expired before the label was purchased.",
        context,
      );
      return {
        outcome: "failed",
        returnShipmentId,
        failureReason: "expired-directive",
        failureDetail: "The return directive expired before the label was purchased.",
      };
    }

    const operationKey = purchaseOperationKey(returnShipmentId);
    const reservation = await recordReturnShipmentLabelOperationPending(deps.db, {
      operationKey,
      operationKind: "purchase-label",
      returnShipmentId,
      remedyId: directive.remedyId,
      providerName: provider.providerName,
      providerMode: provider.providerMode,
      idempotencyKey: operationKey,
      request: {
        serviceLevel: directive.serviceLevel,
        costPayer: directive.costPayer,
        costAllocationReference: directive.costAllocationReference ?? null,
        package: directive.packageRequirements,
      },
      createdAt: now(),
    });

    if (!reservation.operation_reserved) {
      if (reservation.status === "succeeded") {
        return {
          outcome: "label-ready",
          returnShipmentId,
          version: requested.version,
          trackingIdentifier: reservation.tracking_identifier ?? state.trackingIdentifier ?? "",
          labelDocumentUrl: state.labelDocumentUrl ?? "",
          postageAmountCents: state.postageAmountCents,
        };
      }
      // Another account leaves it open for the reconciliation, which waits for the one that bought it.
      if (
        boughtWithThisAccount(reservation) &&
        (reservation.status === "provider-succeeded" || returnShipmentLabelOperationHasProviderLabel(reservation))
      ) {
        const recovered = await recoverProviderLabel(reservation);
        if (recovered) {
          return attachReadyLabel(directive, operationKey, recovered, context);
        }
      }
      if (reservation.status === "failed") {
        const failureReason = state.labelFailureReason ?? "provider-error";
        const failureDetail = reservation.error_message ?? "The return label could not be purchased.";
        // The reconciliation fails a stale purchase without telling the return shipment.
        if (state.labelStatus !== "failed") await recordFailureFact(directive, failureReason, failureDetail, context);
        return { outcome: "failed", returnShipmentId, failureReason, failureDetail };
      }
      return { outcome: "in-progress", returnShipmentId };
    }

    const sender = postageAddressFromSnapshot(state.shipFromSnapshot!);
    const recipient = postageAddressFromSnapshot(state.destinationSnapshot!.postalAddress);
    let purchased: PurchasedPostageLabel;
    try {
      purchased = await provider.purchaseUspsLabel({
        subjectKind: "return-shipment",
        subjectId: returnShipmentId,
        idempotencyKey: operationKey,
        serviceLevel: directive.serviceLevel,
        sender,
        recipient,
        package: postagePackageFromRequirements(state.packageRequirements!),
      });
    } catch (error) {
      if (!(error instanceof PostageLabelProviderError && error.nothingBought)) {
        // The provider may have created the label before the call failed, or may still be creating it.
        // Look it up under the same key rather than buying a second one. While there is none the purchase
        // stays pending, and the reconciliation attaches a label that appears later or ends the wait.
        // That end only knows that no label was found, so what stopped the purchase is kept here.
        console.warn("A return label purchase returned no label.", {
          returnShipmentId,
          ...loggablePurchaseFailure(error),
        });
        await recordReturnShipmentLabelOperationUnanswered(deps.db, {
          operationKey,
          errorMessage: storablePurchaseFailure(error),
        });
        const recovered = await recoverProviderLabel(reservation);
        if (recovered) return attachReadyLabel(directive, operationKey, recovered, context);
        return { outcome: "in-progress", returnShipmentId };
      }
      const failureReason = purchaseFailureReasonFromError(error);
      const detail = errorMessage(error, "The return label could not be purchased.");
      await recordReturnShipmentLabelOperationFailed(deps.db, { operationKey, errorMessage: detail });
      await recordFailureFact(directive, failureReason, detail, context);
      return { outcome: "failed", returnShipmentId, failureReason, failureDetail: detail };
    }

    await recordReturnShipmentLabelOperationProviderSucceeded(deps.db, {
      operationKey,
      providerShipmentId: purchased.providerShipmentId,
      providerLabelId: purchased.providerLabelId,
      trackingIdentifier: purchased.trackingIdentifier,
      updatedAt: purchased.purchasedAt,
    });
    return attachReadyLabel(directive, operationKey, purchased, context);
  }

  /**
   * An earlier try may have reached the provider without its answer being recorded here, and a second
   * request for the same refund may be refused. A provider that can say how the first one stands is asked that.
   */
  async function takeBack(
    label: Parameters<PostageLabelProvider["voidLabel"]>[0],
  ): Promise<Pick<VoidedPostageLabel, "refundStatus" | "refundReference" | "voidedAt">> {
    if (!provider.refundUspsShipment) return provider.voidLabel(label);
    const refund = await provider.refundUspsShipment({ providerShipmentId: label.providerShipmentId });
    return { refundStatus: refund.status, refundReference: refund.refundReference, voidedAt: now() };
  }

  async function voidReturnLabel(
    params: Readonly<{ returnShipmentId: ReturnShipmentId | string; reason?: string | null }>,
    context: EventStoreContext,
  ): Promise<VoidReturnLabelResult> {
    const returnShipmentId = params.returnShipmentId;
    const streamId = returnShipmentStreamId(returnShipmentId);
    const loaded = await repository.load(streamId);
    const state = loaded.state;
    if (state.status === null) {
      return { outcome: "noop", returnShipmentId, reason: "unknown-return-shipment" };
    }
    if (state.labelStatus === "voided") {
      return { outcome: "noop", returnShipmentId, reason: "already-voided" };
    }
    if (state.labelStatus !== "ready") {
      return { outcome: "noop", returnShipmentId, reason: "no-purchased-label" };
    }
    if (!state.postageProviderShipmentId || !state.postageProviderLabelId || !state.trackingIdentifier) {
      return { outcome: "noop", returnShipmentId, reason: "missing-provider-label" };
    }

    const voidRequestedAt = now();
    const ownAccount = isThisAccount(state.postageProviderName, state.postageProviderMode);
    const operationKey = `return-shipment:${returnShipmentId}:void-label`;
    await recordReturnShipmentLabelOperationPending(deps.db, {
      operationKey,
      operationKind: "void-label",
      returnShipmentId,
      remedyId: state.remedyId!,
      providerName: state.postageProviderName ?? provider.providerName,
      providerMode: state.postageProviderMode ?? provider.providerMode,
      idempotencyKey: operationKey,
      request: {
        providerShipmentId: state.postageProviderShipmentId,
        providerLabelId: state.postageProviderLabelId,
        trackingIdentifier: state.trackingIdentifier,
      },
      createdAt: voidRequestedAt,
    });

    let voided;
    try {
      // Thrown, so that the caller tries again: the account may be back by then.
      if (!ownAccount) throw new FulfillmentDomainError(boughtElsewhere);
      voided = await takeBack({
        providerShipmentId: state.postageProviderShipmentId,
        providerLabelId: state.postageProviderLabelId,
        trackingIdentifier: state.trackingIdentifier,
      });
    } catch (error) {
      await recordReturnShipmentLabelOperationFailed(deps.db, {
        operationKey,
        errorMessage: errorMessage(error, "The return label void request failed."),
      });
      throw error;
    }
    if (voided.refundStatus.trim().toLowerCase() === "rejected") {
      await recordReturnShipmentLabelOperationFailed(deps.db, {
        operationKey,
        errorMessage: "The provider rejected the return label refund.",
        completedAt: voided.voidedAt,
      });
      return { outcome: "refused", returnShipmentId, reason: "refund-refused" };
    }

    const result = await commandHandler({
      streamId,
      command: {
        type: "VoidReturnShipmentLabel",
        refundStatus: voided.refundStatus,
        refundReference: voided.refundReference,
        reason: params.reason ?? null,
        metadata: {
          correlationRemedyId: state.remedyId!,
          causationId: `${operationKey}:void`,
          idempotencyKey: operationKey,
          policyVersion: state.policyVersion ?? "return-policy",
        },
        voidedAt: voided.voidedAt,
      },
      context,
      expectedVersion: loaded.version,
    });

    await recordReturnShipmentLabelOperationSucceeded(deps.db, {
      operationKey,
      providerShipmentId: state.postageProviderShipmentId,
      providerLabelId: state.postageProviderLabelId,
      trackingIdentifier: state.trackingIdentifier,
      completedAt: voided.voidedAt,
    });

    return { outcome: "voided", returnShipmentId, version: result.version, refundStatus: voided.refundStatus };
  }

  /**
   * Tells support, on the return's record, why a label may stay paid for. False when that record has no room
   * for it: the return has a label of its own, in use or given back, or there is no such return.
   */
  async function recordUnsettledLabel(
    operation: ReturnShipmentLabelOperationRecord,
    reason: UnsettledReturnLabelReason,
    recordedAt: string,
    context: EventStoreContext,
  ): Promise<boolean> {
    const streamId = returnShipmentStreamId(operation.return_shipment_id);
    const { state } = await repository.load(streamId);
    if (state.status === null || state.labelStatus === "ready" || state.labelStatus === "voided") return false;
    await commandHandler({
      streamId,
      command: {
        type: "RecordReturnShipmentUnusedLabelNotRefunded",
        reason,
        failureDetail: unsettledLabelDetails[reason],
        postageProviderName: operation.provider_name,
        postageProviderMode: operation.provider_mode,
        metadata: {
          correlationRemedyId: state.remedyId!,
          causationId: `${operation.operation_key}:${reason}`,
          idempotencyKey: operation.idempotency_key,
          policyVersion: policyVersionOf(state),
        },
        recordedAt,
      },
      context,
    });
    return true;
  }

  /**
   * Asks the carrier to take back a label its return never used, and records the answer. The provider
   * reads how the refund stands before it asks, so a repeat after a crash asks nothing twice.
   * Another account can do neither, so a label it did not buy is left to support. The return's record has no
   * room for that or for a refusal when it has a label of its own, so then the pass has to say it.
   */
  async function settleUnusedLabelVoid(
    operation: ReturnShipmentLabelOperationRecord,
    context: EventStoreContext,
  ): Promise<SettledOutcome> {
    let refunded = false;
    let reason: UnsettledReturnLabelReason | null = null;
    if (!boughtWithThisAccount(operation)) {
      reason = "unused-label-account-changed";
    } else if (!provider.refundUspsShipment) {
      return "waiting";
    } else {
      const { status } = await provider.refundUspsShipment({ providerShipmentId: operation.provider_shipment_id! });
      if (status === "rejected") reason = "unused-label-refund-refused";
      refunded = status === "refunded";
    }
    const answeredAt = now();
    // Support is told first: a crash before the void closes only repeats this, which records nothing twice.
    const told = reason !== null && (await recordUnsettledLabel(operation, reason, answeredAt, context));
    const recorded = await recordUnusedReturnLabelVoidAnswer(deps.db, {
      operation,
      status: reason ? "failed" : refunded ? "succeeded" : "provider-succeeded",
      errorMessage: reason && unsettledLabelDetails[reason],
      answeredAt,
    });
    if (!recorded) return "waiting";
    if (reason) return told ? "refused" : { unrecorded: reason };
    return operation.status === "pending" ? "voided" : "waiting";
  }

  /**
   * Finds out what an open purchase bought. Only the account it was made with can look that up, so another one
   * leaves it open for that account, and then has support check instead of calling it not bought. So does a
   * purchase that is known to have bought a label nobody can look up any more.
   */
  async function reconcileStaleReturnLabelPurchase(
    operation: ReturnShipmentLabelOperationRecord,
    context: EventStoreContext,
  ): Promise<SettledOutcome> {
    const ownAccount = boughtWithThisAccount(operation);
    const recovered = ownAccount ? await recoverProviderLabel(operation) : null;
    const bought = recovered ?? recordedLabel(operation);
    const openForMs = Date.parse(now()) - new Date(operation.created_at).getTime();
    if (!bought && ownAccount) {
      if (openForMs < unknownPurchaseWaitMs) return "waiting";
      await recordReturnShipmentLabelOperationFailed(deps.db, {
        operationKey: operation.operation_key,
        errorMessage:
          operation.error_message ??
          "No purchased provider label was recoverable for the stale return-label operation.",
      });
      return "failed";
    }
    const loaded = await repository.load(returnShipmentStreamId(operation.return_shipment_id));
    if (bought && loaded.state.status !== "requested") {
      // A return never goes back to waiting for a label, so one it does not have now it never will.
      if (loaded.state.status !== null && !returnKnowsLabel(loaded.state, bought)) {
        const unused = await openUnusedReturnLabelVoid(deps.db, {
          purchaseOperationKey: operation.operation_key,
          ...bought,
          openedAt: now(),
        });
        // One another account bought waits for that account first.
        return unused && ownAccount ? settleUnusedLabelVoid(unused, context) : "waiting";
      }
      await recordReturnShipmentLabelOperationSucceeded(deps.db, {
        operationKey: operation.operation_key,
        ...bought,
        completedAt: recovered?.purchasedAt ?? now(),
      });
      return "attached";
    }
    if (!recovered) {
      if (openForMs < replacedAccountWaitMs) return "waiting";
      // Support is told first, as for a void: a crash before the purchase closes only repeats this.
      const completedAt = now();
      const unrecorded = "label-purchase-unconfirmed";
      const told = await recordUnsettledLabel(operation, unrecorded, completedAt, context);
      await recordReturnShipmentLabelOperationFailed(deps.db, {
        operationKey: operation.operation_key,
        errorMessage: unsettledLabelDetails[unrecorded],
        completedAt,
      });
      return told ? "failed" : { unrecorded };
    }
    await commandHandler({
      streamId: returnShipmentStreamId(operation.return_shipment_id),
      command: {
        type: "MarkReturnShipmentLabelReady",
        carrierName: recovered.carrierName,
        trackingIdentifier: recovered.trackingIdentifier,
        labelProviderReference: recovered.labelReference,
        labelDocumentUrl: recovered.labelDocumentUrl,
        postageProviderName: recovered.providerName,
        postageProviderMode: recovered.providerMode,
        postageProviderShipmentId: recovered.providerShipmentId,
        postageProviderLabelId: recovered.providerLabelId,
        postageAmountCents: recovered.postageAmountCents,
        estimatedPostageAmountCents: null,
        postageCurrency: recovered.postageCurrency,
        metadata: {
          correlationRemedyId: loaded.state.remedyId!,
          causationId: `${operation.operation_key}:recover`,
          idempotencyKey: operation.idempotency_key,
          policyVersion: policyVersionOf(loaded.state),
        },
        readyAt: recovered.purchasedAt,
      },
      context,
    });
    await recordReturnShipmentLabelOperationSucceeded(deps.db, {
      operationKey: operation.operation_key,
      providerShipmentId: recovered.providerShipmentId,
      providerLabelId: recovered.providerLabelId,
      trackingIdentifier: recovered.trackingIdentifier,
      completedAt: recovered.purchasedAt,
    });
    return "attached";
  }

  async function reconcileStaleReturnLabelPurchases(
    params: Readonly<{ staleBefore?: string; staleAfterMs?: number; limit?: number }> = {},
    context: EventStoreContext = RECONCILIATION_CONTEXT,
  ): Promise<ReturnLabelPurchaseReconciliation> {
    const staleBefore =
      params.staleBefore ?? new Date(Date.now() - Math.max(1, params.staleAfterMs ?? 5 * 60 * 1000)).toISOString();
    const limit = params.limit ?? 50;
    const operations = await listStaleReturnShipmentLabelOperations(deps.db, {
      staleBefore,
      limit,
      operationKind: "purchase-label",
    });
    const counts = { attached: 0, failed: 0, voided: 0, refused: 0 };
    const problems: ReturnShipmentPassProblem[] = [];
    async function settle(
      operation: ReturnShipmentLabelOperationRecord,
      outcomeOf: typeof reconcileStaleReturnLabelPurchase,
    ) {
      try {
        const outcome = await outcomeOf(operation, context);
        if (typeof outcome === "object") {
          counts[outcome.unrecorded === "label-purchase-unconfirmed" ? "failed" : "refused"] += 1;
          problems.push({
            returnShipmentId: operation.return_shipment_id,
            detail: [outcome.unrecorded, operation.provider_name, operation.provider_mode].join(" "),
          });
        } else if (outcome !== "waiting") {
          counts[outcome] += 1;
        }
      } catch (error) {
        // It stays open. The ones after it must not wait for it.
        problems.push({ returnShipmentId: operation.return_shipment_id, detail: problemOf(error) });
      }
    }
    for (const operation of operations) await settle(operation, reconcileStaleReturnLabelPurchase);
    let voids = 0;
    while (voids < limit) {
      // One at a time, so that a slow carrier does not outlast the claim on the ones that wait.
      const unused = await claimUnusedReturnLabelVoid(deps.db, {
        providerName: provider.providerName,
        providerMode: provider.providerMode,
        canRefund: Boolean(provider.refundUspsShipment),
        claimedAt: now(),
        unansweredBefore: staleBefore,
        undecidedBefore: new Date(Date.now() - undecidedRefundWaitMs).toISOString(),
        abandonedBefore: new Date(Date.now() - replacedAccountWaitMs).toISOString(),
      });
      if (!unused) break;
      voids += 1;
      await settle(unused, settleUnusedLabelVoid);
    }
    return { checked: operations.length + voids, ...counts, problems };
  }

  return { issueReturnLabel, voidReturnLabel, reconcileStaleReturnLabelPurchases };
}
