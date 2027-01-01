export type PostageProviderMode = "test" | "production";

export type PostageLabelProviderErrorKind = "validation" | "capability" | "provider";

export type PostageLabelCapability =
  | "usps-rate"
  | "usps-service-level"
  | "signature-delivery-confirmation"
  | "insurance"
  | "label-document"
  | "tracking";

/** What names a bought label to its provider, so that it can be given back. */
export type BoughtLabelReference = Readonly<{
  providerShipmentId: string;
  providerLabelId: string;
  trackingIdentifier: string | null;
}>;

export class PostageLabelProviderError extends Error {
  readonly kind: PostageLabelProviderErrorKind;
  readonly capability: PostageLabelCapability | null;
  readonly providerName: string | null;
  readonly providerMode: PostageProviderMode | null;
  /** Whether it is certain that no label was bought. False when one may have been. */
  readonly nothingBought: boolean;
  /** The provider's own error code. Unlike the message, which can repeat an address, it may be logged. */
  readonly providerCode: string | null;
  readonly httpStatus: number | null;
  /** The label that was bought but cannot be used as asked. Its caller gives it back. */
  readonly boughtLabel: BoughtLabelReference | null;

  constructor(input: {
    kind: PostageLabelProviderErrorKind;
    message: string;
    capability?: PostageLabelCapability | null;
    providerName?: string | null;
    providerMode?: PostageProviderMode | null;
    nothingBought?: boolean;
    providerCode?: string | null;
    httpStatus?: number | null;
    boughtLabel?: BoughtLabelReference | null;
    cause?: unknown;
  }) {
    super(input.message, { cause: input.cause });
    this.name =
      input.kind === "capability"
        ? "postage_provider_capability_failure"
        : input.kind === "validation"
          ? "postage_provider_validation_failed"
          : "postage_provider_error";
    this.kind = input.kind;
    this.capability = input.capability ?? null;
    this.providerName = input.providerName ?? null;
    this.providerMode = input.providerMode ?? null;
    this.nothingBought = input.nothingBought ?? false;
    this.providerCode = input.providerCode ?? null;
    this.httpStatus = input.httpStatus ?? null;
    this.boughtLabel = input.boughtLabel ?? null;
  }
}

/**
 * A purchase the provider refused before buying because the rate for the requested service is
 * above the price the seller reviewed. Nothing was bought, so a fresh review may buy again.
 */
export class PostageRateChangedError extends PostageLabelProviderError {
  readonly quotedAmountCents: number;
  readonly currentAmountCents: number | null;

  constructor(input: {
    message: string;
    quotedAmountCents: number;
    currentAmountCents: number | null;
    providerName?: string | null;
    providerMode?: PostageProviderMode | null;
  }) {
    super({ kind: "validation", nothingBought: true, ...input });
    this.name = "postage_rate_changed";
    this.quotedAmountCents = input.quotedAmountCents;
    this.currentAmountCents = input.currentAmountCents;
  }
}

/**
 * A purchase refused before buying: it would have bought a live label where those are not turned on,
 * or its shipment is not in its provider's mode. Nothing was bought and no money was spent.
 */
export class PostageLiveModeError extends PostageLabelProviderError {
  constructor(input: { message: string; providerName?: string | null; providerMode?: PostageProviderMode | null }) {
    super({ kind: "validation", nothingBought: true, ...input });
    this.name = "postage_live_mode_refused";
  }
}

export type PostageAddress = Readonly<{
  name: string;
  company?: string | null;
  street1: string;
  street2?: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  phone?: string | null;
  email?: string | null;
}>;

export type AddressVerificationStatus = "verified" | "corrected" | "unverified" | "undeliverable";

export type AddressVerificationResult = Readonly<{
  providerName: string;
  providerMode: PostageProviderMode;
  status: AddressVerificationStatus;
  checkedAt: string;
  address: PostageAddress;
  suggestedAddress?: PostageAddress | null;
  messages: readonly string[];
}>;

export type VerifyPostageAddressRequest = Readonly<{
  address: PostageAddress;
}>;

export type PostagePackage = Readonly<{
  mailpieceClass?: "letter" | "flat" | "parcel";
  lengthInches: number;
  widthInches: number;
  heightInches: number;
  weightOunces: number;
}>;

export type PostageOperationSubjectKind = "shipment" | "return-shipment" | "channel-fulfillment-record";

export type PurchaseUspsLabelRequest = Readonly<{
  subjectKind: PostageOperationSubjectKind;
  subjectId: string;
  idempotencyKey: string;
  serviceLevel: string;
  deliveryConfirmation?: "signature" | null;
  insuranceAmount?: string | null;
  labelSize?: "4x6" | "6x4" | "7x3" | null;
  sender: PostageAddress;
  recipient: PostageAddress;
  package: PostagePackage;
}>;

/** An uncharged rate for the label a purchase with the same request would buy. */
export type QuoteUspsLabelRequest = Omit<PurchaseUspsLabelRequest, "idempotencyKey">;

/** One package's provider shipment, created before anything is bought. */
export type CreateUspsShipmentRequest = QuoteUspsLabelRequest & Readonly<{ idempotencyKey: string }>;

export type CreatedPostageShipment = Readonly<{
  providerName: string;
  providerMode: PostageProviderMode;
  providerShipmentId: string;
}>;

export type BuyUspsShipmentRequest = Readonly<{
  providerShipmentId: string;
  serviceLevel: string;
  insuranceAmount?: string | null;
  /**
   * The reviewed price. A rate in another currency, above it, or not a whole number of cents is
   * refused before buying.
   */
  maxPostage: Readonly<{ amountCents: number; currency: string }>;
}>;

/** A bought label. A letter, or a label whose tracking is not back yet, has no tracking number. */
export type BoughtPostageLabel = Readonly<{
  providerName: string;
  providerMode: PostageProviderMode;
  providerShipmentId: string;
  providerLabelId: string;
  carrierName: string;
  serviceLevel: string;
  labelDocumentUrl: string | null;
  trackingIdentifier: string | null;
  publicTrackingUrl?: string | null;
  postageAmountCents: number | null;
  postageCurrency: string | null;
  purchasedAt: string;
}>;

/**
 * A shipment's label as its provider holds it now. `refund` is how a refund of it stands when one
 * was asked for, by anyone: a `refunded` label was taken back and its postage returned, so it is
 * no longer a label to ship with or charge for, and a `submitted` one is still being decided.
 * `lacksInsurance` says that it was sold without the insurance the request names: such a label is
 * never used or charged for, however its refund stands.
 */
export type RetrievedPostageLabel = BoughtPostageLabel &
  Readonly<{ refund?: UspsShipmentRefund["status"]; lacksInsurance?: true }>;

/** A label's document as the provider serves it. */
export type LabelDocument = Readonly<{
  contentType: "application/pdf" | "image/png" | "image/jpeg";
  bytes: Uint8Array;
}>;

/** The largest label document read: a 4x6 label PDF is tens of kilobytes. */
export const maxLabelDocumentBytes = 5 * 1024 * 1024;

/** A label document's type from its first bytes, never from what a server says it is. */
export function labelDocumentType(bytes: Uint8Array): LabelDocument["contentType"] | null {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  return null;
}

export type PostageQuote = Readonly<{
  providerName: string;
  providerMode: PostageProviderMode;
  carrierName: string;
  serviceLevel: string;
  postageAmountCents: number;
  postageCurrency: string;
}>;

export type RecoverPurchasedPostageLabelRequest = Readonly<{
  idempotencyKey: string;
  insuranceAmount?: string | null;
}>;

export type PurchasedPostageLabel = Readonly<{
  providerName: string;
  providerMode: PostageProviderMode;
  providerShipmentId: string;
  providerLabelId: string;
  providerRateId: string | null;
  carrierName: string;
  serviceLevel: string;
  labelReference: string;
  labelDocumentUrl: string;
  trackingIdentifier: string;
  /** The provider's public tracking page, when it is an approved absolute URL. */
  publicTrackingUrl?: string | null;
  postageAmountCents: number | null;
  postageCurrency: string | null;
  purchasedAt: string;
}>;

export type VoidedPostageLabel = Readonly<{
  providerName: string;
  providerMode: PostageProviderMode;
  refundReference: string | null;
  refundStatus: string;
  voidedAt: string;
}>;

/**
 * How a label's refund stands. A `submitted` one is still with the carrier, which decides it days
 * or weeks later; `rejected` means the carrier will not take the label back.
 */
export type UspsShipmentRefund = Readonly<{
  status: "submitted" | "refunded" | "rejected";
  refundReference: string | null;
}>;

export type PostageProviderWebhookEvent = Readonly<{
  providerEventId: string;
  providerName: string;
  providerMode: PostageProviderMode;
  eventKind: "tracking-status" | "refund-status" | "provider-event";
  providerObjectReference: string;
  providerShipmentId?: string | null;
  trackingIdentifier?: string | null;
  status?: string | null;
  statusDetail?: string | null;
  message?: string | null;
  occurredAt: string;
  receivedAt?: string;
  payload: unknown;
}>;

export type PostageProviderWebhookInput = Readonly<{
  rawBody: string;
  method: string;
  path: string;
  headers: Headers;
}>;

export interface PostageProviderWebhookGateway {
  processPostageProviderWebhook(input: PostageProviderWebhookInput): Promise<PostageProviderWebhookEvent | null>;
}

export function createNoopPostageProviderWebhookGateway(): PostageProviderWebhookGateway {
  return {
    async processPostageProviderWebhook() {
      return null;
    },
  };
}

export interface PostageLabelProvider {
  readonly providerName: string;
  readonly providerMode: PostageProviderMode;
  /**
   * Whether a provider in production mode quotes and buys shipments with a reviewed price, which
   * spends real money. Without it those calls refuse, and only a test provider answers them.
   */
  readonly liveShipments?: boolean;
  verifyAddress?(request: VerifyPostageAddressRequest): Promise<AddressVerificationResult>;
  /** What the label would cost, with any insurance asked for. Never buys and never charges. */
  quoteUspsLabel?(request: QuoteUspsLabelRequest): Promise<PostageQuote>;
  /** Creates one package's shipment and buys nothing. Refuses a shipment that could not be bought. */
  createUspsShipment?(request: CreateUspsShipmentRequest): Promise<CreatedPostageShipment>;
  /**
   * Buys that shipment's label. The provider never buys one shipment twice: a shipment that is
   * already bought answers with its label. Refuses before buying unless the shipment is in the
   * provider's mode, and a live one unless `liveShipments`. A label sold without the insurance asked
   * for is not answered with: the error names it as its `boughtLabel`, for the caller to give back.
   */
  buyUspsShipment?(request: BuyUspsShipmentRequest): Promise<BoughtPostageLabel>;
  /**
   * The shipment's label if it has one, with or without tracking, and how any refund of it stands;
   * null while it has none. With the `insuranceAmount` it was bought with, it also says when the
   * label came without it.
   */
  retrieveUspsShipment?(
    request: Readonly<{ providerShipmentId: string; insuranceAmount?: string | null }>,
  ): Promise<RetrievedPostageLabel | null>;
  /**
   * Asks the carrier to take a bought label back, or reads how an earlier request stands. A shipment
   * is asked for once however often this is called. Throws while the answer is not known.
   */
  refundUspsShipment?(request: Readonly<{ providerShipmentId: string }>): Promise<UspsShipmentRefund>;
  /**
   * Reads how a label's refund stands and never asks for one. Null when the provider has no refund for
   * it. Throws while the answer is not known.
   */
  readUspsShipmentRefund?(request: Readonly<{ providerShipmentId: string }>): Promise<UspsShipmentRefund | null>;
  /**
   * The document of a label this provider sold, as a PDF or image, read from where the provider
   * keeps it. Reading buys nothing. Refuses a location the provider does not serve documents from.
   */
  readLabelDocument?(
    request: Readonly<{
      providerShipmentId: string;
      labelDocumentUrl: string;
      /**
       * The most bytes the caller will hold for it, at most `maxLabelDocumentBytes`. A larger
       * document is refused, and no more of it than this is ever read.
       */
      maxBytes?: number;
    }>,
  ): Promise<LabelDocument>;
  /** Its error says `nothingBought` when it failed before anything was bought. */
  purchaseUspsLabel(request: PurchaseUspsLabelRequest): Promise<PurchasedPostageLabel>;
  /**
   * The label a purchase with this key bought, or null when it bought none. Throws when that is not
   * known, and when it bought one that cannot be used as asked.
   */
  recoverPurchasedUspsLabel?(request: RecoverPurchasedPostageLabelRequest): Promise<PurchasedPostageLabel | null>;
  voidLabel(
    request: Readonly<{
      providerShipmentId: string;
      providerLabelId: string;
      trackingIdentifier: string;
    }>,
  ): Promise<VoidedPostageLabel>;
}
