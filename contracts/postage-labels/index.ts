export type PostageProviderMode = "test" | "production";

export type PostageLabelProviderErrorKind = "validation" | "capability" | "provider";

export type PostageLabelCapability =
  | "usps-rate"
  | "usps-service-level"
  | "signature-delivery-confirmation"
  | "insurance"
  | "label-document"
  | "tracking";

export class PostageLabelProviderError extends Error {
  readonly kind: PostageLabelProviderErrorKind;
  readonly capability: PostageLabelCapability | null;
  readonly providerName: string | null;
  readonly providerMode: PostageProviderMode | null;

  constructor(input: {
    kind: PostageLabelProviderErrorKind;
    message: string;
    capability?: PostageLabelCapability | null;
    providerName?: string | null;
    providerMode?: PostageProviderMode | null;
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
    super({ kind: "validation", ...input });
    this.name = "postage_rate_changed";
    this.quotedAmountCents = input.quotedAmountCents;
    this.currentAmountCents = input.currentAmountCents;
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
  /** The reviewed price. A provider whose rate is now higher refuses before buying. */
  maxPostageAmountCents?: number | null;
}>;

/** An uncharged rate for the label a purchase with the same request would buy. */
export type QuoteUspsLabelRequest = Omit<PurchaseUspsLabelRequest, "idempotencyKey" | "maxPostageAmountCents">;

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
  verifyAddress?(request: VerifyPostageAddressRequest): Promise<AddressVerificationResult>;
  /** Rate discovery only: never buys and never charges. */
  quoteUspsLabel?(request: QuoteUspsLabelRequest): Promise<PostageQuote>;
  purchaseUspsLabel(request: PurchaseUspsLabelRequest): Promise<PurchasedPostageLabel>;
  recoverPurchasedUspsLabel?(request: RecoverPurchasedPostageLabelRequest): Promise<PurchasedPostageLabel | null>;
  voidLabel(
    request: Readonly<{
      providerShipmentId: string;
      providerLabelId: string;
      trackingIdentifier: string;
    }>,
  ): Promise<VoidedPostageLabel>;
}
