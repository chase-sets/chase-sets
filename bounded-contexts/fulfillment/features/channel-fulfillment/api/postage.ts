import { createHash, randomUUID } from "node:crypto";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type {
  ChannelFulfillmentRecordSnapshot,
  ChannelOrderFulfillmentAcceptedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  PostageLabelProviderError,
  PostageLiveModeError,
  PostageRateChangedError,
  maxLabelDocumentBytes,
  type BoughtPostageLabel,
  type LabelDocument,
  type PostageLabelProvider,
  type PostageProviderMode,
} from "@chase-sets/postage-labels";
import type { IsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import {
  channelLabelVoidDigest,
  givesUpRefusedLabel,
  type ChannelLabelVoidRequest,
  type ClaimedPostageOperation,
  type PostageOperationAuthority,
  type listOpenChannelLabelVoids,
  type listUnfinishedChannelLabelPurchases,
  type lockUnshippedChannelLabel,
  type giveBackUnchargedChannelLabel,
  type recordChannelLabelVoided,
  type reservePostageOperation,
  type startChannelLabelVoid,
  type transitionPostageOperation,
} from "../../shipments/read-model/postage-operation-authority";
import {
  addressKey,
  anotherPackageId,
  anotherPurchaseTarget,
  anotherReasonsFor,
  channelLabelPlan,
  combineKey,
  combinedOrder,
  holdsLabelTarget,
  labelVoid,
  letterCardsReason,
  packageKeyDigest,
  packageState,
  postageBatchId,
  postageDigest,
  preferredService,
  purchaseTarget,
  senderKey,
  serviceChoices,
  shipmentInputs,
  standingLabelsBasis,
  verifiedUsdCents,
  weighedPlan,
  type AnotherLabelIntent,
  type AnotherLabelReason,
  withService,
  withoutInsurance,
  type ChannelLabelPlan,
  type ChannelPostageService,
  type LabelVoid,
  type NotBoughtReason,
} from "../domain/postage";
import { changedShipToFields, identicalShipTo, sameShipTo, shipToBasis, shipToCorrectable } from "../domain/ship-to";
import { returnLabelKind } from "../domain/return-label";
import { letterWeightLimit, type ChannelShippingPreferences } from "../domain/shipping-preferences";
import type { ChannelPackagePlanPorts } from "./package-plan-ports";
import { createReturnLabels, returnLabelPackage, returnLabelPayer, type ReturnLabelOperations } from "./return-label";
import type { PackageRules } from "./package-rules";
import { readSlipLines } from "../read-model/card-details";
import type { ChannelRecordEntry } from "../read-model/pick-orders";
import {
  shipToCorrectionStamp,
  type ShipToCorrection,
  type ShipToCorrections,
} from "../read-model/ship-to-corrections";
import type { ChannelPackagePage } from "../read-model/package-projection";
import type { PickAccess } from "../read-model/pick-queue";
import { t } from "../ui/localization/translator";
import {
  labelSheet,
  labelSheetPartPackages,
  labelSheetSize,
  labelSheetSizes,
  maxLabelSheetBytes,
  type LabelSheetSize,
} from "./label-sheets";
import type {
  AnotherLabelBlock,
  ChannelAddressPort,
  ChannelLabelFunding,
  ChannelShipToView,
  DocumentAddress,
  LabelFundingHold,
  PackageSlip,
  PostageBatch,
  PostageBatchPackage,
  PostageConfirmation,
  PostageDocuments,
  PostageExclusion,
  PostageNotice,
  PostagePackageView,
  PostagePreview,
  LabelSheetSummary,
  ShipToBlock,
  ShipToChange,
  SlipOrderChannel,
  UnfinishedPostageBatch,
} from "./postage-contract";

/** The durable purchase ledger, one operation per package and label target. */
export type PostageOperations = Readonly<{
  reserve: (input: Parameters<typeof reservePostageOperation>[1]) => ReturnType<typeof reservePostageOperation>;
  claimReserved: (operation: PostageOperationAuthority) => Promise<ClaimedPostageOperation | null>;
  claimFinalization: (operation: PostageOperationAuthority) => Promise<ClaimedPostageOperation | null>;
  claimAmbiguous: (operation: PostageOperationAuthority) => Promise<ClaimedPostageOperation | null>;
  release: (claim: ClaimedPostageOperation) => Promise<void>;
  transition: (input: Parameters<typeof transitionPostageOperation>[1]) => Promise<PostageOperationAuthority | null>;
  expireInvoking: (operationId: string, tenantId: string) => Promise<PostageOperationAuthority | null>;
  byDigests: (
    input: Readonly<{ tenantId: string; sellerAccountId: string; keyDigests: readonly string[] }>,
  ) => Promise<readonly PostageOperationAuthority[]>;
  active: (
    input: Readonly<{ sellerAccountId: string; subjectIds: readonly string[] }>,
  ) => Promise<readonly PostageOperationAuthority[]>;
  /**
   * Whether a bought label still stands and its package is not marked shipped, read while the
   * label is held as marking it shipped holds it. A label a purchase replaces is asked this once
   * that purchase holds its order: from then on the label cannot be marked shipped, so the answer
   * stays true for as long as the purchase is open or its label stands.
   */
  standsUnshipped: (
    input: Parameters<typeof lockUnshippedChannelLabel>[1],
  ) => ReturnType<typeof lockUnshippedChannelLabel>;
  startVoid: (input: Parameters<typeof startChannelLabelVoid>[1]) => ReturnType<typeof startChannelLabelVoid>;
  recordVoided: (input: Parameters<typeof recordChannelLabelVoided>[1]) => ReturnType<typeof recordChannelLabelVoided>;
  giveBackUncharged: (
    input: Parameters<typeof giveBackUnchargedChannelLabel>[1],
  ) => ReturnType<typeof giveBackUnchargedChannelLabel>;
  openVoids: (input: Parameters<typeof listOpenChannelLabelVoids>[1]) => ReturnType<typeof listOpenChannelLabelVoids>;
  unfinishedPurchases: (
    input: Parameters<typeof listUnfinishedChannelLabelPurchases>[1],
  ) => ReturnType<typeof listUnfinishedChannelLabelPurchases>;
}>;

/** The seller buying labels, and the request they are bought in, which the charge is recorded under. */
type Buyer = PickAccess & Readonly<{ context: EventStoreContext }>;
/** Whose wallet pays for a label, and the request its charge is recorded under. */
type Payer = Pick<Buyer, "accountId" | "context">;

/**
 * A purchase the sweep reports to whoever watches the worker: one it could not finish, or one it
 * charged after its hold had ended. It names the purchase and never carries an address or a label.
 */
export type UnfinishedLabelPurchase = Readonly<{
  operationId: string;
  sellerAccountId: string;
  recordId: string;
  status: string;
  /** When the purchase was started. */
  since: string;
  problem:
    | "outcome-unknown"
    | "refund-undecided"
    | "label-refunded"
    | "close-unfinished"
    | "charged-after-hold-ended"
    | "confirmation-unreadable"
    | "label-not-recorded"
    | "carrier-not-askable"
    | "error";
  detail?: string;
}>;

/** The seller's ready orders, as the pick queue pages them, less the ones `exclude` names. */
export type PostageQueue = (
  access: PickAccess,
  cursor: string | undefined,
  exclude: (recordIds: readonly string[]) => Promise<ReadonlySet<string>>,
) => Promise<Readonly<Record<string, unknown>> | null>;

/** A package's label, why its orders cannot have one, or that it cannot be planned right now. */
type PlannedLabel = ReturnType<typeof channelLabelPlan> | "unavailable";

/** What one request reads to plan its packages, each source once however many orders it holds. */
export type PostageSources = Readonly<{
  /** The active postage policy. Without it only the carrier's own letter weight limit applies. */
  policy?: ChannelPackagePlanPorts["postagePolicyResolver"] | undefined;
  /** Reads a stock location's address as it is now. Without it, orders keep the one they arrived with. */
  shipFrom?: ChannelPackagePlanPorts["storageLocationShipFromResolver"] | undefined;
  /**
   * Plans one package, as each order's own package is planned but with these rules, or null when it
   * cannot be planned right now. It plans the packages orders share, and those a seller's own
   * preferences or choice of service change. Without it no orders combine and nothing is replanned.
   */
  plan?: (
    order: ChannelOrderFulfillmentAcceptedPayload,
    rules: PackageRules,
  ) => Promise<ChannelFulfillmentRecordSnapshot | null>;
}>;

type Deps = Readonly<{
  store: EventStore;
  /** The seller's saved shipping preferences. Without them each order ships as it was planned. */
  preferences?: (accountId: string) => Promise<ChannelShippingPreferences | undefined>;
  /** The selected records still ready to ship, or null when readiness cannot be confirmed right now. */
  records: (access: PickAccess, recordIds: readonly string[]) => Promise<readonly ChannelRecordEntry[] | null>;
  /** Which of these records the caller may see: the seller's own, inside their location scope, in any state. */
  visible: (access: PickAccess, recordIds: readonly string[]) => Promise<ReadonlySet<string>>;
  operations: PostageOperations;
  provider?: PostageLabelProvider;
  /** The ledger's return label purchases. Without them no order can have a return label. */
  returns?: ReturnLabelOperations;
  funding: ChannelLabelFunding;
  /** Reads the addresses a channel keeps. Without it, those orders get no label here. */
  shipTo?: ChannelAddressPort["channelShipToResolver"];
  /**
   * Reads when the address a channel order ships to was received, so its correction is kept no
   * longer. Without it, an address read from the channel cannot be corrected.
   */
  shipToKept?: ChannelAddressPort["channelKeptShipToResolver"];
  /**
   * The seller's corrections of where their orders ship. Without it none can be made, and every
   * order ships to the marketplace's address.
   */
  corrections?: ShipToCorrections;
  /** Opens what a review, one request's purchases or a batch's slips plan their packages with. */
  sources: () => PostageSources;
  /**
   * The seller's confirmed batches in this tenant that still have a package whose purchase is not
   * closed, or bought packages not yet marked shipped, newest first. The rest are left out before
   * the limit applies.
   */
  unfinishedBatches?: (
    input: Readonly<{ tenantId: string; accountId: string; limit: number }>,
  ) => Promise<readonly Readonly<{ id: string; toShipCount: number }>[]>;
  queue?: PostageQueue;
  /** How many of the seller's packages have a real label and are not marked shipped yet. */
  unshipped?: (accountId: string) => Promise<number>;
  /** These records, the seller's own and in the caller's scope, labeled or not, for printing. */
  entries?: (
    access: PickAccess,
    recordIds: readonly string[],
    includeDispatched?: boolean,
  ) => Promise<readonly ChannelRecordEntry[]>;
  /** What each line of these records is, by record. Without it, a line has only what it was sold as. */
  slipLines?: (
    accountId: string,
    records: readonly ChannelFulfillmentRecordSnapshot[],
  ) => ReturnType<typeof readSlipLines>;
  packageState?: (packageIds: readonly string[]) => Promise<ReadonlyMap<string, ChannelPackagePage>>;
  now?: () => Date;
  /** How long one request keeps starting purchases before it answers with progress. */
  budgetMs?: number;
  /** How long one review request keeps starting quotes before it answers with how many it has. */
  quoteBudgetMs?: number;
  concurrency?: number;
  /** The most label document bytes one sheet holds while it is made. */
  labelSheetBytes?: number;
}>;

export type ChannelShippingWork = Readonly<{ readyCount: number; blockedCount: number; toShipCount: number }>;

type FrozenOrder = Readonly<{ recordId: string; externalOrderReference: string; version: number }>;

/** What a confirmed batch froze: the orders, each package's service and price, and no addresses. */
type FrozenBatchPackage = Readonly<{
  /** The package's first order. Its purchase is the package's, keyed by this order. */
  recordId: string;
  externalOrderReference: string;
  tenantId: string;
  version: number;
  mailpiece: "letter" | "parcel";
  service: ChannelPostageService;
  amountCents: number;
  currency: string;
  parcelReasons: readonly string[];
  signature: boolean;
  /** Every order the package holds, the first being `recordId`, at the version reviewed. */
  orders: readonly FrozenOrder[];
  /**
   * What its label is bought with, as `shipmentInputs` gives it: addresses, parcel, service and
   * options. Absent only in batches confirmed before it was kept, which buy nothing new.
   */
  inputs?: string;
  /** What the package weighs in ounces, as its label is bought. Absent in older batches. */
  weightOunces?: number;
  /** The weight is what the seller's scale read, so the label is bought at it rather than the plan's. */
  weighed?: true;
  /**
   * The package another label ships as. Absent for an order's first label, whose package is named
   * by the order: each further label is a package of its own.
   */
  packageId?: string;
  /** The seller chose `service` for this package, so its purchase never plans another one. */
  chosen?: true;
  /**
   * The sender its label is bought with, as `senderKey` gives it, so its slip names that sender
   * however the package would be planned later. Kept only for a package not bought simply as its one
   * order was recorded, and absent in older batches.
   */
  sender?: string;
}>;
type FrozenBatch = Readonly<{
  batch: string;
  attempt: string;
  digest: string;
  recordIds: readonly string[];
  separate: readonly string[];
  totalCents: number;
  currency: string;
  packages: readonly FrozenBatchPackage[];
  /**
   * How many packages, from the first, the confirmation pays for: what the wallet covered when it
   * was reviewed. The rest are never bought from this confirmation. Absent in older batches and
   * for other funding, where every package is covered.
   */
  covered?: number;
  /**
   * The seller confirmed this batch as another label for an order that had one: why, and which
   * labels the order had then. Its one package is that label.
   */
  another?: AnotherLabelIntent;
  /**
   * The seller's shipping preferences its packages were planned with. Its purchases plan with these,
   * whatever the seller saves later. Absent when they had saved none.
   */
  preferences?: ChannelShippingPreferences;
}>;
/** A confirmed batch as read back, with when it was confirmed. */
type ConfirmedBatch = FrozenBatch & Readonly<{ confirmedAt: string }>;
type StoredRequest = ReturnType<typeof storedRequest>;
/**
 * A package as a confirmation stores it. Its first order is the package's own, already named by
 * its `recordId`, so only the orders after it are kept, as `others`, and only when there are any.
 */
type StoredBatchPackage = Omit<FrozenBatchPackage, "orders"> & Readonly<{ others?: readonly FrozenOrder[] }>;
/**
 * A confirmation as recorded: today's packages keep their other orders in `others`; one recorded
 * before packages could hold more than one order has neither those nor `separate`.
 */
type LegacyFrozenBatch = Omit<FrozenBatch, "separate" | "packages"> &
  Readonly<{
    separate?: readonly string[];
    packages: readonly (StoredBatchPackage & Readonly<{ orders?: readonly FrozenOrder[] }>)[];
  }>;

function storedPackage({ orders, ...pkg }: FrozenBatchPackage): StoredBatchPackage {
  return orders.length > 1 ? { ...pkg, others: orders.slice(1) } : pkg;
}

/** A confirmation in today's shape: an older one holds one order per package and none apart. */
function normalizedBatch(payload: LegacyFrozenBatch): FrozenBatch {
  return {
    ...payload,
    separate: payload.separate ?? [],
    packages: payload.packages.map(({ others, orders, ...pkg }) => {
      const lead = { recordId: pkg.recordId, externalOrderReference: pkg.externalOrderReference, version: pkg.version };
      return { ...pkg, orders: others ? [lead, ...others] : orders?.length ? orders : [lead] };
    }),
  };
}
/** A combined order's fence: it holds that order's label target while its package is bought. */
type MemberRequest = Readonly<{ batch: string; subjectId: string; combinedInto: string }>;

const batchPrefix = "fulfillment.channel-postage-batch-";
/** A whole confirmation in one event, exactly as an API before confirmations in parts records it. */
const confirmedType = "fulfillment.channel-postage-batch.confirmed";
/**
 * The first event of a confirmation recorded in parts. It is deliberately not `confirmed`: an API
 * that only reads single-event confirmations finds none in the stream, so it neither shows nor buys
 * any of the batch, and it cannot confirm the batch again because the stream already exists.
 */
const confirmedInPartsType = "fulfillment.channel-postage-batch.confirmed-in-parts";
/** The rest of a confirmation too large for one event, recorded with its first in the same append. */
const confirmedPartType = "fulfillment.channel-postage-batch.confirmed-part";
/**
 * The confirmation of another label for an order that has one. It is deliberately not `confirmed`:
 * an API from before another labels finds no confirmation in the stream, so it neither shows nor
 * buys it, and it cannot confirm the batch again because the stream already exists. That API would
 * otherwise buy it as the order's first label.
 */
const confirmedAnotherType = "fulfillment.channel-postage-batch.confirmed-another";
/** The first event of any confirmation. */
const confirmationTypes: readonly string[] = [confirmedType, confirmedInPartsType, confirmedAnotherType];
const maxPayloadBytes = 60 * 1024;
/**
 * The most orders a single-event confirmation records: what an API before confirmations in parts
 * could confirm. Up to it, a confirmation that fits one event keeps that API's exact event, so a
 * rollback or a rolling deploy reads it whole.
 */
const legacyConfirmationOrders = 100;
/** A batch of the most orders a review takes is a few hundred kilobytes, a handful of parts. */
const maxConfirmationParts = 16;
/** The rates a review got, kept so its next request and its confirmation do not quote them again. */
const reviewPrefix = "fulfillment.channel-postage-review-";
const quotedType = "fulfillment.channel-postage-review.quoted";
/** What a review the wallet could not cover was made of, so the seller finds it after adding funds. */
const keptType = "fulfillment.channel-postage-review.selection-kept";
/** How many rates one quoted event keeps: each is about ninety bytes. */
const quotesPerEvent = 400;
/**
 * How long a review's rate stands. An older one is quoted again before it is confirmed; a rate that
 * rises after it was quoted is never paid, because each label is bought at most at its quote.
 */
const quoteFreshMs = 15 * 60_000;

/** One package's rate as a review keeps it, by its shipment inputs; null when none could be had. */
type StoredQuote = Readonly<{ key: string; amountCents: number | null }>;

/**
 * A kept selection. Orders shipped on their own, weights and chosen services name an order by its
 * position, so the most orders a review takes fit in one event.
 */
type KeptSelection = Readonly<{
  recordIds: readonly string[];
  separate: readonly number[];
  weights: readonly (readonly [number, number])[];
  services: readonly (readonly [number, ChannelPostageService])[];
  /** Present when the review is of one more label for its order, so it is never resumed as a first one. */
  another?: Readonly<{ reason: AnotherLabelReason }>;
}>;

/** A confirmation as its first event records it: the batch and its first part. */
type StoredConfirmation = LegacyFrozenBatch & Readonly<{ parts?: number }>;
/** A later part: more of the confirmation's orders, those apart and packages, in order. */
type ConfirmationPart = Readonly<{
  batch: string;
  part: number;
  recordIds: readonly string[];
  separate: readonly string[];
  packages: readonly StoredBatchPackage[];
}>;

/**
 * The events that record a confirmation. One the older API could make is its single `confirmed`
 * event, byte for byte. A larger one is recorded in parts: the first, `confirmed-in-parts`, holds
 * the batch and as many of its orders and packages as fit the payload limit, each later one the next
 * of them, in order. Null when it does not fit in `maxConfirmationParts`.
 */
function confirmationEvents(batch: FrozenBatch) {
  const legacy = { ...batch, packages: batch.packages.map(storedPackage) };
  // Another label is one package, so its confirmation is always one event.
  if (batch.another) return [{ eventType: confirmedAnotherType, payload: legacy }];
  if (
    batch.recordIds.length <= legacyConfirmationOrders &&
    Buffer.byteLength(JSON.stringify(legacy)) <= maxPayloadBytes
  )
    return [{ eventType: confirmedType, payload: legacy }];
  const { recordIds, separate, packages, ...head } = batch;
  const lists = { recordIds, separate, packages: packages.map(storedPackage) };
  type Part = { recordIds: string[]; separate: string[]; packages: StoredBatchPackage[] };
  const empty = (): Part => ({ recordIds: [], separate: [], packages: [] });
  const fixed = (index: number) =>
    Buffer.byteLength(
      JSON.stringify(
        index === 0
          ? { ...head, parts: maxConfirmationParts, ...empty() }
          : { batch: head.batch, part: maxConfirmationParts, ...empty() },
      ),
    );
  const parts: Part[] = [];
  let part = empty();
  let size = fixed(0);
  for (const key of ["recordIds", "separate", "packages"] as const)
    for (const item of lists[key]) {
      const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (size + bytes > maxPayloadBytes) {
        parts.push(part);
        part = empty();
        size = fixed(parts.length);
        if (size + bytes > maxPayloadBytes) return null;
      }
      (part[key] as unknown[]).push(item);
      size += bytes;
    }
  parts.push(part);
  if (parts.length > maxConfirmationParts) return null;
  return parts.map((items, index) =>
    index === 0
      ? { eventType: confirmedInPartsType, payload: { ...head, parts: parts.length, ...items } }
      : { eventType: confirmedPartType, payload: { batch: head.batch, part: index, ...items } },
  );
}

/** A confirmation whose recorded parts do not add up: what it holds cannot be known for certain. */
class IncompletePostageConfirmationError extends Error {
  constructor(readonly batch: string) {
    super("A confirmed postage batch is missing a part.");
    this.name = "IncompletePostageConfirmationError";
  }
}

/**
 * The confirmation its events record, whole: a single `confirmed` event, or a `confirmed-in-parts`
 * head and its parts. They are appended together, so a part that is missing, repeated or not
 * announced means the batch cannot be read for certain: that throws, and nothing is bought or shown
 * from it.
 */
function joinedConfirmation(
  head: StoredConfirmation,
  inParts: boolean,
  parts: readonly ConfirmationPart[],
): LegacyFrozenBatch {
  const { parts: announced, ...batch } = head;
  const count = inParts ? announced : 1;
  const rest = [...parts].filter((part) => part.batch === head.batch).sort((a, b) => a.part - b.part);
  if (
    !Number.isInteger(count) ||
    count! < 1 ||
    (!inParts && announced !== undefined) ||
    rest.length !== count! - 1 ||
    rest.some((part, index) => part.part !== index + 1)
  )
    throw new IncompletePostageConfirmationError(head.batch);
  return {
    ...batch,
    recordIds: [...head.recordIds, ...rest.flatMap((part) => part.recordIds)],
    separate: [...(head.separate ?? []), ...rest.flatMap((part) => part.separate)],
    packages: [...head.packages, ...rest.flatMap((part) => part.packages)],
  };
}
/** How many unfinished batches the Choose screen lists, and how many candidates it looks through. */
const unfinishedBatchLimit = 5;
const unfinishedCandidateLimit = 20;

/** Runs `run` over the items, at most `limit` at once. Once `stopped` says so, no new item starts. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
  stopped: () => boolean = () => false,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stopped()) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

type ExclusionCode = PostageExclusion["code"];

const exclusionText: Record<ExclusionCode, readonly [string, string]> = {
  labeled: [
    "fulfillment.features.channelFulfillment.postage.labeled",
    "fulfillment.features.channelFulfillment.postage.labeledAction",
  ],
  busy: [
    "fulfillment.features.channelFulfillment.postage.busy",
    "fulfillment.features.channelFulfillment.postage.busyAction",
  ],
  package: [
    "fulfillment.features.channelFulfillment.postage.package",
    "fulfillment.features.channelFulfillment.postage.packageAction",
  ],
  "ship-from": [
    "fulfillment.features.channelFulfillment.postage.shipFrom",
    "fulfillment.features.channelFulfillment.postage.shipFromAction",
  ],
  insurance: [
    "fulfillment.features.channelFulfillment.postage.insurance",
    "fulfillment.features.channelFulfillment.postage.insuranceAction",
  ],
  rate: [
    "fulfillment.features.channelFulfillment.postage.rate",
    "fulfillment.features.channelFulfillment.postage.rateAction",
  ],
  address: [
    "fulfillment.features.channelFulfillment.postage.address",
    "fulfillment.features.channelFulfillment.postage.addressAction",
  ],
  "address-changed": [
    "fulfillment.features.channelFulfillment.postage.addressChanged",
    "fulfillment.features.channelFulfillment.postage.addressChangedAction",
  ],
  "address-expired": [
    "fulfillment.features.channelFulfillment.postage.addressExpired",
    "fulfillment.features.channelFulfillment.postage.addressExpiredAction",
  ],
  "on-hold": [
    "fulfillment.features.channelFulfillment.postage.onHold",
    "fulfillment.features.channelFulfillment.postage.onHoldAction",
  ],
  "channel-label": [
    "fulfillment.features.channelFulfillment.postage.channelLabel",
    "fulfillment.features.channelFulfillment.postage.channelLabelAction",
  ],
};

const reasonText: Record<NotBoughtReason, readonly [string, string]> = {
  "rate-changed": [
    "fulfillment.features.channelFulfillment.postage.rateChanged",
    "fulfillment.features.channelFulfillment.postage.rateChangedAction",
  ],
  "funding-insufficient": [
    "fulfillment.features.channelFulfillment.postage.fundingInsufficient",
    "fulfillment.features.channelFulfillment.postage.fundingInsufficientAction",
  ],
  "funding-unavailable": [
    "fulfillment.features.channelFulfillment.postage.fundingFailed",
    "fulfillment.features.channelFulfillment.postage.fundingFailedAction",
  ],
  "service-unavailable": [
    "fulfillment.features.channelFulfillment.postage.serviceUnavailable",
    "fulfillment.features.channelFulfillment.postage.serviceUnavailableAction",
  ],
  elsewhere: [
    "fulfillment.features.channelFulfillment.postage.elsewhere",
    "fulfillment.features.channelFulfillment.postage.elsewhereAction",
  ],
  "not-purchased": [
    "fulfillment.features.channelFulfillment.postage.notPurchased",
    "fulfillment.features.channelFulfillment.postage.notPurchasedAction",
  ],
  unavailable: [
    "fulfillment.features.channelFulfillment.postage.unavailable",
    "fulfillment.features.channelFulfillment.postage.unavailableAction",
  ],
  changed: [
    "fulfillment.features.channelFulfillment.postage.changed",
    "fulfillment.features.channelFulfillment.postage.changedAction",
  ],
  "test-only": [
    "fulfillment.features.channelFulfillment.postage.testOnly",
    "fulfillment.features.channelFulfillment.postage.testOnlyAction",
  ],
  uninsured: [
    "fulfillment.features.channelFulfillment.postage.uninsured",
    "fulfillment.features.channelFulfillment.postage.uninsuredAction",
  ],
  voided: [
    "fulfillment.features.channelFulfillment.postage.voided",
    "fulfillment.features.channelFulfillment.postage.voidedAction",
  ],
  expired: [
    "fulfillment.features.channelFulfillment.postage.expired",
    "fulfillment.features.channelFulfillment.postage.expiredAction",
  ],
  dropped: [
    "fulfillment.features.channelFulfillment.postage.dropped",
    "fulfillment.features.channelFulfillment.postage.droppedAction",
  ],
};

const shipToBlockText: Record<ShipToBlock, readonly [string, string]> = {
  labeled: [
    "fulfillment.features.channelFulfillment.shipTo.labeled",
    "fulfillment.features.channelFulfillment.shipTo.labeledAction",
  ],
  busy: [
    "fulfillment.features.channelFulfillment.shipTo.busy",
    "fulfillment.features.channelFulfillment.shipTo.busyAction",
  ],
  "on-hold": [
    "fulfillment.features.channelFulfillment.postage.onHold",
    "fulfillment.features.channelFulfillment.postage.onHoldAction",
  ],
  "channel-address": [
    "fulfillment.features.channelFulfillment.shipTo.channelAddress",
    "fulfillment.features.channelFulfillment.shipTo.channelAddressAction",
  ],
  "channel-label": [
    "fulfillment.features.channelFulfillment.shipTo.channelLabel",
    "fulfillment.features.channelFulfillment.shipTo.channelLabelAction",
  ],
};

const anotherBlockText: Record<AnotherLabelBlock, readonly [string, string]> = {
  none: [
    "fulfillment.features.channelFulfillment.postage.anotherNone",
    "fulfillment.features.channelFulfillment.postage.anotherNoneAction",
  ],
  busy: [
    "fulfillment.features.channelFulfillment.postage.anotherBusy",
    "fulfillment.features.channelFulfillment.postage.anotherBusyAction",
  ],
  voiding: [
    "fulfillment.features.channelFulfillment.postage.anotherVoiding",
    "fulfillment.features.channelFulfillment.postage.anotherVoidingAction",
  ],
  shared: [
    "fulfillment.features.channelFulfillment.postage.anotherShared",
    "fulfillment.features.channelFulfillment.postage.anotherSharedAction",
  ],
  several: [
    "fulfillment.features.channelFulfillment.postage.anotherSeveral",
    "fulfillment.features.channelFulfillment.postage.anotherSeveralAction",
  ],
  shipped: [
    "fulfillment.features.channelFulfillment.postage.anotherShipped",
    "fulfillment.features.channelFulfillment.postage.anotherShippedAction",
  ],
  "ebay-second-box": [
    "fulfillment.features.channelFulfillment.postage.anotherEbayBox",
    "fulfillment.features.channelFulfillment.postage.anotherEbayBoxAction",
  ],
};

const voidText: Record<LabelVoid, string> = {
  asking: "fulfillment.features.channelFulfillment.postage.voidAsking",
  refused: "fulfillment.features.channelFulfillment.postage.voidRefused",
  refunding: "fulfillment.features.channelFulfillment.postage.voidRefunding",
  refunded: "fulfillment.features.channelFulfillment.postage.voidRefunded",
  "not-refunded": "fulfillment.features.channelFulfillment.postage.voidNotRefunded",
  test: "fulfillment.features.channelFulfillment.postage.voidTest",
};
/** How many label voids one sweep settles. */
const voidSweepLimit = 100;
/** A correction beside a marketplace read older than this is checked for a newer read of the same address. */
const shipToRenewAfterMs = 24 * 60 * 60_000;
/** How many unfinished label purchases one sweep follows. Each reads its seller's wallet. */
const purchaseSweepLimit = 50;
/** A purchase still unsettled after this long is reported each time it is asked about. */
const unknownPurchaseReportMs = 24 * 60 * 60_000;
/** Why a purchase closed unbought when the carrier had taken its label back before it was charged. */
const refundedBeforeCharge = "label-refunded-at-provider";
/** Why a purchase closed unbought when its label came without the insurance asked for. */
const soldUninsured = "label-uninsured";
/** A bought label that came without the insurance asked for, by the name its provider gave it. */
type UninsuredLabel = Readonly<{ uninsured: Pick<BoughtPostageLabel, "providerShipmentId" | "providerLabelId"> }>;
/** A label found on a shipment, with what keeps it from simply being charged. */
type FoundLabel = UninsuredLabel | Readonly<{ label: BoughtPostageLabel; refund?: "refunded" | "submitted" }>;

/** How the seller reads a package: its first order, with any orders it also holds. */
function named(pkg: Pick<FrozenBatchPackage, "externalOrderReference" | "orders">) {
  const others = pkg.orders.slice(1).map((order) => order.externalOrderReference);
  if (!others.length) return pkg.externalOrderReference;
  return t("fulfillment.features.channelFulfillment.postage.withOrders", {
    order: pkg.externalOrderReference,
    others: others.join(", "),
  });
}

function notes(
  pkg: Pick<FrozenBatchPackage, "externalOrderReference" | "orders" | "parcelReasons" | "signature" | "chosen">,
) {
  const order = named(pkg);
  const lines = new Set<string>();
  if (pkg.chosen) lines.add(t("fulfillment.features.channelFulfillment.postage.noteChosen", { order }));
  for (const reason of pkg.parcelReasons) {
    if (reason === "declared-value-requires-parcel")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteValue", { order }));
    else if (reason === "value-unverified")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteValueUnverified", { order }));
    else if (reason === "shipping-option-requires-parcel")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteFaster", { order }));
    else if (reason === "product-type-requires-parcel")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteProduct", { order }));
    else if (reason === "weighed-over-letter-limit")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteWeighed", { order }));
    else if (reason === "channel-requires-tracking")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteTracked", { order }));
    else if (reason === "too-heavy-for-letter")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteHeavy", { order }));
    else if (reason === "too-thick-for-letter")
      lines.add(t("fulfillment.features.channelFulfillment.postage.noteThick", { order }));
    else if (reason === letterCardsReason) {
      // Any other reason holds however many cards the seller puts in a letter, so only it is said.
      if (pkg.parcelReasons.length === 1)
        lines.add(t("fulfillment.features.channelFulfillment.postage.noteCards", { order }));
    } else lines.add(t("fulfillment.features.channelFulfillment.postage.noteParcel", { order }));
  }
  if (pkg.signature) lines.add(t("fulfillment.features.channelFulfillment.postage.noteSignature", { order }));
  return [...lines];
}

function view(pkg: FrozenBatchPackage): PostagePackageView {
  return {
    recordId: pkg.recordId,
    externalOrderReference: pkg.externalOrderReference,
    orders: pkg.orders.map(({ recordId, externalOrderReference }) => ({ recordId, externalOrderReference })),
    combined: pkg.orders.length > 1,
    mailpiece: pkg.mailpiece,
    service: pkg.service,
    amountCents: pkg.amountCents,
    currency: pkg.currency,
    notes: notes(pkg),
    labelSize: labelSheetSize(pkg.mailpiece),
    ...(pkg.weightOunces !== undefined ? { weightOunces: pkg.weightOunces } : {}),
    weighed: pkg.weighed === true,
    ...(pkg.packageId ? { packageId: pkg.packageId } : {}),
    ...(pkg.chosen ? { chosen: true } : {}),
  };
}

/**
 * What the seller is told before they confirm another label: that it is a new purchase, where it
 * goes, what the marketplace is sent for it, and how often the buyer hears.
 *
 * Only the label that stands unreplaced is ever marked shipped for a replacement, so one number is
 * sent. A box more is offered for a TCGplayer order only: our contract with TCGplayer adds each
 * number to the order's list of tracking numbers and reads the list back to confirm it. Whether
 * TCGplayer shows a buyer both has not been checked with TCGplayer itself, so nothing here says it
 * keeps them. Only a TCGplayer order gets a shipping message from here, at most once, and none for
 * a letter, when the seller turned messages off or when the label has no tracking link.
 */
function anotherNotes(
  record: ChannelFulfillmentRecordSnapshot,
  reason: AnotherLabelReason,
  mailpiece: string,
  labelCount: number,
) {
  const said = words(record);
  const key = (name: string) => `fulfillment.features.channelFulfillment.postage.${name}`;
  const replacement = reason === "replacement";
  const letter = mailpiece === "letter";
  const messaged = record.providerKey !== "ebay" && !letter;
  return [
    // An order with several labels is told how many, so one more is never mistaken for the last one.
    labelCount > 1 && !replacement
      ? t(key("anotherNewSeveral"), { ...said, count: labelCount })
      : t(key(replacement ? "anotherNewReplacement" : "anotherNewBox"), said),
    // The seller cannot correct the address while a label stands, so the review says how to.
    t(key("anotherSameAddress"), said),
    // Nobody has said which cards are in a box more: it is bought and listed as holding none.
    ...(replacement ? [] : [t(key("anotherBoxContents"), said), t(key("anotherBoxWeight"), said)]),
    t(key(letter ? "anotherLetter" : replacement ? "anotherTrackingReplacement" : "anotherTrackingBox"), said),
    ...(messaged ? [t(key(replacement ? "anotherMessageReplacement" : "anotherMessageBox"), said)] : []),
  ];
}

/** The order and its channel, as the seller reads them in a sentence. */
function words(record: ChannelFulfillmentRecordSnapshot) {
  const channel = t(
    record.providerKey === "ebay"
      ? "fulfillment.features.channelFulfillment.postage.channelEbay"
      : "fulfillment.features.channelFulfillment.postage.channelTcgplayer",
  );
  return { order: record.externalOrderReference, channel };
}

/**
 * Why an order gets no label in this review. When a different address could change that, and the
 * order's address can be corrected here (`correctable`), it says the seller can open it.
 */
function exclusion(entry: ChannelRecordEntry, code: ExclusionCode, correctable = false): PostageExclusion {
  const [reason, nextAction] = exclusionText[code];
  return {
    recordId: entry.record.channelFulfillmentRecordId,
    externalOrderReference: entry.record.externalOrderReference,
    code,
    reason: t(reason, words(entry.record)),
    nextAction: t(nextAction, words(entry.record)),
    ...(correctable && (code === "rate" || code === "address-changed" || code === "address-expired")
      ? { canCorrectAddress: true as const }
      : {}),
  };
}

/**
 * Why an order gets no further label while its address is not the one its seller chose. They
 * cannot choose one while a label stands, so it says to give that label up first.
 */
function addressHeld(entry: ChannelRecordEntry, code: "address-changed" | "address-expired"): PostageExclusion {
  return {
    ...exclusion(entry, code),
    nextAction: t("fulfillment.features.channelFulfillment.postage.anotherAddressAction", words(entry.record)),
  };
}

function blocked(entry: ChannelRecordEntry, code: ShipToBlock) {
  const [reason, nextAction] = shipToBlockText[code];
  return { code, reason: t(reason, words(entry.record)), nextAction: t(nextAction, words(entry.record)) };
}

function storedRequest(batch: string, pkg: FrozenBatchPackage, plan: ChannelLabelPlan, another?: AnotherLabelIntent) {
  // Everything that decides the price, without the addresses: those stay on the private record.
  return {
    // Another label says why it was bought, the label it replaces and the package it ships as.
    ...(another ? { another: another.reason, ...(another.replaces ? { replaces: another.replaces } : {}) } : {}),
    ...(pkg.packageId ? { packageId: pkg.packageId } : {}),
    batch,
    subjectKind: "channel-fulfillment-record",
    subjectId: pkg.recordId,
    orders: pkg.orders.map((order) => order.recordId),
    serviceLevel: pkg.service,
    amountCents: pkg.amountCents,
    currency: pkg.currency,
    deliveryConfirmation: plan.request.deliveryConfirmation ?? null,
    insuranceAmount: plan.request.insuranceAmount ?? null,
    labelSize: plan.request.labelSize ?? null,
    package: plan.request.package,
  };
}

/** The plan as the package's label is bought: at what the seller's scale read, when they weighed it. */
function asWeighed(
  pkg: Pick<FrozenBatchPackage, "weighed" | "weightOunces">,
  plan: ChannelLabelPlan,
  letterOunces: number,
) {
  return pkg.weighed && pkg.weightOunces !== undefined ? weighedPlan(plan, pkg.weightOunces, letterOunces) : plan;
}

/** The most a weighed letter may weigh under the active policy, or null when it cannot be read now. */
async function letterLimit({ policy }: PostageSources) {
  return policy ? policy().then(letterWeightLimit, () => null) : letterWeightLimit();
}

/** An address as a slip prints it: no phone number. */
function printed(
  address: Readonly<{
    name: string;
    line1: string;
    line2?: string | null;
    city: string;
    state: string;
    postalCode: string;
    country: string;
  }>,
): DocumentAddress {
  const { name, line1, line2, city, state, postalCode, country } = address;
  return { name, line1, ...(line2 ? { line2 } : {}), city, state, postalCode, country };
}

/** A label's sender as its slip prints it. */
function printedSender({ street1, street2, ...sender }: ChannelLabelPlan["request"]["sender"]) {
  return printed({ ...sender, line1: street1, line2: street2 });
}

/** Whether an address has all a slip prints. One saved before Inventory required it all may not. */
function complete(address: Omit<DocumentAddress, "line2"> | null | undefined) {
  return Boolean(
    address &&
    [address.name, address.line1, address.city, address.state, address.postalCode, address.country].every((part) =>
      part?.trim(),
    ),
  );
}

/** How marking one order shipped on its channel stands, once its package has shipped. */
function onChannel(
  record: Pick<ChannelFulfillmentRecordSnapshot, "channelFulfillmentRecordId" | "providerKey">,
  page: ChannelPackagePage | undefined,
): { channel?: SlipOrderChannel } {
  const recordId = record.channelFulfillmentRecordId;
  const last = page?.members.find((member) => member.recordId === recordId)?.writeBacks.at(-1);
  if (!page?.dispatchedAt || !last) return {};
  const refusals: Readonly<Record<string, SlipOrderChannel["state"]>> = {
    "permission-needed": "reconnect",
    // The connection that sold it is gone, and connecting again makes a new one.
    "not-connected": "manual",
  };
  const states = { pending: "sending", applied: "sent", "not-sent": "manual", unknown: "check" } as const;
  const state = last.state === "rejected" ? (refusals[last.reason ?? ""] ?? "refused") : states[last.state];
  return { channel: { recordId, providerKey: record.providerKey, state } };
}

/**
 * Refusals the provider makes before it buys anything. Any other failure may have bought. These
 * close a purchase only on its first attempt: on a retry an earlier attempt may still finish.
 */
function refusedBeforeBuying(error: unknown): NotBoughtReason | null {
  if (error instanceof PostageLiveModeError) return "test-only";
  if (error instanceof PostageRateChangedError) return "rate-changed";
  if (
    error instanceof PostageLabelProviderError &&
    error.kind === "capability" &&
    (error.capability === "usps-rate" || error.capability === "usps-service-level")
  )
    return "service-unavailable";
  return null;
}

/**
 * Whether a purchase never started: nothing is recorded of it, or it is recorded and no request
 * holds it, began to close it or asked the provider to sell it. Nothing was bought.
 */
function neverStarted(operation: PostageOperationAuthority | undefined, now: Date) {
  if (!operation) return true;
  const claimed =
    operation.claim_token &&
    operation.claim_expires_at &&
    new Date(operation.claim_expires_at).getTime() > now.getTime();
  return operation.status === "reserved" && !operation.closed_reason && !claimed;
}

/** The provider's answer, only when it is about the shipment asked for. Anything else proves nothing. */
function labelOf(providerShipmentId: string, label: BoughtPostageLabel) {
  if (label.providerShipmentId === providerShipmentId) return label;
  throw new PostageLabelProviderError({ kind: "provider", message: "shipment-mismatch" });
}

/** The label this shipment's buy bought without its insurance, or undefined when it failed another way. */
function soldWithoutInsurance(error: unknown, providerShipmentId: string): UninsuredLabel | undefined {
  if (!(error instanceof PostageLabelProviderError) || error.capability !== "insurance") return undefined;
  const uninsured = error.boughtLabel;
  return uninsured?.providerShipmentId === providerShipmentId ? { uninsured } : undefined;
}

export function createChannelPostage(deps: Deps) {
  const { store, operations, funding } = deps;
  const now = deps.now ?? (() => new Date());
  // Each request answers with progress well inside the seller host's wait; the page continues the rest.
  const budgetMs = deps.budgetMs ?? 8_000;
  // Quoting a few hundred packages takes minutes, so a review quotes in turns of this long.
  const quoteBudgetMs = deps.quoteBudgetMs ?? 20_000;
  const concurrency = deps.concurrency ?? 4;
  const mode = () => deps.provider?.providerMode ?? "test";

  /** The purchase of the package a combined order's fence belongs to. */
  async function leadOf(fence: PostageOperationAuthority) {
    const request = fence.request_json as Partial<MemberRequest> | null;
    if (typeof request?.batch !== "string" || typeof request.combinedInto !== "string") return undefined;
    const lead = request.combinedInto;
    const found = await operations.byDigests({
      tenantId: fence.tenant_id,
      sellerAccountId: fence.seller_account_id,
      keyDigests: [packageKeyDigest(request.batch, lead)],
    });
    return found.find((operation) => operation.subject_id === lead);
  }

  /**
   * Closes a combined order's fence once its package's purchase has closed: bought with the
   * package, or released when the package was not bought. Until then the fence keeps any other
   * label from being bought for that order.
   */
  async function follow(fence: PostageOperationAuthority, lead: PostageOperationAuthority | undefined) {
    if (fence.status !== "reserved" || !lead) return fence;
    const to =
      lead.status === "failed-safe" ? "failed-safe" : lead.status === "effect-applied" ? "effect-applied" : null;
    if (!to) return fence;
    const claim = await operations.claimReserved(fence);
    if (!claim) return fence;
    const closed = await operations.transition({
      claim,
      from: "reserved",
      to,
      ...(to === "failed-safe" ? { closedReason: "combined-package-not-bought" } : {}),
      completedAt: now().toISOString(),
    });
    return closed ?? fence;
  }

  /** This mode's purchases that hold these orders' labels: bought, being bought or not yet known. */
  async function holding(sellerAccountId: string, recordIds: readonly string[]) {
    const found = new Map<string, PostageOperationAuthority>();
    if (!recordIds.length) return found;
    for (let operation of await operations.active({ sellerAccountId, subjectIds: recordIds })) {
      // Another label holds its order as its first label does.
      if (!holdsLabelTarget(operation.target_key, operation.subject_id, mode())) continue;
      // A combined order's fence holds its label only while its package's purchase does.
      if (operation.status === "reserved" && (operation.request_json as Partial<MemberRequest> | null)?.combinedInto)
        operation = await follow(operation, await leadOf(operation));
      if (operation.status === "failed-safe") continue;
      // An order with more than one purchase is told by the one that is not settled yet.
      const known = found.get(operation.subject_id);
      if (!known || known.status === "effect-applied") found.set(operation.subject_id, operation);
    }
    return found;
  }

  /**
   * The purchases that hold a label of a package's orders in this mode, bought or not yet settled,
   * in any batch and of any kind, apart from the package's own purchase (`own`) and the fences it
   * placed on its other orders.
   */
  async function heldBeside(sellerAccountId: string, batch: string, pkg: FrozenBatchPackage, own: string) {
    const held: PostageOperationAuthority[] = [];
    const subjectIds = pkg.orders.map((order) => order.recordId);
    for (let operation of await operations.active({ sellerAccountId, subjectIds })) {
      if (operation.operation_id === own || !holdsLabelTarget(operation.target_key, operation.subject_id, mode()))
        continue;
      const request = operation.request_json as Partial<MemberRequest> | null;
      if (request?.combinedInto) {
        if (request.batch === batch && request.combinedInto === pkg.recordId) continue;
        if (operation.status === "reserved") operation = await follow(operation, await leadOf(operation));
      }
      if (operation.status !== "failed-safe") held.push(operation);
    }
    return held;
  }

  /**
   * The labels an order has in this mode, named as one value (`basis`), and why another cannot be
   * bought beside them now: it has none, a purchase for it is not settled, one of its labels is
   * shared with other orders, or the carrier has not answered a void. `except` leaves out the
   * purchase that asks.
   */
  async function labelsOf(sellerAccountId: string, recordId: string, except?: string) {
    const held: PostageOperationAuthority[] = [];
    for (let operation of await operations.active({ sellerAccountId, subjectIds: [recordId] })) {
      if (operation.operation_id === except || !holdsLabelTarget(operation.target_key, recordId, mode())) continue;
      if (operation.status === "reserved" && (operation.request_json as Partial<MemberRequest> | null)?.combinedInto)
        operation = await follow(operation, await leadOf(operation));
      if (operation.status !== "failed-safe") held.push(operation);
    }
    const bought = held.filter((operation) => operation.status === "effect-applied");
    const shared = bought.some((operation) => {
      const request = operation.request_json as Partial<MemberRequest & StoredRequest> | null;
      return Boolean(request?.combinedInto) || (request?.orders?.length ?? 1) > 1;
    });
    let block: AnotherLabelBlock | null = null;
    if (!held.length) block = "none";
    else if (held.length > bought.length) block = "busy";
    else if (shared) block = "shared";
    else {
      const asked = await voids(
        sellerAccountId,
        new Map(bought.map((operation) => [operation.operation_id, operation])),
      );
      if ([...asked.values()].includes("asking")) block = "voiding";
    }
    return { bought, basis: standingLabelsBasis(bought.map((operation) => operation.operation_id)), block };
  }

  /**
   * These orders with the addresses they ship between now: from their stock locations' current
   * addresses, and to the addresses their channel keeps, read there for this request alone and
   * stored nowhere here. `onHold` names the orders the channel says are no longer ready to ship.
   * An order whose address could not be read is left without one, and never holds up the orders of
   * another connection. `sendersRead` is false when the stock locations could not be read: the
   * orders then keep the addresses they arrived with, which nothing may be reviewed or bought with.
   *
   * An order the seller corrected ships to their correction for as long as the marketplace still
   * gives the address they corrected (`corrected`). Once the marketplace gives another, neither is
   * used: the order is left without an address and named in `marketChanged`, for the seller to
   * choose. Unless the address it gives now is the corrected one itself: then nothing is left to
   * choose, and the order ships to the marketplace's address (`settled`). A correction that stands
   * or is settled is kept as long as the marketplace's latest read of that address, and no longer.
   * A correction is deleted when its time runs out, and the record of it, which holds no
   * address, stays. An order whose last recorded change gave an address that is no longer kept is
   * named in `lapsed` and left without an address too: the seller chooses again, and the
   * marketplace's address is never used in place of the one they last chose. `market` holds each
   * order's marketplace address when it could be read, null for an order on hold. `stamps` names the
   * correction each order was read with. `correctionsRead` is false when the corrections could not
   * be read: those orders are then left without an address, so nothing is reviewed or bought to an
   * address the seller replaced.
   */
  async function addressed(sources: PostageSources, access: PickAccess, entries: readonly ChannelRecordEntry[]) {
    const locations = new Set(
      entries.flatMap(({ record }) => record.origins.map((origin) => origin.storageLocationId)),
    );
    const { shipFrom: locate } = sources;
    const read = await Promise.all(
      (locate ? [...locations] : []).map(async (id) => {
        const location = await locate!(id, access.accountId);
        return [id, location?.ship_from_address ?? null] as const;
      }),
    ).catch(() => null);
    const senders = new Map(read ?? []);
    const unread = new Map<string, ChannelRecordEntry[]>();
    for (const entry of entries) {
      const { shipTo, label, connectionId } = entry.record;
      if (!shipTo && label !== "channel") unread.set(connectionId, [...(unread.get(connectionId) ?? []), entry]);
    }
    const onHold = new Set<string>();
    const addresses = new Map<ChannelRecordEntry, ChannelFulfillmentRecordSnapshot["shipTo"]>();
    await Promise.all(
      [...unread].map(async ([connectionId, asked]) => {
        const orders = asked.map(({ record: { externalOrderReference } }) => ({
          connectionId,
          externalOrderReference,
        }));
        const found = await deps.shipTo?.(access.accountId, orders).catch(() => undefined);
        if (found?.length === orders.length)
          asked.forEach((entry, index) => addresses.set(entry, found[index] ?? null));
      }),
    );
    for (const [{ record }, shipTo] of addresses) if (!shipTo) onHold.add(record.channelFulfillmentRecordId);
    const correctable = deps.corrections
      ? entries.filter(({ record }) => shipToCorrectable(record)).map(({ record }) => record.channelFulfillmentRecordId)
      : [];
    const kept = correctable.length
      ? await deps.corrections!.read({ sellerAccountId: access.accountId, recordIds: correctable }).catch(() => null)
      : new Map<string, ShipToCorrection>();
    const rowless = kept ? correctable.filter((id) => !kept.has(id)) : [];
    const lapsed = rowless.length
      ? await deps.corrections!.lapsed({ sellerAccountId: access.accountId, recordIds: rowless }).catch(() => null)
      : new Set<string>();
    // Without knowing which corrections were deleted, none of these orders has an address to use.
    const corrections = lapsed ? kept : null;
    const market = new Map<string, ChannelFulfillmentRecordSnapshot["shipTo"]>();
    const stamps = new Map<string, string>();
    const corrected = new Set<string>();
    const marketChanged = new Set<string>();
    const settled = new Set<string>();
    const renewable: (readonly [ChannelRecordEntry, ShipToCorrection])[] = [];
    const result = {
      entries: entries.map((entry) => {
        const { record } = entry;
        const id = record.channelFulfillmentRecordId;
        const given = addresses.get(entry) ?? record.shipTo;
        if (given || addresses.has(entry)) market.set(id, given);
        let shipTo = given;
        if (correctable.includes(id)) {
          const correction = corrections?.get(id);
          stamps.set(id, shipToCorrectionStamp(correction));
          if (!corrections || lapsed?.has(id)) shipTo = null;
          else if (correction?.shipTo && given) {
            if (shipToBasis(given) === correction.basis) {
              // The buyer's phone number is the marketplace's: a correction never holds one.
              shipTo = { ...correction.shipTo, ...(given.phone ? { phone: given.phone } : {}) };
              corrected.add(id);
              renewable.push([entry, correction]);
            } else if (sameShipTo(given, correction.shipTo)) {
              settled.add(id);
              renewable.push([entry, correction]);
            } else {
              shipTo = null;
              marketChanged.add(id);
            }
          }
        }
        const origins = record.origins.map((origin) => {
          const shipFrom = senders.get(origin.storageLocationId);
          return shipFrom === undefined ? origin : { ...origin, shipFrom };
        });
        return { ...entry, record: { ...record, shipTo, origins } };
      }),
      onHold,
      sendersRead: read !== null,
      correctionsRead: corrections !== null,
      corrections: corrections ?? new Map<string, ShipToCorrection>(),
      correctable: new Set(correctable),
      market,
      stamps,
      corrected,
      marketChanged,
      settled,
      lapsed: lapsed ?? new Set<string>(),
    };
    await Promise.all(renewable.map(([entry, correction]) => renew(access, entry, correction)));
    return result;
  }

  /**
   * Keeps a correction as long as the marketplace's latest read of the address it stands beside.
   * When the order is read again with the same address, that read is kept for its own 90 days, and
   * without this the correction would be deleted first and the order held for no reason the seller
   * can see. The correction's time moves to when that read was received, never later, so it is
   * never kept longer than the marketplace's own copy. An address the order's record holds is kept
   * with the record and has no such read. It is not asked about a read less than a day old, and a
   * time that cannot be read or moved is left: the correction is then deleted on time and the
   * seller chooses again.
   */
  async function renew(access: PickAccess, { record }: ChannelRecordEntry, correction: ShipToCorrection) {
    const { shipToKept, corrections } = deps;
    if (!shipToKept || !corrections || record.shipTo || !correction.shipTo) return;
    if (now().getTime() - Date.parse(correction.originalReceivedAt) < shipToRenewAfterMs) return;
    const kept = await shipToKept(access.accountId, {
      connectionId: record.connectionId,
      externalOrderReference: record.externalOrderReference,
    }).catch(() => null);
    if (!kept || Date.parse(kept.receivedAt) <= Date.parse(correction.originalReceivedAt)) return;
    if (shipToBasis(kept.shipTo) !== correction.basis && !sameShipTo(kept.shipTo, correction.shipTo)) return;
    await corrections
      .renew({
        sellerAccountId: access.accountId,
        recordId: record.channelFulfillmentRecordId,
        stamp: shipToCorrectionStamp(correction),
        originalReceivedAt: kept.receivedAt,
      })
      .catch(() => {});
  }

  /**
   * Where one ready order ships now and whether the seller may correct it. An address is only ever
   * corrected before its label is bought: an order with a label, or one being bought or not yet
   * known, is not correctable.
   */
  async function shipToOf(access: PickAccess, recordId: string) {
    const recorded = await deps.records(access, [recordId]);
    if (!recorded) return { error: "sources_unavailable" } as const;
    const entry = recorded[0];
    if (!entry) return { error: "selection_unavailable" } as const;
    const { record } = entry;
    const base = { recordId, externalOrderReference: record.externalOrderReference, providerKey: record.providerKey };
    if (!shipToCorrectable(record)) {
      const view: ChannelShipToView = {
        ...base,
        state: "marketplace",
        marketplace: null,
        revision: 0,
        basis: null,
        canCorrect: false,
        blocked: blocked(entry, record.label === "channel" ? "channel-label" : "channel-address"),
      };
      return { entry, view };
    }
    if (!deps.corrections) return { error: "sources_unavailable" } as const;
    const read = await addressed(deps.sources(), access, [entry]);
    if (!read.correctionsRead || !read.market.has(recordId)) return { error: "sources_unavailable" } as const;
    const market = read.market.get(recordId) ?? null;
    const correction = read.corrections.get(recordId);
    const settled = read.settled.has(recordId);
    const held = (await holding(access.accountId, [recordId])).get(recordId);
    const block: ShipToBlock | null =
      entry.labeled || held?.status === "effect-applied" ? "labeled" : held ? "busy" : market ? null : "on-hold";
    const view: ChannelShipToView = {
      ...base,
      state: read.lapsed.has(recordId)
        ? "correction-expired"
        : read.marketChanged.has(recordId)
          ? "marketplace-changed"
          : read.corrected.has(recordId)
            ? "corrected"
            : "marketplace",
      marketplace: market && printed(market),
      // A correction is shown only beside the address it corrects. The two are deleted by separate
      // sweeps, so once the marketplace gives none, the correction is not shown on its own. Nor is
      // one the marketplace's address has become: there is one address then, and it is shown once.
      ...(correction?.shipTo && market && !settled
        ? {
            correction: {
              shipTo: printed(correction.shipTo),
              correctedAt: correction.correctedAt,
              correctedByUserId: correction.correctedByUserId,
            },
          }
        : {}),
      revision: correction?.revision ?? 0,
      basis: market && shipToBasis(market),
      canCorrect: !block,
      ...(block ? { blocked: blocked(entry, block) } : {}),
    };
    return { entry, view, market, correction, settled };
  }

  /**
   * When Chase Sets received the marketplace address a correction would sit beside, which is when
   * that address's 90 days began. Null when the address kept now is not the one the seller was
   * shown. An address the order's own record holds is kept with the record, so its correction's
   * time runs from the correction.
   */
  async function received(
    access: PickAccess,
    entry: ChannelRecordEntry,
    market: NonNullable<ChannelFulfillmentRecordSnapshot["shipTo"]>,
  ) {
    const { record } = entry;
    if (record.shipTo) return now().toISOString();
    if (!deps.shipToKept) return "unavailable" as const;
    const kept = await deps
      .shipToKept(access.accountId, {
        connectionId: record.connectionId,
        externalOrderReference: record.externalOrderReference,
      })
      .catch(() => undefined);
    if (kept === undefined) return "unavailable" as const;
    return kept && shipToBasis(kept.shipTo) === shipToBasis(market) ? kept.receivedAt : null;
  }

  /**
   * The one label a package's orders get, or why not. A single order keeps the plan it arrived with
   * unless these rules change it; orders that share a package are planned from all their lines.
   */
  async function labelPlan(
    { plan: planner }: PostageSources,
    entries: readonly ChannelRecordEntry[],
    rules: PackageRules,
  ): Promise<PlannedLabel> {
    const single = entries.length === 1 ? entries[0]!.record : null;
    let record = single;
    if (single) {
      const recorded = channelLabelPlan(single);
      if ("excluded" in recorded || (!rules.preferences && rules.letterCards === undefined)) return recorded;
      const planned = await planner?.({ ...single, accountId: single.sellerAccountId }, rules).catch(() => null);
      record = planned ? { ...single, packagePlan: planned.packagePlan } : null;
    } else {
      const order = combinedOrder(entries.map((entry) => entry.record));
      if (!order || !planner) return { excluded: "package" };
      record = await planner(order, rules).catch(() => null);
    }
    if (!record) return "unavailable";
    const plan = channelLabelPlan(record);
    return "excluded" in plan ? plan : preferredService(plan, record.shippingOption, rules.preferences);
  }

  /**
   * The package planned as `planned`, sent with the service its seller chose. A letter is planned
   * again however many cards it holds, and a parcel is packed and weighed as one. Every carrier and
   * value rule still applies.
   */
  async function chosenPlan(
    sources: PostageSources,
    entries: readonly ChannelRecordEntry[],
    planned: ChannelLabelPlan,
    service: ChannelPostageService,
    preferences: ChannelShippingPreferences | undefined,
  ): Promise<PlannedLabel> {
    const mailpiece = service === "First" ? "letter" : "parcel";
    const plan =
      planned.mailpiece === mailpiece
        ? planned
        : await labelPlan(sources, entries, {
            preferences,
            letterCards: mailpiece === "letter" ? Number.MAX_SAFE_INTEGER : 0,
          });
    if (plan === "unavailable" || "excluded" in plan) return plan;
    if (plan.mailpiece !== mailpiece) return { excluded: "package" };
    const parcelReasons = plan.parcelReasons.filter((reason) => reason !== letterCardsReason);
    return { ...withService(plan, service), parcelReasons };
  }

  /** A confirmed package's label planned again exactly as it was reviewed, with its batch's preferences. */
  async function reviewedPlan(
    sources: PostageSources,
    pkg: FrozenBatchPackage,
    entries: readonly ChannelRecordEntry[],
    preferences: ChannelShippingPreferences | undefined,
    letterOunces: number,
  ): Promise<PlannedLabel> {
    let plan = await labelPlan(sources, entries, { preferences });
    if (pkg.chosen && plan !== "unavailable" && !("excluded" in plan))
      plan = await chosenPlan(sources, entries, plan, pkg.service, preferences);
    return plan === "unavailable" || "excluded" in plan ? plan : asWeighed(pkg, plan, letterOunces);
  }

  /**
   * The ship-from address a package's label was bought with, or null when it can no longer be told:
   * a slip never names a sender other than its label's. It is one its orders ship from now, or
   * arrived with, `recorded`, that matches the confirmation's own `sender`. Without one the package is
   * planned again exactly as its purchase plans it, and its sender printed only when everything the
   * label was reviewed with still matches.
   */
  async function labelSender(
    sources: PostageSources,
    pkg: FrozenBatchPackage,
    entries: readonly ChannelRecordEntry[],
    recorded: readonly ChannelRecordEntry[],
    preferences: ChannelShippingPreferences | undefined,
  ) {
    if (pkg.sender) {
      for (const { shipFrom } of [...entries, ...recorded].flatMap(({ record }) => record.origins))
        if (shipFrom && senderKey(pkg.recordId, printed(shipFrom)) === pkg.sender) return printed(shipFrom);
      return null;
    }
    const single = entries.length === 1 ? entries[0]! : null;
    const origins = recorded[0]!.record.origins;
    const asRecorded = single ? [[{ ...single, record: { ...single.record, origins } }]] : [];
    // A batch confirmed before its inputs were kept bought each single order as it was recorded.
    for (const members of pkg.inputs ? [entries, ...asRecorded] : asRecorded) {
      const planned = await reviewedPlan(sources, pkg, members, preferences, letterWeightLimit());
      if (planned === "unavailable" || "excluded" in planned) continue;
      const { request } = planned;
      if (pkg.inputs && shipmentInputs(request) !== pkg.inputs) continue;
      return printedSender(request.sender);
    }
    return null;
  }

  /**
   * This review's rates by shipment inputs: those it already got within `quoteFreshMs`, then new
   * quotes for the rest for as long as one request allows. What it gets is kept on the review before
   * it answers, so its next request continues where this one stopped and its confirmation buys at
   * exactly those rates without quoting them again. A rate the provider could not give is kept as
   * null, so it is not asked for again in this review.
   */
  async function rates(
    batch: string,
    access: PickAccess,
    context: EventStoreContext,
    wanted: ReadonlyMap<string, ChannelLabelPlan["request"]>,
    quote: NonNullable<PostageLabelProvider["quoteUspsLabel"]>,
  ) {
    const known = new Map<string, number | null>();
    const fresh = now().getTime() - quoteFreshMs;
    for (const event of await readCompleteStream(store, { streamId: reviewPrefix + batch })) {
      if (event.eventType !== quotedType || event.forAccountId !== access.accountId) continue;
      if (event.tenantId !== context.tenantId) continue;
      const payload = event.payload as Partial<{ quotedAt: string; quotes: readonly StoredQuote[] }>;
      if (!(Date.parse(String(payload.quotedAt)) >= fresh) || !Array.isArray(payload.quotes)) continue;
      for (const stored of payload.quotes) {
        const amount = stored?.amountCents;
        if (typeof stored?.key !== "string" || !wanted.has(stored.key)) continue;
        if (amount === null || (Number.isSafeInteger(amount) && amount >= 0)) known.set(stored.key, amount);
      }
    }
    const missing = [...wanted].filter(([key]) => !known.has(key));
    if (!missing.length) return known;
    // A rate is as old as the moment its request began.
    const quotedAt = now().toISOString();
    const deadline = now().getTime() + quoteBudgetMs;
    const got: StoredQuote[] = [];
    await mapLimit(
      missing,
      concurrency * 2,
      async ([key, request]) => {
        const rate = await quote(request).catch(() => null);
        const usable =
          rate?.postageCurrency === "USD" &&
          Number.isSafeInteger(rate.postageAmountCents) &&
          rate.postageAmountCents >= 0;
        got.push({ key, amountCents: usable ? rate.postageAmountCents : null });
      },
      () => now().getTime() > deadline,
    );
    const events = [];
    for (let start = 0; start < got.length; start += quotesPerEvent)
      events.push({ eventType: quotedType, payload: { quotedAt, quotes: got.slice(start, start + quotesPerEvent) } });
    // Rates not kept would be quoted again and could differ from what the seller is shown, so a
    // failure to keep them fails the review.
    if (events.length)
      await store.appendToStream({
        streamId: reviewPrefix + batch,
        expectedVersion: "any",
        wakeSourceContextName: "fulfillment",
        context,
        events,
      });
    for (const stored of got) known.set(stored.key, stored.amountCents);
    return known;
  }

  /** The selection last kept on this account's review, or null. */
  async function keptSelection(batch: string, access: PickAccess, context: EventStoreContext) {
    let kept: KeptSelection | null = null;
    for (const event of await readCompleteStream(store, { streamId: reviewPrefix + batch }))
      if (
        event.eventType === keptType &&
        event.forAccountId === access.accountId &&
        event.tenantId === context.tenantId
      )
        kept = event.payload as KeptSelection;
    return kept;
  }

  /** Keeps what a review was made of, unless it is already the last one kept. */
  async function keepSelection(
    batch: string,
    access: PickAccess,
    context: EventStoreContext,
    preview: PostagePreview,
    weights: Readonly<Record<string, number>>,
    services: Readonly<Record<string, ChannelPostageService>>,
    another?: Readonly<{ reason: AnotherLabelReason }>,
  ) {
    const position = new Map(preview.recordIds.map((id, index) => [id, index]));
    const payload: KeptSelection = {
      recordIds: preview.recordIds,
      separate: preview.separate.map((id) => position.get(id)!),
      weights: preview.recordIds.flatMap((id, index) => {
        const ounces = weights[id];
        return ounces === undefined ? [] : [[index, ounces] as const];
      }),
      services: preview.recordIds.flatMap((id, index) => {
        const service = services[id];
        return service === undefined ? [] : [[index, service] as const];
      }),
      ...(another && { another: { reason: another.reason } }),
    };
    const last = await keptSelection(batch, access, context);
    const same =
      last &&
      JSON.stringify([last.recordIds, last.separate, last.weights, last.services, last.another?.reason]) ===
        JSON.stringify([
          payload.recordIds,
          payload.separate,
          payload.weights,
          payload.services,
          payload.another?.reason,
        ]);
    if (same) return;
    await store.appendToStream({
      streamId: reviewPrefix + batch,
      expectedVersion: "any",
      wakeSourceContextName: "fulfillment",
      context,
      events: [{ eventType: keptType, payload }],
    });
  }

  /**
   * Reviews the selected orders as one batch under `attempt`. Rates come from `rates`; until every
   * package has one, the review says how many do and offers nothing to buy.
   *
   * With `another` it reviews one more label for the one order selected, which must have a label
   * already: that label is what the usual review refuses the order for. It is offered only while
   * every purchase for the order is settled, none of its labels is shared with other orders and
   * the carrier is not being asked to take one back. The review names the labels the order has
   * (`basis`), and a replacement names the one label it replaces, so it is offered only when the
   * order has exactly one.
   */
  async function review(
    access: PickAccess,
    context: EventStoreContext,
    recordIds: readonly string[],
    separate: readonly string[],
    weights: Readonly<Record<string, number>>,
    attempt: string,
    services: Readonly<Record<string, ChannelPostageService>>,
    another?: Readonly<{ reason: AnotherLabelReason }>,
  ) {
    const recorded = await deps.records(access, recordIds);
    if (!recorded) return { error: "sources_unavailable" } as const;
    if (recorded.length !== recordIds.length) return { error: "selection_unavailable" } as const;
    const provider = deps.provider;
    if (
      !provider?.quoteUspsLabel ||
      !provider.createUspsShipment ||
      !provider.buyUspsShipment ||
      !provider.retrieveUspsShipment
    )
      return { error: "rates_unavailable" } as const;
    const quote = provider.quoteUspsLabel.bind(provider);
    const sources = deps.sources();
    const { entries, onHold, sendersRead, correctionsRead, correctable, corrected, marketChanged, lapsed } =
      await addressed(sources, access, recorded);
    if (!sendersRead || !correctionsRead) return { error: "sources_unavailable" } as const;
    // Only a weight the seller entered is held to the limit here: a planned one was when it was planned.
    const letterOunces = Object.keys(weights).length ? await letterLimit(sources) : letterWeightLimit();
    if (letterOunces === null) return { error: "sources_unavailable" } as const;
    // Everything below plans with the preferences as they are now, and the review names them.
    const preferences = await deps.preferences?.(access.accountId);
    const byId = new Map(entries.map((entry) => [entry.record.channelFulfillmentRecordId, entry]));
    const ordered = recordIds.map((id) => byId.get(id)!);
    let intent: AnotherLabelIntent | undefined;
    let labelCount = 0;
    if (another) {
      const entry = ordered[0]!;
      const labels = await labelsOf(access.accountId, entry.record.channelFulfillmentRecordId);
      labelCount = labels.bought.length;
      const block: AnotherLabelBlock | null =
        entry.labeled || entry.dispatched
          ? "shipped"
          : !anotherReasonsFor(entry.record.providerKey).includes(another.reason)
            ? "ebay-second-box"
            : (labels.block ?? (another.reason === "replacement" && labelCount > 1 ? "several" : null));
      if (block) {
        const [reason, usualAction] = anotherBlockText[block];
        // An order that is offered no second box is never told to buy this label as one.
        const nextAction =
          block === "several" && !anotherReasonsFor(entry.record.providerKey).includes("second-box")
            ? "fulfillment.features.channelFulfillment.postage.anotherSeveralVoidAction"
            : usualAction;
        const unavailable: PostagePreview = {
          attempt,
          digest: postageDigest([], `another-${block}`),
          recordIds: [...recordIds],
          packages: [],
          excluded: [],
          packageCount: 0,
          totalCents: 0,
          currency: "USD",
          byService: [],
          funding: { kind: (await funding.source(access.accountId)).kind },
          canBuy: false,
          blocker: {
            code: "another-unavailable",
            reason: t(reason, words(entry.record)),
            nextAction: t(nextAction, words(entry.record)),
          },
          combinedPackageCount: 0,
          combinedOrderCount: 0,
          separate: [],
          another: { reason: another.reason, labelCount, notes: [] },
        };
        return { preview: unavailable, frozen: [], covered: 0, another: undefined };
      }
      intent = {
        reason: another.reason,
        basis: labels.basis,
        ...(another.reason === "replacement" ? { replaces: labels.bought[0]!.operation_id } : {}),
      };
    }
    // Another label is bought beside the label the usual review refuses the order for.
    const held = intent ? new Map<string, PostageOperationAuthority>() : await holding(access.accountId, recordIds);
    const excluded: PostageExclusion[] = [];
    const candidates: { entry: ChannelRecordEntry; plan: ChannelLabelPlan }[] = [];
    const plans = new Map<ChannelRecordEntry, PlannedLabel>();
    await mapLimit(ordered, concurrency * 2, async (entry) => {
      if (!entry.labeled && !held.has(entry.record.channelFulfillmentRecordId))
        plans.set(entry, await labelPlan(sources, [entry], { preferences }));
    });
    for (const entry of ordered) {
      const operation = held.get(entry.record.channelFulfillmentRecordId);
      const plan = plans.get(entry);
      if (entry.labeled || operation?.status === "effect-applied") excluded.push(exclusion(entry, "labeled"));
      else if (operation || !plan) excluded.push(exclusion(entry, "busy"));
      // The seller's preferences could not be applied: nothing is reviewed as if they had none.
      else if (plan === "unavailable") return { error: "sources_unavailable" } as const;
      else {
        const id = entry.record.channelFulfillmentRecordId;
        if (onHold.has(id)) excluded.push(exclusion(entry, "on-hold"));
        // The seller corrected this address and the marketplace has since given another: no label
        // is offered to either until they choose.
        // An address cannot be chosen while the order has a label, so another label says what
        // the seller can do instead: give the label up first.
        else if (marketChanged.has(id))
          excluded.push(intent ? addressHeld(entry, "address-changed") : exclusion(entry, "address-changed", true));
        // The seller's correction was deleted when its time ran out. The marketplace's address is
        // not used in its place: no label is offered until they choose again.
        else if (lapsed.has(id))
          excluded.push(intent ? addressHeld(entry, "address-expired") : exclusion(entry, "address-expired", true));
        else if ("excluded" in plan) excluded.push(exclusion(entry, plan.excluded));
        else candidates.push({ entry, plan });
      }
    }
    // Orders going to the same place on the same connection share a package unless the seller
    // chose to ship one of them on its own, which ships every order of that package on its own.
    // A group that cannot be planned as one package ships separately too.
    const apart = new Set(separate);
    const groups = new Map<string, typeof candidates>();
    for (const candidate of candidates) {
      const id = candidate.entry.record.channelFulfillmentRecordId;
      // An order whose value is not verified never combines: its package's value could not be known.
      const key =
        sources.plan && verifiedUsdCents(candidate.entry.record) !== null
          ? combineKey(candidate.entry, candidate.plan)
          : id;
      groups.set(key, [...(groups.get(key) ?? []), candidate]);
    }
    type Unit = { members: ChannelRecordEntry[]; plan: ChannelLabelPlan; weighed?: true; chosen?: true };
    const units: Unit[] = [];
    for (const group of groups.values()) {
      const split = group.some(({ entry }) => apart.has(entry.record.channelFulfillmentRecordId));
      // The choice is kept for every order of the group, so any of them reviewed again, such as
      // those not bought, still ships on its own.
      if (split) for (const { entry } of group) apart.add(entry.record.channelFulfillmentRecordId);
      const members = group.map(({ entry }) => entry);
      const shared = group.length > 1 && !split ? await labelPlan(sources, members, { preferences }) : "unavailable";
      if (shared !== "unavailable" && !("excluded" in shared)) units.push({ members, plan: shared });
      else for (const { entry, plan } of group) units.push({ members: [entry], plan });
    }
    // A package the seller weighed is bought at what the scale read, named by its first order. A
    // weight sent for an order that no longer leads a package is not used. A service the seller chose
    // is used the same way, and only when the package can be sent with it. One not used is said so.
    type Offer = Pick<PostagePackageView, "serviceChoices" | "plannedService"> & { unused: readonly string[] };
    const offers = new Map<Unit, Offer>();
    let unplanned = false;
    await mapLimit(units, concurrency * 2, async (unit) => {
      const { channelFulfillmentRecordId: lead, shippingOption } = unit.members[0]!.record;
      const ounces = weights[lead];
      const weigh = (plan: ChannelLabelPlan) => (ounces === undefined ? plan : weighedPlan(plan, ounces, letterOunces));
      const planned = unit.plan;
      const choices = serviceChoices(planned, shippingOption, letterOunces, ounces);
      const plannedService = weigh(planned).service;
      const service = services[lead];
      if (service && service !== plannedService && choices.includes(service)) {
        const chosen = await chosenPlan(sources, unit.members, planned, service, preferences);
        if (chosen === "unavailable") return void (unplanned = true);
        if (!("excluded" in chosen)) {
          unit.plan = chosen;
          unit.chosen = true;
        }
      }
      unit.plan = weigh(unit.plan);
      // A box more is bought without knowing which cards are in it, so it buys no insurance.
      if (intent?.reason === "second-box") unit.plan = withoutInsurance(unit.plan);
      if (ounces !== undefined) unit.weighed = true;
      const unused = unit.members
        .map(({ record }) => record)
        .filter(({ channelFulfillmentRecordId: id }) => services[id] && services[id] !== unit.plan.service)
        .map(({ externalOrderReference: order }) =>
          t("fulfillment.features.channelFulfillment.postage.noteServiceUnused", { order }),
        );
      offers.set(unit, { serviceChoices: choices, plannedService, unused });
    });
    if (unplanned) return { error: "sources_unavailable" } as const;
    // A package keeps its place in the seller's selection: the position of its first order.
    const position = new Map(recordIds.map((id, index) => [id, index]));
    const at = (unit: (typeof units)[number]) => position.get(unit.members[0]!.record.channelFulfillmentRecordId)!;
    units.sort((left, right) => at(left) - at(right));
    const source = await funding.source(access.accountId);
    // A live label is real money, so it is sold only where that is turned on and only from the
    // seller's wallet. Quoting creates a provider shipment, so otherwise the provider is not asked
    // and the review only says why it cannot buy.
    const live = provider.providerMode !== "test";
    const refused = !live ? null : !provider.liveShipments ? "test-only" : source.kind !== "wallet" ? "funding" : null;
    const keys = units.map(({ plan }) => shipmentInputs(plan.request));
    const known = refused
      ? new Map<string, number | null>()
      : await rates(
          postageBatchId(access.accountId, attempt),
          access,
          context,
          new Map(units.map(({ plan }, index) => [keys[index]!, plan.request])),
          quote,
        );
    const quotedCount = keys.filter((key) => known.has(key)).length;
    if (!refused && quotedCount < units.length) {
      const quoting: PostagePreview = {
        attempt,
        digest: postageDigest([], "quoting"),
        recordIds: [...recordIds],
        packages: [],
        excluded,
        packageCount: 0,
        totalCents: 0,
        currency: "USD",
        byService: [],
        funding: { kind: source.kind },
        canBuy: false,
        combinedPackageCount: 0,
        combinedOrderCount: 0,
        separate: recordIds.filter((id) => apart.has(id)),
        quoting: { quotedCount, packageCount: units.length },
        ...(intent ? { another: { reason: intent.reason, labelCount, notes: [] } } : {}),
        ...(preferences ? { preferences } : {}),
      };
      return { preview: quoting, frozen: [], covered: 0, preferences, another: intent };
    }
    const frozen: FrozenBatchPackage[] = [];
    const offered: Offer[] = [];
    if (!refused)
      units.forEach((unit, index) => {
        const { members, plan, weighed, chosen } = unit;
        const amountCents = known.get(keys[index]!);
        const lead = members[0]!;
        if (amountCents === null || amountCents === undefined)
          return void excluded.push(
            ...members.map((entry) =>
              exclusion(entry, "rate", !intent && correctable.has(entry.record.channelFulfillmentRecordId)),
            ),
          );
        offered.push(offers.get(unit)!);
        frozen.push({
          recordId: lead.record.channelFulfillmentRecordId,
          externalOrderReference: lead.record.externalOrderReference,
          tenantId: lead.tenantId,
          version: lead.version,
          mailpiece: plan.mailpiece,
          service: plan.service,
          amountCents,
          currency: "USD",
          parcelReasons: plan.parcelReasons,
          signature: plan.signature,
          orders: members.map((entry) => ({
            recordId: entry.record.channelFulfillmentRecordId,
            externalOrderReference: entry.record.externalOrderReference,
            version: entry.version,
          })),
          inputs: keys[index]!,
          weightOunces: plan.request.package.weightOunces,
          ...(weighed ? { weighed } : {}),
          ...(intent
            ? {
                packageId: anotherPackageId(
                  postageBatchId(access.accountId, attempt),
                  lead.record.channelFulfillmentRecordId,
                ),
              }
            : {}),
          ...(chosen ? { chosen } : {}),
          ...(members.length > 1 || preferences || weighed || chosen || intent
            ? { sender: senderKey(lead.record.channelFulfillmentRecordId, printedSender(plan.request.sender)) }
            : {}),
        });
      });
    const combined = frozen.filter((pkg) => pkg.orders.length > 1);
    const totalCents = frozen.reduce((sum, pkg) => sum + pkg.amountCents, 0);
    const byService = new Map<
      ChannelPostageService,
      { service: ChannelPostageService; count: number; totalCents: number }
    >();
    for (const pkg of frozen) {
      const line = byService.get(pkg.service) ?? { service: pkg.service, count: 0, totalCents: 0 };
      line.count++;
      line.totalCents += pkg.amountCents;
      byService.set(pkg.service, line);
    }
    let covered = 0;
    let coveredCents = 0;
    if (source.kind === "wallet") {
      let left = source.availableCents;
      for (const pkg of frozen) {
        if (pkg.amountCents > left) break;
        left -= pkg.amountCents;
        covered++;
        coveredCents += pkg.amountCents;
      }
    }
    // The confirmation pays for exactly this prefix of the packages, in their order.
    const coveredCount = source.kind === "wallet" ? covered : frozen.length;
    const blocker =
      refused === "test-only"
        ? {
            code: "test-only" as const,
            reason: t("fulfillment.features.channelFulfillment.postage.liveUnavailable"),
            nextAction: t("fulfillment.features.channelFulfillment.postage.liveUnavailableAction"),
          }
        : refused === "funding" || source.kind === "unavailable"
          ? {
              code: "funding-unavailable" as const,
              reason: t("fulfillment.features.channelFulfillment.postage.fundingUnavailable"),
              nextAction: t("fulfillment.features.channelFulfillment.postage.fundingUnavailableAction"),
            }
          : !frozen.length
            ? {
                code: "nothing" as const,
                reason: t("fulfillment.features.channelFulfillment.postage.nothing"),
                nextAction: t("fulfillment.features.channelFulfillment.postage.nothingAction"),
              }
            : undefined;
    const preview: PostagePreview = {
      attempt,
      digest: postageDigest(
        frozen,
        source.kind,
        frozen.slice(0, coveredCount).map((pkg) => pkg.recordId),
        preferences,
        intent,
      ),
      recordIds: [...recordIds],
      // Which orders ship to a corrected address, and which can be corrected, is told with the
      // review only: a confirmation keeps neither.
      packages: frozen.map((pkg, index) => {
        const { unused, ...offer } = offered[index]!;
        const shown = view(pkg);
        return {
          ...shown,
          ...offer,
          notes: [...unused, ...shown.notes],
          orders: shown.orders.map((order) => ({
            ...order,
            ...(corrected.has(order.recordId) ? { addressCorrected: true as const } : {}),
            ...(!intent && correctable.has(order.recordId) ? { canCorrectAddress: true as const } : {}),
          })),
        };
      }),
      excluded,
      packageCount: frozen.length,
      totalCents,
      currency: "USD",
      byService: [...byService.values()],
      funding:
        source.kind === "wallet"
          ? {
              kind: "wallet",
              availableCents: source.availableCents,
              balanceAfterCents: source.availableCents - totalCents,
              ...(covered < frozen.length
                ? {
                    coversCount: covered,
                    coversCents: coveredCents,
                    shortfallCents: totalCents - source.availableCents,
                  }
                : {}),
            }
          : { kind: source.kind },
      canBuy: !blocker && covered + (source.kind === "wallet" ? 0 : frozen.length) > 0,
      ...(blocker ? { blocker } : {}),
      combinedPackageCount: combined.length,
      combinedOrderCount: combined.reduce((sum, pkg) => sum + pkg.orders.length, 0),
      separate: recordIds.filter((id) => apart.has(id)),
      ...(intent
        ? {
            another: {
              reason: intent.reason,
              labelCount,
              notes: frozen[0] ? anotherNotes(ordered[0]!.record, intent.reason, frozen[0].mailpiece, labelCount) : [],
            },
          }
        : {}),
      ...(preferences ? { preferences } : {}),
    };
    return { preview, frozen, covered: coveredCount, preferences, another: intent };
  }

  /** The event that confirmed a batch, which says who confirmed it and where, and how to read it whole. */
  async function readConfirmation(batch: string) {
    const history = await readCompleteStream(store, { streamId: batchPrefix + batch });
    const confirmed = history.find((event) => confirmationTypes.includes(event.eventType));
    if (!confirmed) return null;
    const parts = history
      .filter((event) => event.eventType === confirmedPartType)
      .map((event) => event.payload as ConfirmationPart);
    const whole = (): ConfirmedBatch => ({
      ...normalizedBatch(
        joinedConfirmation(
          confirmed.payload as StoredConfirmation,
          confirmed.eventType === confirmedInPartsType,
          parts,
        ),
      ),
      confirmedAt: confirmed.occurredAt,
    });
    return { confirmed, whole };
  }

  async function readBatch(batch: string, access: PickAccess, context: EventStoreContext) {
    const confirmation = await readConfirmation(batch);
    if (!confirmation) return null;
    const { confirmed } = confirmation;
    // Only the seller who confirmed a batch, in the tenant they confirmed it in, can read or continue it.
    if (confirmed.forAccountId !== access.accountId || confirmed.tenantId !== context.tenantId)
      return "foreign" as const;
    const frozen = confirmation.whole();
    // A caller's location scope is checked on every read: each of the batch's orders must still be
    // theirs to see before any label link is shown or any purchase continues.
    const visible = await deps.visible(access, frozen.recordIds);
    if (frozen.recordIds.some((id) => !visible.has(id))) return "foreign" as const;
    return frozen;
  }

  /**
   * Whether a confirmation of another label is too old to start its purchase: as old as a review's
   * rate may get. A seller who comes back later sees the price again before anything is bought.
   */
  function tooOldToStart(batch: ConfirmedBatch) {
    return Boolean(batch.another) && now().getTime() - new Date(batch.confirmedAt).getTime() > quoteFreshMs;
  }

  /**
   * Reviews a confirmation once more and records its batch, so its purchases can start. Returns why
   * not when it cannot be bought as it was shown.
   */
  async function confirmBatch(
    batch: string,
    access: PickAccess,
    context: EventStoreContext,
    input: PostageConfirmation,
  ) {
    // The confirmation buys at the rates its review got. Any older than they stand are quoted
    // again, and any change, or a review still getting rates, is shown before anything is bought.
    const fresh = await review(
      access,
      context,
      input.recordIds,
      input.separate ?? [],
      input.weights ?? {},
      input.attempt,
      input.services ?? {},
      input.another,
    );
    if ("error" in fresh) return fresh;
    if (fresh.preview.quoting || fresh.preview.digest !== input.digest)
      return { error: "rates_changed", preview: fresh.preview } as const;
    if (!fresh.preview.canBuy) return { error: "cannot_buy", preview: fresh.preview } as const;
    const payload: FrozenBatch = {
      batch,
      attempt: input.attempt,
      digest: input.digest,
      recordIds: [...input.recordIds],
      separate: fresh.preview.separate,
      totalCents: fresh.preview.totalCents,
      currency: fresh.preview.currency,
      packages: fresh.frozen,
      covered: fresh.covered,
      ...(fresh.another ? { another: fresh.another } : {}),
      ...(fresh.preferences ? { preferences: fresh.preferences } : {}),
    };
    // One append records every part, so a confirmation is either whole or not there.
    const events = confirmationEvents(payload);
    if (!events) return { error: "too_many" } as const;
    try {
      await store.appendToStream({
        streamId: batchPrefix + batch,
        expectedVersion: "no_stream",
        wakeSourceContextName: "fulfillment",
        context,
        // Another label's purchase may only start for so long after this.
        events: fresh.another
          ? events.map((event) => ({ ...event, occurredAt: now().toISOString() as IsoUtcTimestamp }))
          : events,
      });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "concurrency_conflict")) throw error;
    }
    return null;
  }

  async function ledger(batch: FrozenBatch, sellerAccountId: string) {
    const found = new Map<string, PostageOperationAuthority>();
    for (const tenantId of new Set(batch.packages.map((pkg) => pkg.tenantId))) {
      const digests = new Map(
        batch.packages
          .filter((pkg) => pkg.tenantId === tenantId)
          .map((pkg) => [packageKeyDigest(batch.batch, pkg.recordId), pkg.recordId]),
      );
      for (const operation of await operations.byDigests({
        tenantId,
        sellerAccountId,
        keyDigests: [...digests.keys()],
      })) {
        const recordId = digests.get(operation.key_digest);
        if (recordId && operation.subject_id === recordId) found.set(recordId, operation);
      }
    }
    return found;
  }

  /** How the void of each of these packages' labels stands, for those the seller asked to void. */
  async function voids(sellerAccountId: string, purchases: ReadonlyMap<string, PostageOperationAuthority>) {
    const found = new Map<string, LabelVoid>();
    const byTenant = new Map<string, Map<string, readonly [string, PostageOperationAuthority]>>();
    for (const [recordId, purchase] of purchases) {
      if (purchase.status !== "effect-applied" && purchase.closed_reason !== "label-voided") continue;
      const digests = byTenant.get(purchase.tenant_id) ?? new Map();
      digests.set(channelLabelVoidDigest(purchase.operation_id), [recordId, purchase]);
      byTenant.set(purchase.tenant_id, digests);
    }
    for (const [tenantId, digests] of byTenant)
      for (const operation of await operations.byDigests({
        tenantId,
        sellerAccountId,
        keyDigests: [...digests.keys()],
      })) {
        const [recordId, purchase] = digests.get(operation.key_digest) ?? [];
        if (!recordId || !purchase) continue;
        const stands = labelVoid(purchase, operation);
        // A test label's refusal says nothing: it never ships, and asking again gives it up.
        if (stands !== "refused" || purchase.provider_mode === "production") found.set(recordId, stands);
      }
    return found;
  }

  /** Whether this provider, in this mode, sold the label and can ask its carrier to take it back. */
  function refunds(operation: PostageOperationAuthority) {
    const provider = deps.provider;
    return (
      Boolean(provider?.refundUspsShipment) &&
      operation.provider_name === provider!.providerName &&
      operation.provider_mode === provider!.providerMode
    );
  }

  /**
   * Takes one void as far as the carrier's answer allows. Until the carrier has the request the label
   * is still bought. Once it does, the label is given up, and a real one's postage goes back to the
   * wallet when the carrier has refunded it. A refused label is given up only if the seller agreed to
   * lose its postage, or it was a test. Each step is recorded before the next, so repeating this never
   * asks for or returns the money twice.
   */
  async function settleVoid(operation: PostageOperationAuthority) {
    if (!refunds(operation)) return;
    let claim =
      operation.status === "reserved"
        ? await operations.claimReserved(operation)
        : operation.status === "provider-succeeded"
          ? await operations.claimFinalization(operation)
          : null;
    if (!claim) return;
    const request = claim.request_json as ChannelLabelVoidRequest;
    try {
      const refund = await deps.provider!.refundUspsShipment!({ providerShipmentId: request.providerShipmentId });
      const completedAt = now().toISOString();
      if (refund.status === "rejected") {
        if (claim.status === "reserved" && givesUpRefusedLabel(claim.provider_mode, request)) {
          await operations.recordVoided({ claim, refused: true, providerResult: refund, now: completedAt });
          return;
        }
        await operations.transition({
          claim,
          from: claim.status,
          to: "failed-safe",
          providerInvoked: true,
          providerResult: refund,
          closedReason: "provider-refund-rejected",
          completedAt,
        });
        return;
      }
      if (claim.status === "reserved") {
        const recorded = await operations.recordVoided({ claim, providerResult: refund, now: completedAt });
        // The claim lapsed while the carrier answered: the next try reads the same answer.
        if (!recorded) return;
        claim = recorded;
      }
      if (claim.provider_mode === "production") {
        if (refund.status !== "refunded") return await operations.release(claim);
        await funding.refund({
          context: {
            tenantId: request.requestedBy.tenantId,
            audit: { performedByUserId: request.requestedBy.userId, forAccountId: claim.seller_account_id },
          } as EventStoreContext,
          sellerAccountId: claim.seller_account_id,
          operationId: request.purchaseOperationId,
          orderReferences: request.orderReferences,
        });
      }
      await operations.transition({
        claim,
        from: "provider-succeeded",
        to: "effect-applied",
        providerResult: refund,
        completedAt,
      });
    } catch (error) {
      await operations.release(claim).catch(() => {});
      throw error;
    }
  }

  function hold(buyer: Payer, operationId: string, pkg: FrozenBatchPackage): LabelFundingHold {
    return {
      context: buyer.context,
      sellerAccountId: buyer.accountId,
      operationId,
      recordId: pkg.recordId,
      orderReferences: pkg.orders.map((order) => order.externalOrderReference),
      amountCents: pkg.amountCents,
      currency: pkg.currency,
    };
  }

  /**
   * Charges a bought label's hold and closes its purchase. A label stays on the purchase ledger,
   * with the mode it was bought in, and the batch, never on the order's record, so a test label
   * never stands in for a real one. It answers whether the charge found no hold left to end, and
   * whether this request closed the purchase: a claim that lapsed first leaves that to the next one.
   */
  async function finalize(
    claim: ClaimedPostageOperation | PostageOperationAuthority,
    label: BoughtPostageLabel,
    pkg: FrozenBatchPackage,
    access: Payer,
  ) {
    const unheld = (await funding.settle(hold(access, claim.operation_id, pkg), label)) === "unheld";
    const closed = await operations.transition({
      claim: claim as ClaimedPostageOperation,
      from: "provider-succeeded",
      to: "effect-applied",
      completedAt: label.purchasedAt,
    });
    return { unheld, closed: closed !== null };
  }

  async function finishBought(operation: PostageOperationAuthority, pkg: FrozenBatchPackage, access: Buyer) {
    const claim = await operations.claimFinalization(operation);
    if (!claim || !claim.provider_result_json) return;
    await finalize(claim, claim.provider_result_json as BoughtPostageLabel, pkg, access);
  }

  async function recordBought(
    claim: ClaimedPostageOperation,
    from: "invoking" | "ambiguous",
    label: BoughtPostageLabel,
    pkg: FrozenBatchPackage,
    access: Payer,
  ) {
    const succeeded = await operations.transition({
      claim,
      from,
      to: "provider-succeeded",
      providerInvoked: true,
      providerShipmentId: label.providerShipmentId,
      providerLabelId: label.providerLabelId,
      // A letter's barcode is not tracking and is never kept as if it were.
      trackingIdentifier: pkg.mailpiece === "parcel" ? label.trackingIdentifier : null,
      providerResult: label,
    });
    return succeeded ? finalize(succeeded, label, pkg, access) : null;
  }

  /**
   * The package's label as its orders stand now, or why it cannot be bought as reviewed. Any change
   * to an order since the seller confirmed voids that confirmation for its package: a corrected
   * address too, since the label is bought only with the addresses reviewed. `stamps` names the
   * correction each order was read with, for the purchase to check again once it holds the orders.
   */
  async function current(
    sources: PostageSources,
    batch: FrozenBatch,
    pkg: FrozenBatchPackage,
    ready: readonly ChannelRecordEntry[],
    access: PickAccess,
  ) {
    const byId = new Map(ready.map((entry) => [entry.record.channelFulfillmentRecordId, entry]));
    const recorded = pkg.orders.map((order) => byId.get(order.recordId));
    if (recorded.some((entry) => !entry || entry.labeled)) return "order-unavailable" as const;
    if (recorded.some((entry, index) => entry!.version !== pkg.orders[index]!.version)) return "order-changed" as const;
    const { entries, onHold, sendersRead, correctionsRead, marketChanged, lapsed, stamps } = await addressed(
      sources,
      access,
      recorded as ChannelRecordEntry[],
    );
    if (onHold.size) return "order-unavailable" as const;
    if (!sendersRead || !correctionsRead) return "unavailable" as const;
    // The marketplace's address changed under the seller's correction, or the correction was deleted
    // when its time ran out: the seller has not chosen the address that would be used now.
    if (marketChanged.size || lapsed.size) return "order-changed" as const;
    if (entries.some(({ record }) => !record.shipTo)) return "unavailable" as const;
    // The package has one address, so it is only right while every order in it still ships there.
    if (new Set(entries.map(({ record }) => addressKey(record))).size > 1) return "order-changed" as const;
    // Planned with the preferences and service confirmed, not what the seller has saved since.
    const letterOunces = pkg.weighed ? await letterLimit(sources) : letterWeightLimit();
    if (letterOunces === null) return "unavailable" as const;
    const planned = await reviewedPlan(sources, pkg, entries, batch.preferences, letterOunces);
    if (planned === "unavailable") return planned;
    if ("excluded" in planned) return "order-changed" as const;
    // A box more was reviewed with no insurance, and is bought with none.
    const plan = batch.another?.reason === "second-box" ? withoutInsurance(planned) : planned;
    if (plan.service !== pkg.service) return "order-changed" as const;
    // The label is bought only with exactly the addresses, parcel and service reviewed. A change
    // that does not move an order's version, such as a new ship-from address, still voids it.
    if (!pkg.inputs || shipmentInputs(plan.request) !== pkg.inputs) return "order-changed" as const;
    return { plan, stamps };
  }

  /**
   * Closes a purchase that bought nothing, returning its money first, and only while this request
   * still holds the purchase. The reason is recorded before that: from then on any request only
   * finishes closing it, so a label is never bought on money being returned, however long the wallet
   * takes to answer. It answers whether this request closed it.
   */
  async function closeUnbought(
    claim: ClaimedPostageOperation,
    pkg: FrozenBatchPackage,
    access: Payer,
    closedReason: string,
    from: "reserved" | "invoking" | "ambiguous" = "reserved",
  ) {
    // A label the carrier sold was asked for, whatever becomes of it, so its purchase goes on saying so.
    const nothingSold = closedReason === soldUninsured ? {} : { providerInvoked: false };
    if (!(await operations.transition({ claim, from, to: "reserved", ...nothingSold, closedReason }))) return false;
    try {
      await funding.release(hold(access, claim.operation_id, pkg));
    } catch {
      await operations.release(claim).catch(() => {});
      return false;
    }
    const closed = await operations.transition({
      claim,
      from: "reserved",
      to: "failed-safe",
      closedReason,
      completedAt: now().toISOString(),
    });
    return closed !== null;
  }

  /**
   * Closes a purchase whose label came without the insurance asked for. The seller is charged
   * nothing and never gets the label: it goes back to the carrier, and the platform bears a refund
   * the carrier refuses. The label's void is recorded with the reason the purchase closes for, before
   * the hold goes back, so wherever this stops the sweeps finish both. It answers whether this
   * request closed the purchase: a claim that lapsed first changes nothing and leaves it to be checked.
   */
  async function giveBackUninsured(
    claim: ClaimedPostageOperation,
    from: "invoking" | "ambiguous",
    { uninsured }: UninsuredLabel,
    pkg: FrozenBatchPackage,
    payer: Payer,
  ) {
    const { providerShipmentId, providerLabelId } = uninsured;
    const voided = await operations.giveBackUncharged({
      claim,
      from,
      providerLabelId,
      closedReason: soldUninsured,
      request: {
        batch: (claim.request_json as StoredRequest).batch,
        purchaseOperationId: claim.operation_id,
        providerShipmentId,
        // The package's other orders are let go when its purchase closes, as when nothing was bought.
        recordIds: [pkg.recordId],
        orderReferences: pkg.orders.map((order) => order.externalOrderReference),
        requestedBy: { tenantId: payer.context.tenantId, userId: payer.context.audit.performedByUserId },
      },
      now: now().toISOString(),
    });
    if (!voided) return false;
    // The platform bears a refund the carrier refuses, so an operator must see when this keeps happening.
    console.warn("A label was sold without the insurance asked for.", {
      recordId: pkg.recordId,
      operationId: claim.operation_id,
      providerShipmentId,
    });
    const closed = await closeUnbought(claim, pkg, payer, soldUninsured);
    // While the carrier cannot be asked the void stays open, and its sweep asks.
    await settleVoid(voided).catch(() => {});
    return closed;
  }

  /**
   * Closes a purchase that is recorded and not started. The claim is what a purchase starts with
   * too, so of a purchase and its closing only one ever goes on.
   */
  async function closeUnstarted(
    operation: PostageOperationAuthority,
    pkg: FrozenBatchPackage,
    access: Payer,
    closedReason: "review-expired" | "seller-dropped",
  ) {
    const claim = await operations.claimReserved(operation);
    if (claim) await closeUnbought(claim, pkg, access, claim.closed_reason ?? closedReason);
  }

  /** Finishes closing a purchase that began to close. It needs nothing about the orders now. */
  async function finishClosing(operation: PostageOperationAuthority, pkg: FrozenBatchPackage, access: Buyer) {
    const claim = await operations.claimReserved(operation);
    if (claim?.closed_reason) await closeUnbought(claim, pkg, access, claim.closed_reason);
  }

  /**
   * Records another label's purchase, before it buys or is dropped, or finds the one recorded. It
   * holds the target of the labels its review showed: of every intent made while the order has
   * those same labels, one buys and the rest are refused. Its hash names the confirmed intent and
   * not the plan, so buying it and dropping it are always the same purchase.
   */
  function reserveAnother(
    batch: FrozenBatch,
    another: AnotherLabelIntent,
    pkg: FrozenBatchPackage,
    sellerAccountId: string,
    provider: Pick<PostageLabelProvider, "providerName" | "providerMode">,
    request: StoredRequest | Readonly<{ batch: string; subjectId: string; another: AnotherLabelReason }>,
  ) {
    return operations.reserve({
      tenantId: pkg.tenantId,
      sellerAccountId,
      subjectKind: "channel-fulfillment-record",
      subjectId: pkg.recordId,
      keyDigest: packageKeyDigest(batch.batch, pkg.recordId),
      requestHash: createHash("sha256")
        .update(
          JSON.stringify([
            "channel-another-label/v1",
            batch.batch,
            pkg.recordId,
            another.reason,
            another.basis,
            another.replaces ?? null,
            pkg.inputs ?? null,
          ]),
        )
        .digest("hex"),
      targetKey: anotherPurchaseTarget(pkg.recordId, provider.providerMode, another.basis),
      operationKind: "purchase-usps-label",
      providerName: provider.providerName,
      providerMode: provider.providerMode,
      request,
      now: now().toISOString(),
    });
  }

  async function buyOne(
    sources: PostageSources,
    batch: ConfirmedBatch,
    pkg: FrozenBatchPackage,
    ready: readonly ChannelRecordEntry[],
    existing: PostageOperationAuthority | undefined,
    access: Buyer,
    halted: () => boolean,
  ) {
    if (existing?.status === "provider-succeeded") return finishBought(existing, pkg, access);
    if (existing && existing.status !== "reserved") return;
    const another = batch.another;
    // Once the batch halts, nothing new starts: no reservation, no shipment and no buy. The halt is
    // checked again after every wait below, because another worker may have halted it meanwhile.
    if (halted()) return;
    const provider = deps.provider!;
    const found = await current(sources, batch, pkg, ready, access);
    // A package that cannot be planned or addressed right now keeps waiting; nothing is reserved.
    if (found === "unavailable" || halted()) return;
    const usable = typeof found === "object" ? found.plan : null;
    let operation = existing;
    if (!operation) {
      const unplanned = { batch: batch.batch, subjectId: pkg.recordId };
      const planned = usable && storedRequest(batch.batch, pkg, usable, another);
      const stored = planned ?? unplanned;
      // Any failure to record the reservation throws and stops the whole batch: see work().
      const reservation = another
        ? await reserveAnother(
            batch,
            another,
            pkg,
            access.accountId,
            provider,
            planned ?? { ...unplanned, another: another.reason },
          )
        : await operations.reserve({
            tenantId: pkg.tenantId,
            sellerAccountId: access.accountId,
            subjectKind: "channel-fulfillment-record",
            subjectId: pkg.recordId,
            keyDigest: packageKeyDigest(batch.batch, pkg.recordId),
            requestHash: createHash("sha256").update(JSON.stringify(stored)).digest("hex"),
            targetKey: purchaseTarget(pkg.recordId, provider.providerMode),
            operationKind: "purchase-usps-label",
            providerName: provider.providerName,
            providerMode: provider.providerMode,
            request: stored,
            now: now().toISOString(),
          });
      if (reservation.targetConflict) return;
      operation = reservation.operation;
      if (operation.status === "provider-succeeded") return finishBought(operation, pkg, access);
      if (operation.status !== "reserved") return;
      if (halted()) return;
    }
    const claim = await operations.claimReserved(operation);
    if (!claim) return;
    // A halted batch hands the purchase back untouched, still reserved, for a later request. Any
    // funding hold stays with the purchase: holds are keyed by it, so the next request reuses it.
    const yieldClaim = () => operations.release(claim).catch(() => {});
    if (halted()) return yieldClaim();
    const funds = hold(access, claim.operation_id, pkg);
    const close = (closedReason: string) => closeUnbought(claim, pkg, access, closedReason);
    if (claim.closed_reason) return close(claim.closed_reason);
    // Asked again now that this request holds the purchase: a drop that came after the confirmation
    // grew too old found nothing to drop, and told the seller that nothing was bought.
    if (tooOldToStart(batch)) return close("review-expired");
    if (typeof found !== "object" || !usable) return close(found as "order-unavailable" | "order-changed");
    // A purchase recorded without what it buys, as by a drop that stopped there, is never bought.
    if (another && !(claim.request_json as Partial<StoredRequest> | null)?.package) return close("order-changed");
    // Every other order in the package is fenced before anything is bought: while the package's
    // purchase holds, no other label can be bought for any of its orders, here or in another batch.
    for (const order of pkg.orders.slice(1)) {
      if (halted()) return yieldClaim();
      const request: MemberRequest = { batch: batch.batch, subjectId: order.recordId, combinedInto: pkg.recordId };
      // Any failure to record a fence throws and stops the whole batch, as a reservation does.
      const fence = await operations.reserve({
        tenantId: pkg.tenantId,
        sellerAccountId: access.accountId,
        subjectKind: "channel-fulfillment-record",
        subjectId: order.recordId,
        keyDigest: packageKeyDigest(batch.batch, order.recordId),
        requestHash: createHash("sha256").update(JSON.stringify(request)).digest("hex"),
        targetKey: purchaseTarget(order.recordId, provider.providerMode),
        operationKind: "purchase-usps-label",
        providerName: provider.providerName,
        providerMode: provider.providerMode,
        request,
        now: now().toISOString(),
      });
      if (fence.targetConflict) return close("active-target-conflict");
      if (fence.operation.status !== "reserved") return close("order-unavailable");
    }
    // A label is bought only beside the labels its review showed. The package's orders are read
    // again now that this purchase holds them all, so two purchases under way always see each
    // other. A first label is bought only for orders that have no label and no purchase of one, in
    // any batch: a label of another kind does not hold the first label's target, so only this read
    // finds it. Another label is bought only beside exactly the labels the seller reviewed: one
    // given up or bought since, by anyone, or one the carrier is now asked to take back, is not
    // what they confirmed. Nothing is bought then, and they review again.
    try {
      if (another) {
        const labels = await labelsOf(access.accountId, pkg.recordId, claim.operation_id);
        if (labels.basis !== another.basis || labels.block) return close("order-changed");
        // The label it replaces must still be there to replace: bought, and not marked shipped.
        // It is asked under that label's lock, which marking it shipped takes too, and only now
        // that this purchase is recorded: from its record on, that label cannot be marked shipped.
        if (
          another.replaces &&
          !(await operations.standsUnshipped({
            tenantId: pkg.tenantId,
            sellerAccountId: access.accountId,
            purchaseOperationId: another.replaces,
          }))
        )
          return close("order-changed");
      } else if ((await heldBeside(access.accountId, batch.batch, pkg, claim.operation_id)).length)
        return close("active-target-conflict");
    } catch (error) {
      await yieldClaim();
      throw error;
    }
    if (halted()) return yieldClaim();
    // The plan was read before this purchase held its orders, so a seller may have corrected an
    // address since. From here they cannot: a correction is refused while a purchase holds the
    // order. So the corrections are read once more, under each order's lock, and a package whose
    // address changed is not bought. If they cannot be read, nothing is bought now.
    if (deps.corrections && found.stamps.size) {
      let unchanged: boolean;
      try {
        unchanged = await deps.corrections.unchanged({ sellerAccountId: access.accountId, stamps: found.stamps });
      } catch (error) {
        await yieldClaim();
        throw error;
      }
      if (!unchanged) return close("order-changed");
      if (halted()) return yieldClaim();
    }
    const funded = await funding.reserve(funds).catch(() => "unavailable" as const);
    if (funded !== "held") return close(funded === "insufficient" ? "funding-insufficient" : "funding-unavailable");
    // The wallet may have answered after this claim lapsed. A purchase closed meanwhile gave back a
    // hold that was not there yet, so this one is given back here, or the seller's money would stay
    // held for a label nothing will buy. One another request holds or can still buy keeps its hold.
    if (!(await operations.transition({ claim, from: "reserved", to: "reserved" }))) {
      const [after] = await operations.byDigests({
        tenantId: claim.tenant_id,
        sellerAccountId: access.accountId,
        keyDigests: [claim.key_digest],
      });
      if (after?.closed_reason && (after.status === "reserved" || after.status === "failed-safe"))
        await funding.release(funds).catch(() => {});
      return;
    }
    if (halted()) return yieldClaim();
    let shipmentId = claim.provider_shipment_id;
    if (!shipmentId) {
      // Creating a shipment buys nothing, so a failure here is a purchase that did not happen.
      const created = await deps.provider!.createUspsShipment!({
        ...usable.request,
        idempotencyKey: claim.provider_idempotency_key!,
      }).catch((error: unknown) => refusedBeforeBuying(error) ?? "provider-not-purchased");
      if (typeof created === "string") return close(created);
      // The shipment is recorded before anything is bought: every later attempt for this package,
      // from any request, buys this same shipment and never creates another.
      const recorded = await operations.transition({
        claim,
        from: "reserved",
        to: "reserved",
        providerShipmentId: created.providerShipmentId,
      });
      if (!recorded) return;
      shipmentId = created.providerShipmentId;
      if (halted()) return yieldClaim();
    }
    const invoking = await operations.transition({ claim, from: "reserved", to: "invoking", providerInvoked: true });
    // The claim lapsed and another request may hold this purchase now: keep its hold for that request.
    if (!invoking) return;
    if (halted()) {
      // Nothing was bought: put the purchase back to reserved on its same shipment. If that cannot be
      // recorded, it stays invoking, lapses to checking, and Check settles it on that one shipment.
      const back = await operations
        .transition({ claim, from: "invoking", to: "reserved", providerInvoked: false })
        .catch(() => null);
      if (back) await yieldClaim();
      return;
    }
    let label: BoughtPostageLabel;
    try {
      label = labelOf(
        shipmentId,
        await provider.buyUspsShipment!({
          providerShipmentId: shipmentId,
          serviceLevel: usable.request.serviceLevel,
          insuranceAmount: usable.request.insuranceAmount ?? null,
          maxPostage: { amountCents: pkg.amountCents, currency: pkg.currency },
        }),
      );
    } catch (error) {
      const uninsured = soldWithoutInsurance(error, shipmentId);
      if (uninsured) {
        await giveBackUninsured(claim, "invoking", uninsured, pkg, access);
        return;
      }
      // This is the shipment's first buy, so a refusal made before buying is final.
      const refused = refusedBeforeBuying(error);
      if (refused) {
        // The claim may have lapsed while the provider answered. The refusal still closes the
        // purchase then, unless another request has claimed it since: that moves its generation on.
        await operations.expireInvoking(claim.operation_id, claim.tenant_id);
        const lapsed = await operations.claimAmbiguous(claim);
        return closeUnbought(lapsed ?? claim, pkg, access, refused, lapsed ? "ambiguous" : "invoking");
      }
      // The provider may have bought it, or may still: keep the hold and the purchase open until checked.
      const unknown = await operations.transition({
        claim,
        from: "invoking",
        to: "ambiguous",
        providerInvoked: true,
        closedReason: "invocation-outcome-unknown",
      });
      // Free it for the seller's Check straight away.
      if (unknown) await operations.release(claim);
      return;
    }
    await recordBought(claim, "invoking", label, pkg, access);
  }

  /** The packages a confirmation pays for: the covered ones, from the first. */
  function paidFor(batch: FrozenBatch) {
    return batch.packages.slice(0, batch.covered ?? batch.packages.length);
  }

  async function work(batch: ConfirmedBatch, access: Buyer) {
    const deadline = now().getTime() + budgetMs;
    const found = await ledger(batch, access.accountId);
    const pending = paidFor(batch).filter((pkg) => {
      const status = found.get(pkg.recordId)?.status;
      return !status || status === "reserved" || status === "provider-succeeded";
    });
    if (!pending.length) return;
    const sources = deps.sources();
    const halts: { error: unknown }[] = [];
    const halted = () => halts.length > 0;
    await mapLimit(
      pending,
      concurrency,
      async (pkg) => {
        if (now().getTime() > deadline) return;
        try {
          const existing = found.get(pkg.recordId);
          if (existing?.status === "provider-succeeded") return await finishBought(existing, pkg, access);
          if (existing?.closed_reason) return await finishClosing(existing, pkg, access);
          // Another label confirmed too long ago starts nothing. One recorded closes; one that is
          // not recorded has nothing to close, and stands in the way of no other purchase.
          if (tooOldToStart(batch)) return existing && (await closeUnstarted(existing, pkg, access, "review-expired"));
          // Readiness is read again right before each purchase, so an order cancelled mid-batch is skipped.
          const ready = await deps.records(
            access,
            pkg.orders.map((order) => order.recordId),
          );
          // Without a readiness answer nothing new is bought; the package keeps waiting.
          if (!ready || halted()) return;
          await buyOne(sources, batch, pkg, ready, existing, access, halted);
        } catch (error) {
          // The ledger could not say for certain what it holds. No purchase starts after that, in
          // any worker, until a later request reads the ledger again. Calls already made may finish.
          if (!halts.length) halts.push({ error });
        }
      },
      halted,
    );
    if (halts[0]) throw halts[0].error;
    await followPackages(batch, access);
  }

  /** Closes the fences of combined packages whose purchase has closed, bought or not. */
  async function followPackages(batch: FrozenBatch, access: PickAccess) {
    const combined = batch.packages.filter((pkg) => pkg.orders.length > 1);
    if (!combined.length) return;
    const leads = await ledger(batch, access.accountId);
    for (const pkg of combined) {
      const lead = leads.get(pkg.recordId);
      if (lead?.status !== "failed-safe" && lead?.status !== "effect-applied") continue;
      const others = new Map(
        pkg.orders.slice(1).map((order) => [packageKeyDigest(batch.batch, order.recordId), order]),
      );
      const fences = await operations.byDigests({
        tenantId: pkg.tenantId,
        sellerAccountId: access.accountId,
        keyDigests: [...others.keys()],
      });
      for (const fence of fences)
        if (others.get(fence.key_digest)?.recordId === fence.subject_id) await follow(fence, lead);
    }
  }

  /**
   * The label on a purchase's one shipment, if the provider bought it, and whether the carrier has
   * since refunded it or is still deciding a refund. A refund the carrier refused leaves the label
   * as bought. One that came without the insurance the purchase asked for is only named, unless its
   * postage is already back. Asking never buys.
   */
  async function labelOn(
    providerShipmentId: string,
    { insuranceAmount }: Partial<StoredRequest>,
  ): Promise<FoundLabel | undefined> {
    const found = await deps.provider!.retrieveUspsShipment!({
      providerShipmentId,
      insuranceAmount: insuranceAmount ?? null,
    });
    if (!found) return undefined;
    const { refund, lacksInsurance, ...bought } = found;
    const label = labelOf(providerShipmentId, bought);
    if (lacksInsurance && refund !== "refunded") return { uninsured: label };
    return {
      label,
      ...(refund === "refunded" || refund === "submitted" ? { refund } : {}),
    };
  }

  /**
   * Settles a purchase of unknown outcome from the label found on its shipment, for the seller's
   * Check and the sweep alike. A label that stands is recorded and charged. One the carrier has
   * refunded is not charged: its postage went back, so the purchase closes as not bought and its
   * hold is returned. While a refund is undecided nothing is charged and nothing closes. Charging
   * then would take the seller's money for a label that may yet be refunded, and nothing would
   * return it: a charge is only returned through a void the seller asks for. So the purchase stays
   * as it is and is asked about again. A refund the carrier then refuses leaves a label that
   * stands, and it is charged then, once. A label that came without its insurance is never charged,
   * however its refund stands: it is given back.
   */
  async function settleFound(claim: ClaimedPostageOperation, found: FoundLabel, pkg: FrozenBatchPackage, payer: Payer) {
    if ("uninsured" in found)
      return { outcome: "uninsured", closed: await giveBackUninsured(claim, "ambiguous", found, pkg, payer) } as const;
    if (found.refund === "refunded") {
      const closed = await closeUnbought(claim, pkg, payer, refundedBeforeCharge, "ambiguous");
      return { outcome: "refunded", closed } as const;
    }
    if (found.refund === "submitted") {
      await operations.release(claim);
      return { outcome: "refund-undecided" } as const;
    }
    const recorded = await recordBought(claim, "ambiguous", found.label, pkg, payer);
    return { outcome: "bought", closed: recorded?.closed === true, unheld: recorded?.unheld === true } as const;
  }

  /**
   * Settles a purchase whose outcome is unknown, on the one shipment it was buying. A label on it,
   * with or without tracking, was bought. Otherwise that same shipment is bought again, which the
   * provider refuses to do twice; any other answer leaves it checking. Time never decides it.
   */
  async function settleUnknown(
    batch: FrozenBatch,
    operation: PostageOperationAuthority,
    pkg: FrozenBatchPackage,
    access: Buyer,
  ) {
    const provider = deps.provider;
    const request = operation.request_json as Partial<StoredRequest> | null;
    if (!provider?.retrieveUspsShipment || !provider.buyUspsShipment || !operation.provider_shipment_id) return;
    if (typeof request?.serviceLevel !== "string") return;
    const claim = await operations.claimAmbiguous(operation);
    if (!claim) return;
    const providerShipmentId = claim.provider_shipment_id!;
    const find = async (): Promise<FoundLabel | undefined> => {
      const found = await labelOn(providerShipmentId, request);
      // A label is there. One refunded, or waiting on a refund, is never bought again here.
      if (found) return found;
      // Recovering a label already bought needs nothing more. Buying now needs the package exactly
      // as reviewed: every order still ready at its reviewed version, the same addresses, parcel and
      // service. Otherwise it keeps checking; a slow first purchase may still finish.
      const ready = await deps.records(
        access,
        pkg.orders.map((order) => order.recordId),
      );
      if (!ready || typeof (await current(deps.sources(), batch, pkg, ready, access)) !== "object") return undefined;
      // Its money must still be held. A hold that expired is placed again if the wallet covers it.
      if ((await funding.reserve(hold(access, claim.operation_id, pkg))) !== "held") return undefined;
      return {
        label: labelOf(
          providerShipmentId,
          await provider.buyUspsShipment!({
            providerShipmentId,
            serviceLevel: request.serviceLevel!,
            insuranceAmount: request.insuranceAmount ?? null,
            maxPostage: { amountCents: pkg.amountCents, currency: pkg.currency },
          }),
        ),
      };
    };
    const found = await find().catch((error: unknown) => soldWithoutInsurance(error, providerShipmentId));
    // Still unknown: let the next Check try again straight away.
    if (!found) return operations.release(claim);
    await settleFound(claim, found, pkg, access);
  }

  /**
   * A purchase's package as its seller confirmed it, and who confirmed it. What the sweep finishes
   * is recorded as theirs, in the tenant they confirmed in, as their own next request would record
   * it. Null when the confirmation is not there or is not this purchase's.
   */
  async function confirmedPurchase(
    operation: PostageOperationAuthority,
    confirmations: Map<string, ReturnType<typeof readConfirmation>>,
  ) {
    // A return label has no batch: its purchase keeps all that finishing it needs.
    if (operation.operation_kind === returnLabelKind)
      return {
        pkg: returnLabelPackage(operation),
        payer: returnLabelPayer(operation),
        expired: now().getTime() - new Date(operation.created_at).getTime() > quoteFreshMs,
      };
    const request = operation.request_json as Partial<StoredRequest> | null;
    if (typeof request?.batch !== "string") return null;
    // One sweep often follows many purchases of one batch: its confirmation is read once.
    const reading = confirmations.get(request.batch) ?? readConfirmation(request.batch);
    confirmations.set(request.batch, reading);
    const confirmation = await reading;
    if (!confirmation || confirmation.confirmed.forAccountId !== operation.seller_account_id) return null;
    const { confirmed } = confirmation;
    const frozen = confirmation.whole();
    const pkg = frozen.packages.find(
      (candidate) => candidate.recordId === operation.subject_id && candidate.tenantId === operation.tenant_id,
    );
    if (!pkg || packageKeyDigest(frozen.batch, pkg.recordId) !== operation.key_digest) return null;
    const payer: Payer = {
      accountId: operation.seller_account_id,
      context: {
        tenantId: confirmed.tenantId,
        audit: { performedByUserId: confirmed.performedByUserId, forAccountId: confirmed.forAccountId },
      },
    };
    return { pkg, payer, expired: tooOldToStart(frozen) };
  }

  type PurchaseFollowUp = Readonly<{
    /**
     * `finished`: closed, charged or, when there is no label to pay for, without a charge. `waiting`:
     * someone else has it, or the carrier shows no label yet or has not decided its refund.
     */
    state: "finished" | "waiting" | "left";
    problem?: UnfinishedLabelPurchase["problem"];
    detail?: string;
  }>;

  /** What closing a purchase without a charge came to. One that did not close is closed by a later pass. */
  function closing(closed: boolean, closedReason: string): PurchaseFollowUp {
    if (!closed) return { state: "left", problem: "close-unfinished" };
    return { state: "finished", ...(closedReason === refundedBeforeCharge ? { problem: "label-refunded" } : {}) };
  }

  /**
   * Takes one purchase no request finished as far as it goes without buying. A bought label is
   * charged and its purchase closed. One of unknown outcome is only asked about, on its one
   * shipment: a label there is recorded and charged, unless the carrier refunded it or is deciding
   * a refund, and without one it stays as it is, because a slow purchase may still finish. One that
   * began to close without a charge only finishes closing. Another label confirmed and never started
   * is closed once its confirmation is too old to buy from. The purchase is claimed first, as a
   * seller's own request claims it, so the two never finish it together, and the charge is keyed by
   * the purchase, so it is made once. A hold that ended before the charge does not stop it, as when
   * the seller finishes it.
   */
  async function followPurchase(
    found: PostageOperationAuthority,
    confirmations: Map<string, ReturnType<typeof readConfirmation>>,
  ): Promise<PurchaseFollowUp> {
    let operation = found;
    if (operation.status === "invoking") {
      // Its request stopped answering long ago. From here it is checked, as the seller's Check does.
      const lapsed = await operations.expireInvoking(operation.operation_id, operation.tenant_id);
      if (!lapsed) return { state: "waiting" };
      operation = lapsed;
    }
    const claim =
      operation.status === "provider-succeeded"
        ? await operations.claimFinalization(operation)
        : operation.status === "ambiguous"
          ? await operations.claimAmbiguous(operation)
          : operation.status === "reserved" &&
              (operation.closed_reason ||
                operation.operation_kind === returnLabelKind ||
                (operation.request_json as Partial<StoredRequest> | null)?.another)
            ? await operations.claimReserved(operation)
            : null;
    // A request of the seller's holds it now, or finished it since it was listed.
    if (!claim) return { state: "waiting" };
    // Claiming it moved it to the back of the sweep's list, so one that cannot be finished never
    // keeps the sweep from the purchases after it.
    const leave = async (problem: UnfinishedLabelPurchase["problem"], detail?: string): Promise<PurchaseFollowUp> => {
      await operations.release(claim).catch(() => {});
      return { state: "left", problem, ...(detail ? { detail } : {}) };
    };
    try {
      const confirmed = await confirmedPurchase(claim, confirmations);
      if (!confirmed) return await leave("confirmation-unreadable");
      const { pkg, payer } = confirmed;
      if (claim.status === "reserved") {
        const closedReason = claim.closed_reason ?? (confirmed.expired ? "review-expired" : null);
        if (closedReason) return closing(await closeUnbought(claim, pkg, payer, closedReason), closedReason);
        // The seller can still buy it, or drop it.
        await operations.release(claim);
        return { state: "waiting" };
      }
      if (claim.status === "provider-succeeded") {
        const label = claim.provider_result_json as BoughtPostageLabel | null;
        if (!label) return await leave("label-not-recorded");
        const { unheld, closed } = await finalize(claim, label, pkg, payer);
        return {
          state: closed ? "finished" : "waiting",
          ...(unheld ? { problem: "charged-after-hold-ended" as const } : {}),
        };
      }
      const providerShipmentId = claim.provider_shipment_id;
      if (!deps.provider?.retrieveUspsShipment || !providerShipmentId) return await leave("carrier-not-askable");
      const found = await labelOn(providerShipmentId, (claim.request_json as Partial<StoredRequest> | null) ?? {});
      const old = now().getTime() - new Date(claim.created_at).getTime() > unknownPurchaseReportMs;
      if (!found) {
        await operations.release(claim);
        return { state: "waiting", ...(old ? { problem: "outcome-unknown" as const } : {}) };
      }
      const settled = await settleFound(claim, found, pkg, payer);
      if (settled.outcome === "refund-undecided")
        return { state: "waiting", ...(old ? { problem: "refund-undecided" as const } : {}) };
      if (settled.outcome === "refunded") return closing(settled.closed, refundedBeforeCharge);
      if (settled.outcome === "uninsured") return closing(settled.closed, soldUninsured);
      return {
        state: settled.closed ? "finished" : "waiting",
        ...(settled.unheld ? { problem: "charged-after-hold-ended" as const } : {}),
      };
    } catch (error) {
      // Only what kind of failure it was: a provider's or a wallet's message could carry an address.
      return leave("error", error instanceof Error ? error.name : "unknown");
    }
  }

  async function progress(batch: ConfirmedBatch, access: PickAccess): Promise<PostageBatch> {
    const found = await ledger(batch, access.accountId);
    const at = now();
    const tooOld = tooOldToStart(batch);
    const unstarted = batch.packages
      .filter((pkg) => !found.has(pkg.recordId))
      .flatMap((pkg) => pkg.orders.map((order) => order.recordId));
    const ready = unstarted.length ? await deps.records(access, unstarted) : [];
    const available = new Set(
      (ready ?? []).filter((entry) => !entry.labeled).map((entry) => entry.record.channelFulfillmentRecordId),
    );
    const voided = await voids(access.accountId, found);
    // A label a later purchase replaces: that purchase names it, from the moment it is recorded
    // until it closes without buying or its label is given up. While it stands the label is
    // replaced; while nobody knows whether it bought, the label is being replaced.
    const replaced = new Map<string, { settled: boolean; unstarted: boolean; batch?: string }>();
    const labeled = batch.packages
      .filter((pkg) => found.get(pkg.recordId)?.status === "effect-applied")
      .map((pkg) => pkg.recordId);
    if (labeled.length)
      for (const other of await operations.active({ sellerAccountId: access.accountId, subjectIds: labeled })) {
        const request = other.request_json as { replaces?: unknown; batch?: unknown } | null;
        if (typeof request?.replaces !== "string" || replaced.get(request.replaces)?.settled) continue;
        replaced.set(request.replaces, {
          settled: other.status === "effect-applied",
          unstarted: neverStarted(other, at),
          ...(typeof request.batch === "string" ? { batch: request.batch } : {}),
        });
      }
    // The batch that replaces a label is named by its attempt, which is how the seller opens it.
    const replacedBy = new Map<string, string>();
    for (const [operationId, { batch: other }] of replaced) {
      if (!other) continue;
      const confirmed = (await readCompleteStream(store, { streamId: batchPrefix + other })).find((event) =>
        confirmationTypes.includes(event.eventType),
      );
      const attempt = (confirmed?.payload as Partial<StoredConfirmation> | undefined)?.attempt;
      if (typeof attempt === "string") replacedBy.set(operationId, attempt);
    }
    const paid = paidFor(batch).length;
    const packages: PostageBatchPackage[] = batch.packages.map((pkg, index) => {
      const operation = found.get(pkg.recordId);
      let { state, reason } = packageState(operation, at);
      // Another label that began to close is never bought, however long its money takes to come
      // back: it is not bought already. A first label's page finishes the closing by itself.
      if (batch.another && operation?.status === "reserved" && operation.closed_reason)
        ({ state, reason } = packageState({ ...operation, status: "failed-safe" }, at));
      // Past what the wallet covered at review, nothing is bought from this confirmation.
      if (!operation && index >= paid) {
        state = "not-bought";
        reason = "funding-insufficient";
      } else if (!operation && tooOld) {
        state = "not-bought";
        reason = "expired";
      } else if (state === "waiting" && ready && pkg.orders.some((order) => !available.has(order.recordId))) {
        state = "not-bought";
        reason = "unavailable";
      }
      const order = named(pkg);
      const asked = voided.get(pkg.recordId);
      const label = state === "bought" ? (operation?.provider_result_json as BoughtPostageLabel | null) : null;
      const words =
        state === "checking"
          ? {
              message: t("fulfillment.features.channelFulfillment.postage.checking", { order }),
              nextAction: t("fulfillment.features.channelFulfillment.postage.checkingAction"),
            }
          : state === "not-bought" && reason
            ? {
                message: t(asked ? voidText[asked] : reasonText[reason][0], { order }),
                nextAction: t(reasonText[reason][1], { order }),
              }
            : asked
              ? { message: t(voidText[asked], { order }) }
              : {};
      return {
        ...view(pkg),
        state,
        ...(reason ? { reason } : {}),
        ...(asked ? { void: asked } : {}),
        ...(state === "bought" && operation && replaced.has(operation.operation_id)
          ? {
              ...(replaced.get(operation.operation_id)!.settled
                ? { replaced: true as const }
                : {
                    replacing: true as const,
                    ...(replaced.get(operation.operation_id)!.unstarted ? { replacementUnstarted: true as const } : {}),
                  }),
              ...(replacedBy.has(operation.operation_id)
                ? { replacedBy: replacedBy.get(operation.operation_id)! }
                : {}),
            }
          : {}),
        ...words,
        ...(label
          ? {
              // A letter's barcode is never shown as tracking.
              ...(pkg.mailpiece === "parcel" && label.trackingIdentifier
                ? { trackingIdentifier: label.trackingIdentifier }
                : {}),
              ...(label.carrierName ? { carrierName: label.carrierName } : {}),
              // Not to be used while the carrier is asked to take it back.
              ...(label.labelDocumentUrl && asked !== "asking" ? { labelUrl: label.labelDocumentUrl } : {}),
              ...(label.providerLabelId ? { labelReference: label.providerLabelId } : {}),
              ...(label.publicTrackingUrl !== undefined ? { publicTrackingUrl: label.publicTrackingUrl } : {}),
              providerMode: operation?.provider_mode === "production" ? "production" : "test",
              paidCents: label.postageAmountCents ?? pkg.amountCents,
            }
          : {}),
      };
    });
    const count = (state: string) => packages.filter((pkg) => pkg.state === state).length;
    // Another label is one package. It is unstarted until it is bought, closed or being bought.
    const anotherUnstarted =
      batch.another &&
      packages.some(
        ({ state, recordId }) => (state === "waiting" || state === "buying") && neverStarted(found.get(recordId), at),
      );
    const because = (reason: NotBoughtReason) => packages.filter((pkg) => pkg.reason === reason).length;
    const boughtCount = count("bought");
    const notices: PostageNotice[] = [];
    if (because("funding-insufficient"))
      notices.push({
        code: "funding-insufficient",
        message: t("fulfillment.features.channelFulfillment.postage.covers", {
          bought: boughtCount,
          total: packages.length,
        }),
        nextAction: t("fulfillment.features.channelFulfillment.postage.coversAction"),
        amountCents: packages
          .filter((pkg) => pkg.reason === "funding-insufficient")
          .reduce((sum, pkg) => sum + pkg.amountCents, 0),
      });
    const changed = because("rate-changed");
    if (changed)
      notices.push({
        code: "rate-changed",
        message:
          changed === 1
            ? t("fulfillment.features.channelFulfillment.postage.ratesChangedOne")
            : t("fulfillment.features.channelFulfillment.postage.ratesChangedMany", { count: changed }),
        nextAction: t("fulfillment.features.channelFulfillment.postage.ratesChangedAction"),
      });
    const checking = count("checking");
    if (checking)
      notices.push({
        code: "checking",
        message:
          checking === 1
            ? t("fulfillment.features.channelFulfillment.postage.checkingOne")
            : t("fulfillment.features.channelFulfillment.postage.checkingMany", { count: checking }),
        nextAction: t("fulfillment.features.channelFulfillment.postage.checkingNoticeAction"),
      });
    return {
      batch: batch.batch,
      attempt: batch.attempt,
      digest: batch.digest,
      recordIds: batch.recordIds,
      separate: batch.separate,
      packageCount: packages.length,
      totalCents: batch.totalCents,
      currency: batch.currency,
      boughtCount,
      paidCents: packages.reduce((sum, pkg) => sum + (pkg.paidCents ?? 0), 0),
      waitingCount: count("waiting"),
      buyingCount: count("buying"),
      checkingCount: checking,
      notBoughtCount: count("not-bought"),
      done: !count("waiting") && !count("buying"),
      packages,
      notices,
      ...(batch.another
        ? {
            another: {
              reason: batch.another.reason,
              ...(anotherUnstarted ? { unstarted: tooOld ? ("expired" as const) : ("current" as const) } : {}),
            },
          }
        : {}),
      ...(batch.preferences ? { preferences: batch.preferences } : {}),
    };
  }

  /** The seller's batches that still need them: labels to buy or check, or packages to mark shipped. */
  async function unfinished(access: PickAccess, context: EventStoreContext): Promise<UnfinishedPostageBatch[]> {
    if (!deps.unfinishedBatches) return [];
    const batches = await deps.unfinishedBatches({
      tenantId: context.tenantId,
      accountId: access.accountId,
      limit: unfinishedCandidateLimit,
    });
    const found: UnfinishedPostageBatch[] = [];
    for (const { id, toShipCount } of batches) {
      if (found.length >= unfinishedBatchLimit) break;
      // A batch that cannot be read whole is stopped: it is not offered to continue, and it does not
      // keep the seller's other batches from being listed.
      const frozen = await readBatch(id, access, context).catch((error: unknown) => {
        if (error instanceof IncompletePostageConfirmationError) return null;
        throw error;
      });
      if (!frozen || frozen === "foreign") continue;
      const state = await progress(frozen, access);
      if (state.done && !state.checkingCount && !toShipCount) continue;
      found.push({
        attempt: frozen.attempt,
        packageCount: state.packageCount,
        boughtCount: state.boughtCount,
        checkingCount: state.checkingCount,
        toShipCount,
        orders: frozen.packages.flatMap((pkg) => pkg.orders.map((order) => order.externalOrderReference)),
      });
    }
    return found;
  }

  const returnLabels =
    deps.returns &&
    createReturnLabels({
      operations,
      returns: deps.returns,
      funding,
      provider: deps.provider,
      now,
      entries: async (access, recordIds) => (await deps.entries?.(access, recordIds, true)) ?? [],
      labeled: async (sellerAccountId, recordId) =>
        (await holding(sellerAccountId, [recordId])).get(recordId)?.status === "effect-applied",
      shipFrom: () => deps.sources().shipFrom,
      startWithinMs: quoteFreshMs,
      shared: {
        hold,
        finishBought,
        recordBought,
        closeUnbought,
        settleFound: async (claim, providerShipmentId, pkg, payer) => {
          const found = await labelOn(providerShipmentId, {});
          if (found) await settleFound(claim, found, pkg, payer);
          return found !== undefined;
        },
        settleVoid,
        refunds,
        refusedBeforeBuying,
        labelOf,
        printed,
        complete,
        words,
      },
    });

  return {
    /** Return labels, which bring an order back. Nothing else here reads or prints one. */
    returnLabels,

    /**
     * Reviews the selected orders. Sending the same review again with its `attempt` continues one
     * still getting rates, and reuses the rates it already has for packages that did not change. An
     * attempt already confirmed is never reused: the review starts a new one. A review the wallet
     * cannot cover in full keeps its selection, so `resume` finds it once funds were added. With
     * `another` it reviews one more label for the one order selected, which already has one.
     */
    async preview(
      access: PickAccess,
      context: EventStoreContext,
      recordIds: readonly string[],
      separate: readonly string[] = [],
      weights: Readonly<Record<string, number>> = {},
      attempt?: string,
      services: Readonly<Record<string, ChannelPostageService>> = {},
      another?: Readonly<{ reason: AnotherLabelReason }>,
    ) {
      if (another && recordIds.length !== 1) return { error: "selection_unavailable" } as const;
      const confirmed =
        attempt !== undefined &&
        (await readCompleteStream(store, { streamId: batchPrefix + postageBatchId(access.accountId, attempt) })).some(
          (event) => confirmationTypes.includes(event.eventType),
        );
      const result = await review(
        access,
        context,
        recordIds,
        separate,
        weights,
        attempt && !confirmed ? attempt : randomUUID(),
        services,
        another,
      );
      if ("error" in result) return result;
      const { preview } = result;
      if (preview.funding.shortfallCents !== undefined)
        await keepSelection(
          postageBatchId(access.accountId, preview.attempt),
          access,
          context,
          preview,
          weights,
          services,
          another,
        );
      return preview;
    },

    /** Reviews again, as things stand now, what a review the wallet could not cover was made of. */
    async resume(access: PickAccess, context: EventStoreContext, attempt: string) {
      const kept = await keptSelection(postageBatchId(access.accountId, attempt), access, context);
      if (!kept) return null;
      return this.preview(
        access,
        context,
        kept.recordIds,
        kept.separate.map((index) => kept.recordIds[index]!),
        Object.fromEntries(kept.weights.map(([index, ounces]) => [kept.recordIds[index]!, ounces])),
        attempt,
        Object.fromEntries(kept.services.map(([index, service]) => [kept.recordIds[index]!, service])),
        kept.another,
      );
    },

    /**
     * The ready orders to choose from, without those that already have a label or one being bought,
     * and the seller's unfinished batches so an interrupted one can be found again.
     */
    async ready(access: PickAccess, context: EventStoreContext, cursor?: string) {
      if (!deps.queue) return null;
      const queue = await deps.queue(
        access,
        cursor,
        async (recordIds) => new Set((await holding(access.accountId, recordIds)).keys()),
      );
      if (!queue || "error" in queue) return queue;
      return { ...queue, unfinished: await unfinished(access, context) };
    },

    /**
     * What the seller's whole account still has to ship: orders ready without a label, orders that
     * need a fix first, and packages with a label not yet marked shipped. Null when it cannot be told now.
     */
    async work(accountId: string): Promise<ChannelShippingWork | null> {
      if (!deps.queue || !deps.unshipped) return null;
      const [queue, toShipCount] = await Promise.all([
        deps.queue(
          { accountId },
          undefined,
          async (recordIds) => new Set((await holding(accountId, recordIds)).keys()),
        ),
        deps.unshipped(accountId),
      ]);
      if (!queue || typeof queue.readyCount !== "number" || typeof queue.blockedCount !== "number") return null;
      return { readyCount: queue.readyCount, blockedCount: queue.blockedCount, toShipCount };
    },

    /**
     * Confirms a reviewed batch once and buys what it can within one request. Sending the same
     * confirmation again continues the same batch: a package already bought, being bought, or
     * whose outcome is unknown is never bought again.
     *
     * Another label for an order that has one (`another`) is confirmed the same way and is its own
     * purchase: its attempt names it, so sending it again returns the same label and never buys
     * one more. Its purchase starts within 15 minutes of the confirmation or never. It buys only
     * while the order has the labels its review showed; of every intent made from that same state,
     * by anyone, one buys.
     */
    async buy(access: PickAccess, context: EventStoreContext, input: PostageConfirmation) {
      if (context.audit.forAccountId !== access.accountId || !deps.provider)
        return { error: "selection_unavailable" } as const;
      if (input.another && input.recordIds.length !== 1) return { error: "selection_unavailable" } as const;
      const batch = postageBatchId(access.accountId, input.attempt);
      let frozen = await readBatch(batch, access, context);
      if (frozen === "foreign") return { error: "selection_unavailable" } as const;
      if (!frozen) {
        const refused = await confirmBatch(batch, access, context, input);
        // The same confirmation, sent twice at once, may have been recorded by the other request while
        // this one reviewed it. Its orders are then being bought, which is what the review refused.
        frozen = await readBatch(batch, access, context);
        if (!frozen || frozen === "foreign") return refused ?? ({ error: "selection_unavailable" } as const);
      }
      if (
        frozen.digest !== input.digest ||
        frozen.recordIds.length !== input.recordIds.length ||
        frozen.recordIds.some((id, index) => id !== input.recordIds[index]) ||
        // Sent again, another label's confirmation says so. A page from before another labels does
        // not, and continues every unfinished batch by itself: it buys nothing here.
        input.another?.reason !== frozen.another?.reason
      )
        return { error: "selection_unavailable" } as const;
      await work(frozen, { ...access, context });
      return progress(frozen, access);
    },

    /** Where one ready order ships, and whether the seller may correct it before its label is bought. */
    async shipTo(
      access: PickAccess,
      recordId: string,
    ): Promise<ChannelShipToView | Readonly<{ error: "sources_unavailable" | "selection_unavailable" }>> {
      const found = await shipToOf(access, recordId);
      if (found.error) return { error: found.error };
      return found.view;
    },

    /**
     * Corrects where one order ships, or goes back to the marketplace's address, before its label
     * is bought. The marketplace's address is never changed: the correction is kept beside it, with
     * who made it and when. It is refused once the order has a label, or while one is being bought
     * or not yet known. Any review or confirmation made with the old address no longer buys: its
     * package's inputs differ, and an order no longer shares a package with orders going elsewhere.
     * Sending the same change again, by its `attempt`, changes nothing more; the same attempt with
     * another address is refused as stale, never answered as saved. An address the same as the
     * marketplace's is not a correction: it takes one back, or does nothing. For an order whose
     * correction was deleted when its time ran out, it records that the seller chose the
     * marketplace's address. A correction is kept no longer than the address it corrects: it is
     * saved with when that address was received. A change names the marketplace address its page
     * showed (`basis`). When the marketplace gives another by the time it arrives, it is refused as
     * stale and nothing is saved: the seller corrects, keeps or chooses only against an address they
     * have seen, and an order held for their choice stays held.
     */
    async correctShipTo(access: PickAccess, context: EventStoreContext, input: ShipToChange) {
      if (context.audit.forAccountId !== access.accountId) return { error: "selection_unavailable" } as const;
      const found = await shipToOf(access, input.recordId);
      if ("error" in found) return found;
      const { entry, view, market, correction, settled } = found;
      const shipTo = input.shipTo && !(market && sameShipTo(input.shipTo, market)) ? input.shipTo : null;
      if (correction?.attempt === input.attempt)
        return identicalShipTo(correction.shipTo, shipTo) ? view : ({ error: "address_stale", shipTo: view } as const);
      if (!view.canCorrect || !market || !deps.corrections) return { error: "address_locked", shipTo: view } as const;
      // The marketplace gives another address than the page showed: the seller has not seen it.
      if (view.basis !== input.basis) return { error: "address_stale", shipTo: view } as const;
      // Going back to the marketplace's address with no correction on record, or with one the
      // marketplace's address has become, changes nothing. Unless a correction was deleted: then
      // the seller's choice is what lets the order ship again.
      if (!shipTo && (settled || !correction?.shipTo) && view.state !== "correction-expired") return view;
      const originalReceivedAt = await received(access, entry, market);
      if (originalReceivedAt === "unavailable") return { error: "sources_unavailable" } as const;
      // The marketplace's address changed while this was being saved: the seller has not seen it.
      if (!originalReceivedAt) {
        const seen = await shipToOf(access, input.recordId);
        return "error" in seen ? seen : ({ error: "address_stale", shipTo: seen.view } as const);
      }
      const { outcome } = await deps.corrections.change({
        context,
        tenantId: context.tenantId,
        sellerAccountId: access.accountId,
        recordId: input.recordId,
        targetKey: purchaseTarget(input.recordId, mode()),
        attempt: input.attempt,
        expectedRevision: input.revision,
        basis: shipToBasis(market),
        shipTo,
        changed: shipTo ? changedShipToFields(market, shipTo) : [],
        originalReceivedAt,
        now: now().toISOString(),
      });
      const after = await shipToOf(access, input.recordId);
      if ("error" in after) return after;
      if (outcome === "saved") return after.view;
      return { error: outcome === "busy" ? "address_locked" : "address_stale", shipTo: after.view } as const;
    },

    async batch(access: PickAccess, context: EventStoreContext, attempt: string) {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      return progress(frozen, access);
    },

    /**
     * Settles one package whose purchase outcome is unknown, on the shipment it was buying. A
     * package still being bought by a request that stopped answering is checked once its claim
     * lapses. Nothing here ever creates a second shipment or buys a second label.
     */
    async check(access: PickAccess, context: EventStoreContext, attempt: string, recordId: string) {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      const pkg = frozen.packages.find((candidate) => candidate.recordId === recordId);
      let operation = pkg ? (await ledger(frozen, access.accountId)).get(recordId) : undefined;
      if (pkg && operation) {
        if (operation.status === "invoking" && packageState(operation, now()).state === "checking")
          operation = (await operations.expireInvoking(operation.operation_id, operation.tenant_id)) ?? operation;
        if (operation.status === "provider-succeeded") await finishBought(operation, pkg, { ...access, context });
        else if (operation.status === "ambiguous") await settleUnknown(frozen, operation, pkg, { ...access, context });
        await followPackages(frozen, access);
      }
      return progress(frozen, access);
    },

    /**
     * Drops another label the seller confirmed and whose purchase never started, so nothing ever
     * buys it. One recorded nowhere is recorded first, so that a confirmation sent again finds it
     * dropped. One already being bought or bought is left as it is, and the seller is told. Only
     * another label can be dropped: null when there is no such confirmation of this seller's.
     */
    async drop(access: PickAccess, context: EventStoreContext, attempt: string) {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      const [pkg] = frozen.packages;
      if (!frozen.another || !pkg || !deps.provider) return { error: "selection_unavailable" } as const;
      const recorded = async () => (await ledger(frozen, access.accountId)).get(pkg.recordId);
      let operation = await recorded();
      if (!operation && !tooOldToStart(frozen))
        operation = (
          await reserveAnother(frozen, frozen.another, pkg, access.accountId, deps.provider, {
            batch: frozen.batch,
            subjectId: pkg.recordId,
            another: frozen.another.reason,
          })
        ).operation;
      if (operation?.status === "reserved")
        await closeUnstarted(operation, pkg, { accountId: access.accountId, context }, "seller-dropped");
      const after = await recorded();
      const state = await progress(frozen, access);
      if (!after || after.status === "failed-safe" || (after.status === "reserved" && after.closed_reason))
        return state;
      const refused: PostageNotice = {
        code: "drop-refused",
        message: t("fulfillment.features.channelFulfillment.postage.dropRefused"),
        nextAction: t("fulfillment.features.channelFulfillment.postage.dropRefusedAction"),
      };
      return { ...state, notices: [refused, ...state.notices] };
    },

    /**
     * Gives a bought label back to the carrier. It is refused once the package is marked shipped, and
     * from then on the package cannot be marked shipped unless the carrier refuses. With
     * `withoutRefund` the seller gives the label up even then, and its postage stays paid: it says
     * nothing about a label the carrier does refund. Asking again continues the same void, or gives up
     * a label already refused. The answer may take the carrier a while: `settleVoids` follows it.
     */
    async void(
      access: PickAccess,
      context: EventStoreContext,
      attempt: string,
      recordId: string,
      withoutRefund = false,
    ) {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      const pkg = frozen.packages.find((candidate) => candidate.recordId === recordId);
      const purchase = pkg && (await ledger(frozen, access.accountId)).get(recordId);
      if (pkg && purchase && purchase.closed_reason !== "label-voided") {
        const operation =
          purchase.status === "effect-applied" && purchase.provider_shipment_id && refunds(purchase)
            ? await operations.startVoid({
                tenantId: purchase.tenant_id,
                request: {
                  batch: frozen.batch,
                  purchaseOperationId: purchase.operation_id,
                  providerShipmentId: purchase.provider_shipment_id,
                  recordIds: pkg.orders.map((order) => order.recordId),
                  orderReferences: pkg.orders.map((order) => order.externalOrderReference),
                  requestedBy: { tenantId: context.tenantId, userId: context.audit.performedByUserId },
                  ...(withoutRefund ? { withoutRefund } : {}),
                },
                now: now().toISOString(),
              })
            : null;
        if (operation) {
          // The request is recorded: without an answer now, the package says so and the sweep asks again.
          await settleVoid(operation).catch(() => {});
        } else {
          // Another request may have given this label up meanwhile: then the package says how that stands.
          const current = (await ledger(frozen, access.accountId)).get(recordId);
          if (current?.closed_reason !== "label-voided") return { error: "not_voidable" } as const;
        }
      } else if (!purchase) return { error: "not_voidable" } as const;
      return progress(frozen, access);
    },

    /** Follows the voids the carrier had not answered or decided. One that fails leaves the rest. */
    async settleVoids() {
      const provider = deps.provider;
      if (!provider?.refundUspsShipment) return { checked: 0, failed: 0 };
      const { providerName, providerMode } = provider;
      const open = await operations.openVoids({ providerName, providerMode, limit: voidSweepLimit });
      let failed = 0;
      await mapLimit(open, concurrency, (operation) => settleVoid(operation).catch(() => void failed++));
      return { checked: open.length, failed };
    },

    /**
     * Finishes the label purchases no request of the seller's finished: one bought and not yet
     * charged, one whose outcome was never checked because the seller did not come back, one
     * that began to close without a charge and stopped before its money was back, and another label
     * confirmed too long ago whose purchase never started. It
     * charges what the carrier already sold and never buys. It follows at most a fixed number each
     * time, the longest untouched first, and names every one it could not finish. It does the same
     * for return labels.
     */
    async settlePurchases() {
      const provider = deps.provider;
      const problems: UnfinishedLabelPurchase[] = [];
      if (!provider) return { checked: 0, finished: 0, waiting: 0, failed: 0, problems };
      const { providerName, providerMode } = provider;
      const asked = { providerName, providerMode, limit: purchaseSweepLimit };
      // Return labels have their own share of a pass, so neither kind keeps the other waiting.
      const open = [
        ...(await operations.unfinishedPurchases(asked)),
        ...((await deps.returns?.unfinished(asked)) ?? []),
      ];
      const confirmations = new Map<string, ReturnType<typeof readConfirmation>>();
      const counts = { finished: 0, waiting: 0, left: 0 };
      await mapLimit(open, concurrency, async (operation) => {
        const followed = await followPurchase(operation, confirmations).catch(
          (error: unknown): PurchaseFollowUp => ({
            state: "left",
            problem: "error",
            detail: error instanceof Error ? error.name : "unknown",
          }),
        );
        counts[followed.state] += 1;
        if (followed.problem)
          problems.push({
            operationId: operation.operation_id,
            sellerAccountId: operation.seller_account_id,
            recordId: operation.subject_id,
            status: operation.status,
            since: new Date(operation.created_at).toISOString(),
            problem: followed.problem,
            ...(followed.detail ? { detail: followed.detail } : {}),
          });
      });
      return {
        checked: open.length,
        finished: counts.finished,
        waiting: counts.waiting,
        failed: counts.left,
        problems,
      };
    },

    /**
     * A confirmed batch's slips and labels in package order. Printing reads what was bought and
     * never buys again. A package whose orders can no longer be read has no slip here.
     */
    async documents(
      access: PickAccess,
      context: EventStoreContext,
      attempt: string,
    ): Promise<PostageDocuments | { error: "sources_unavailable" } | null> {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      if (!deps.entries) return { error: "sources_unavailable" };
      const state = await progress(frozen, access);
      // The purchase ledger keeps the mode each label was bought in; a test label never ships.
      const purchases = await ledger(frozen, access.accountId);
      const recorded = await deps.entries(
        access,
        frozen.packages.flatMap((pkg) => pkg.orders.map((order) => order.recordId)),
        true,
      );
      const sources = deps.sources();
      const { entries, sendersRead, corrections, market, marketChanged, settled } = await addressed(
        sources,
        access,
        recorded,
      );
      const byId = new Map(entries.map((entry) => [entry.record.channelFulfillmentRecordId, entry]));
      const recordedById = new Map(recorded.map((entry) => [entry.record.channelFulfillmentRecordId, entry]));
      const ordered = recorded.map((entry) => entry.record);
      const cards = await (deps.slipLines?.(access.accountId, ordered) ?? readSlipLines(ordered, access.accountId, {}));
      const packageStates = deps.packageState
        ? await deps.packageState(frozen.packages.map((pkg) => pkg.packageId ?? pkg.recordId))
        : new Map<string, ChannelPackagePage>();
      const slips = await mapLimit([...frozen.packages.entries()], concurrency * 2, async ([index, pkg]) => {
        const bought = state.packages[index]!;
        // A correction cannot change while its order's label stands. So when the marketplace gives
        // another address after the label was bought, the label still went to the correction, and
        // its slip says so.
        const found = pkg.orders.map((order) => byId.get(order.recordId));
        const members = found.map((member) => {
          const id = member?.record.channelFulfillmentRecordId;
          const kept = id && bought.state === "bought" && marketChanged.has(id) ? corrections.get(id)?.shipTo : null;
          return member && kept ? { ...member, record: { ...member.record, shipTo: kept } } : member;
        });
        if (members.some((member) => !member)) return null;
        // The label of a corrected order went out with the phone number the marketplace gave then,
        // which is kept nowhere. Once the marketplace's address has changed, or has become the
        // correction, the label's own inputs are looked for with the correction and the phone
        // number given now, then with none, so its sender can still be named.
        const asBought = (phone: boolean) =>
          found.map((member, index) => {
            const id = member!.record.channelFulfillmentRecordId;
            const kept = marketChanged.has(id) || settled.has(id) ? corrections.get(id)?.shipTo : null;
            const given = phone ? market.get(id)?.phone : undefined;
            return kept
              ? { ...member!, record: { ...member!.record, shipTo: { ...kept, ...(given ? { phone: given } : {}) } } }
              : members[index]!;
          });
        const records = members.map((member) => member!.record);
        const lead = records[0]!;
        const stored = packageStates.get(pkg.packageId ?? pkg.recordId);
        // Packing done under another label of this order says nothing about this package.
        const page = stored && (stored.batchId === frozen.batch || stored.dispatchedAt) ? stored : undefined;
        const purchase = purchases.get(pkg.recordId);
        const usable = bought.state === "bought" && !page?.dispatchedAt && bought.void !== "asking";
        const test = bought.providerMode === "test";
        const refused = bought.void === "refused";
        const canVoid = usable && (!bought.void || refused) && purchase !== undefined && refunds(purchase);
        // Another label is offered from a label that stands alone for one order not yet marked
        // shipped. The review decides whether it can be bought.
        // A label a later purchase replaces, bought or not yet known, is not one to use.
        const superseded = bought.replaced === true || bought.replacing === true;
        const canBuyAnother =
          usable &&
          !superseded &&
          pkg.orders.length === 1 &&
          !members.some((member) => member!.labeled || member!.dispatched);
        // A box more is bought without knowing which cards are in it: its slip lists none.
        const unlisted = frozen.another?.reason === "second-box";
        const arrived = pkg.orders.map((order) => recordedById.get(order.recordId)!);
        const senderOf = (as: readonly ChannelRecordEntry[]) =>
          labelSender(sources, pkg, as, arrived, frozen.preferences);
        const corrected =
          bought.state === "bought" && pkg.orders.some(({ recordId: id }) => corrections.get(id)?.shipTo);
        const sender =
          (await senderOf(members as ChannelRecordEntry[])) ??
          (corrected ? ((await senderOf(asBought(true))) ?? (await senderOf(asBought(false)))) : null);
        const shipFrom = complete(sender) ? sender : null;
        const located = records.flatMap(({ origins }) => origins).every((origin) => complete(origin.shipFrom));
        const slip: PackageSlip = {
          number: index + 1,
          shipTo: lead.shipTo && printed(lead.shipTo),
          shipFrom,
          ...(shipFrom ? {} : { shipFromMissing: !sendersRead ? "unread" : located ? "changed" : "not-set" }),
          orders: records.map((record) => ({
            externalOrderReference: record.externalOrderReference,
            lines: unlisted ? [] : (cards.lines.get(record.channelFulfillmentRecordId) ?? []),
            ...onChannel(record, page),
            // A return is for an order that left. A test label never ships, so it is enough in test mode.
            ...(returnLabels &&
            bought.state === "bought" &&
            bought.providerMode === mode() &&
            (test || page?.dispatchedAt)
              ? { returnRecordId: record.channelFulfillmentRecordId }
              : {}),
          })),
          ...(unlisted ? { contentsNotListed: true as const } : {}),
          state: bought.state,
          ...(bought.labelUrl ? { labelUrl: bought.labelUrl } : {}),
          ...(test ? { testLabel: true } : {}),
          labelSize: labelSheetSize(pkg.mailpiece),
          recordId: pkg.recordId,
          packageId: pkg.packageId ?? pkg.recordId,
          packageVersion: stored?.version ?? 0,
          packingState: page?.packing ?? "awaiting-packing",
          shipped: Boolean(page?.dispatchedAt),
          ...(frozen.another ? { another: frozen.another.reason } : {}),
          // A label that was replaced does not ship while its replacement stands, nor while nobody
          // knows whether its replacement was bought.
          ...(bought.replaced && !page?.dispatchedAt ? { replaced: true as const } : {}),
          ...(bought.replacing && !page?.dispatchedAt
            ? {
                replacing: true as const,
                ...(bought.replacementUnstarted ? { replacementUnstarted: true as const } : {}),
              }
            : {}),
          ...(superseded && bought.replacedBy && !page?.dispatchedAt ? { replacedBy: bought.replacedBy } : {}),
          ...(canBuyAnother
            ? { canBuyAnother: true as const, anotherReasons: anotherReasonsFor(lead.providerKey) }
            : {}),
          ...(usable && bought.providerMode === "production" && !superseded ? { canShip: true } : {}),
          ...(canVoid ? { canVoid } : {}),
          // USPS refunds no First-Class letter, and a refusal is final.
          ...(canVoid && !test && (refused || pkg.mailpiece === "letter") ? { voidWithoutRefund: true } : {}),
          ...(bought.void && !page?.dispatchedAt
            ? { void: bought.void, voidNote: [bought.message, bought.nextAction].filter(Boolean).join(" ") }
            : {}),
          ...(page?.trackingIdentifier ? { trackingNumber: page.trackingIdentifier } : {}),
        };
        return slip;
      });
      const packages = slips.filter((slip): slip is PackageSlip => slip !== null);
      // Only what is returned counts, and only a real label is ready to ship. One a later purchase
      // replaces is not: it keeps its own link, and is left out of the count and the sheets.
      const labelCount = packages.filter(
        (slip) => slip.labelUrl && !slip.testLabel && !slip.replaced && !slip.replacing,
      ).length;
      const omittedCount = frozen.packages.length - packages.length;
      // The sheets print every bought label of the batch not being voided or replaced, as `labels`
      // reads them: one per size and mode for each hundred packages, so a part always names the
      // same packages.
      const sheets: LabelSheetSummary[] = [];
      const parts = Math.max(1, Math.ceil(frozen.packages.length / labelSheetPartPackages));
      for (const size of labelSheetSizes) {
        for (const mode of ["production", "test"] as const) {
          for (let part = 1; part <= parts; part++) {
            const start = (part - 1) * labelSheetPartPackages;
            const numbers = state.packages
              .slice(start, start + labelSheetPartPackages)
              .flatMap((pkg, index) =>
                pkg.state === "bought" &&
                pkg.void !== "asking" &&
                !pkg.replaced &&
                !pkg.replacing &&
                pkg.labelSize === size &&
                (purchases.get(pkg.recordId)?.provider_mode === "production" ? "production" : "test") === mode
                  ? [start + index + 1]
                  : [],
              );
            if (numbers.length)
              sheets.push({
                size,
                mode,
                count: numbers.length,
                testCount: mode === "test" ? numbers.length : 0,
                part,
                firstPackage: numbers[0]!,
                lastPackage: numbers.at(-1)!,
              });
          }
        }
      }
      return {
        attempt: frozen.attempt,
        packageCount: frozen.packages.length,
        labelCount,
        testLabelCount: packages.filter((slip) => slip.testLabel).length,
        labelsReady: !omittedCount && labelCount === packages.length,
        omittedCount,
        ...(cards.incomplete ? { cardDetailsIncomplete: true as const } : {}),
        toMarkShippedCount: packages
          .flatMap((slip) => slip.orders)
          .filter(({ channel }) => channel && channel.state !== "sending" && channel.state !== "sent").length,
        packages,
        sheets,
      };
    },

    /**
     * Every bought label of one size and provider mode among one hundred of the batch's packages,
     * `part` from 1, as one PDF in package order. A batch of a hundred packages or fewer has one part.
     * A label the carrier is asked to take back is left out, and so is one a later purchase replaces:
     * a sheet printed again never puts a replaced label on a box.
     */
    async labels(
      access: PickAccess,
      context: EventStoreContext,
      attempt: string,
      size: LabelSheetSize,
      mode: PostageProviderMode,
      part = 1,
    ): Promise<Readonly<{ pdf: Uint8Array; count: number }> | { error: "labels_unavailable" | "no_labels" } | null> {
      const frozen = await readBatch(postageBatchId(access.accountId, attempt), access, context);
      if (!frozen || frozen === "foreign") return null;
      const read = deps.provider?.readLabelDocument?.bind(deps.provider);
      const found = await ledger(frozen, access.accountId);
      // The same packages `documents` counts for this sheet, read the same way.
      const state = await progress(frozen, access);
      const start = (part - 1) * labelSheetPartPackages;
      const labels = frozen.packages.slice(start, start + labelSheetPartPackages).flatMap((pkg, index) => {
        const operation = found.get(pkg.recordId);
        const operationMode = operation?.provider_mode === "production" ? "production" : "test";
        const bought = state.packages[start + index]!;
        if (
          labelSheetSize(pkg.mailpiece) !== size ||
          bought.state !== "bought" ||
          bought.void === "asking" ||
          bought.replaced ||
          bought.replacing ||
          operationMode !== mode
        )
          return [];
        return [operation!.provider_result_json as BoughtPostageLabel | null];
      });
      if (!labels.length) return { error: "no_labels" };
      if (!read) return { error: "labels_unavailable" };
      // Each read reserves its allowance from the sheet's byte budget before it starts and hands
      // back what its document did not use, so documents held and reads in flight never pass the
      // budget. A read waits for those in flight rather than start with less than a whole document.
      let left = deps.labelSheetBytes ?? maxLabelSheetBytes;
      const reading = new Set<Promise<unknown>>();
      let refused = false;
      const documents = await mapLimit(
        labels,
        concurrency,
        async (label) => {
          if (!label?.labelDocumentUrl) return void (refused = true);
          while (left < maxLabelDocumentBytes && reading.size) await Promise.race(reading);
          const allowance = Math.min(maxLabelDocumentBytes, left);
          if (allowance <= 0 || refused) return void (refused = true);
          left -= allowance;
          const pending = read({
            providerShipmentId: label.providerShipmentId,
            labelDocumentUrl: label.labelDocumentUrl,
            maxBytes: allowance,
          }).catch(() => null);
          reading.add(pending);
          const document = await pending;
          reading.delete(pending);
          if (!document || document.bytes.byteLength > allowance) {
            left += allowance;
            return void (refused = true);
          }
          left += allowance - document.bytes.byteLength;
          return document;
        },
        () => refused,
      );
      // A read never started leaves a hole the array's own methods skip, so every label is counted.
      if (refused || documents.filter((document) => document).length !== labels.length)
        return { error: "labels_unavailable" };
      const pdf = await labelSheet(size, documents as LabelDocument[]).catch(() => null);
      if (!pdf) return { error: "labels_unavailable" };
      return { pdf, count: labels.length };
    },
  };
}
