import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  AddressVerificationResult,
  PostageAddress,
  PostageLabelCapability,
  PostageLabelProvider,
  PostagePackage,
  PostageProviderWebhookEvent,
  PostageProviderWebhookGateway,
  PostageProviderMode,
  UspsShipmentRefund,
} from "@chase-sets/postage-labels";
import {
  PostageLabelProviderError,
  PostageLiveModeError,
  PostageRateChangedError,
  labelDocumentType,
  maxLabelDocumentBytes,
} from "@chase-sets/postage-labels";

/** Where EasyPost keeps label files: its own S3 bucket, in any region, over HTTPS. */
const easyPostFileHost = /^easypost-files\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/;
const easyPostTrackingHost = "track.easypost.com";

/** EasyPost's tracker URL is provider data; never derive one from a tracking number. */
export function easyPostTrackingPublicUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hostname !== easyPostTrackingHost)
      return null;
    return url.href;
  } catch {
    return null;
  }
}

/** A label document's address when it is one of EasyPost's files, else null. */
/**
 * A response's body, read no further than `limit` bytes: null, with the rest left unread, as soon
 * as it would pass it. A missing length header never means the whole body is held first.
 */
async function readAtMost(response: Response, limit: number): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

export function easyPostLabelDocumentLocation(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !easyPostFileHost.test(url.hostname))
    return null;
  return url.href;
}

function normalizeText(value: string, fieldName: string) {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${fieldName} is required.`);
  }
  return normalized;
}

function normalizeOptionalText(value?: string | null) {
  const normalized = value?.trim() ?? "";
  return normalized ? normalized : null;
}

function ensurePositiveNumber(value: number, fieldName: string) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${fieldName} must be greater than zero.`);
  }
  return value;
}

function normalizeAddress(address: PostageAddress) {
  return {
    name: normalizeText(address.name, "Address name"),
    company: normalizeOptionalText(address.company),
    street1: normalizeText(address.street1, "Street address"),
    street2: normalizeOptionalText(address.street2),
    city: normalizeText(address.city, "City"),
    state: normalizeText(address.state, "State"),
    zip: normalizeText(address.postalCode, "Postal code"),
    country: normalizeText(address.country || "US", "Country"),
    phone: normalizeOptionalText(address.phone),
    email: normalizeOptionalText(address.email),
  };
}

function normalizePackage(pkg: PostagePackage) {
  const predefinedPackage = pkg.mailpieceClass === "letter" ? "Letter" : pkg.mailpieceClass === "flat" ? "Flat" : null;
  return {
    length: ensurePositiveNumber(pkg.lengthInches, "Package length"),
    width: ensurePositiveNumber(pkg.widthInches, "Package width"),
    height: ensurePositiveNumber(pkg.heightInches, "Package height"),
    weight: ensurePositiveNumber(pkg.weightOunces, "Package weight"),
    ...(predefinedPackage ? { predefined_package: predefinedPackage } : {}),
  };
}

function moneyToCents(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : null;
}

function getEasyPostErrorMessage(body: unknown) {
  if (typeof body === "object" && body !== null && "error" in body) {
    const error = (body as { error?: unknown }).error;
    if (typeof error === "object" && error !== null && "message" in error) {
      return String((error as { message?: unknown }).message);
    }
    return String(error);
  }

  return "EasyPost request failed.";
}

/**
 * What `/buy` answers when a condition of buying is not met, as the Errors Guide describes these codes
 * (https://docs.easypost.com/guides/errors-guide). Codes for a purchase that itself went wrong, timed out or is
 * still running are not here, nor is a status without a code: a label may exist after any of those.
 */
const refusedBuyCodes: ReadonlySet<string> = new Set([
  "PAYMENT_REQUIRED",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "MODE.UNAUTHORIZED",
  "MODE.CONFLICT",
  "SHIPMENT.MISSING_RATE",
  "SHIPMENT.MISSING_INFORMATION",
  "SHIPMENT.RATE.CARRIER_ACCOUNT_INVALID",
]);

/** A code is one word. Anything else in its place could be text, which must not pass for one. */
function loggableCode(code: string | null) {
  return code !== null && /^[\w.]{1,80}$/.test(code) ? code : null;
}

async function parseEasyPostResponse<T>(
  response: Response,
  providerMode: PostageProviderMode,
  unboughtCodes?: ReadonlySet<string>,
): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const code = easyPostErrorCode(body);
    throw new PostageLabelProviderError({
      kind: "provider",
      message: getEasyPostErrorMessage(body),
      providerName: "easypost",
      providerMode,
      nothingBought: response.status < 500 && code !== null && unboughtCodes?.has(code) === true,
      providerCode: loggableCode(code),
      httpStatus: response.status,
    });
  }
  return body as T;
}

function providerCapabilityError(
  capability: PostageLabelCapability,
  message: string,
  providerMode: PostageProviderMode,
) {
  return new PostageLabelProviderError({
    kind: "capability",
    capability,
    message,
    providerName: "easypost",
    providerMode,
  });
}

type BoughtPostageLabel = Awaited<ReturnType<NonNullable<PostageLabelProvider["buyUspsShipment"]>>>;

/** A provider amount as exact cents: digits with at most two decimals. Never rounds; anything else is null. */
function exactCents(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

function easyPostErrorCode(body: unknown) {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  const error = (body as { error?: unknown }).error;
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : null;
}

/**
 * What EasyPost adds to a label's postage to insure it: 1% of the insured value, at least a dollar
 * (easypost.com/pricing). It gives no price for this before the label is bought.
 */
function insuranceCents(insuredAmount: string | null | undefined) {
  const insured = moneyToCents(insuredAmount);
  return insured ? Math.max(100, Math.ceil(insured / 100)) : 0;
}

/** A label's whole price: its postage and any insurance. Null when either is not an exact amount. */
function labelCents(rate: unknown, insuredAmount: string | null | undefined) {
  const postage = exactCents(rate);
  return postage === null ? null : postage + insuranceCents(insuredAmount);
}

/** An insured amount in whole cents, however many decimals it is written with. Null when it is not one. */
function insuredCents(value: unknown) {
  if (typeof value !== "string") return null;
  const match = /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(value.trim());
  return match ? BigInt(match[1] + (match[2] ?? "").padEnd(2, "0")) : null;
}

/** Whether a bought shipment has the insurance asked for. One that asked for none, or for zero, always does. */
function isInsuredAsAsked(requestedAmount: string | null | undefined, shipment: EasyPostShipment) {
  const asked = insuredCents(requestedAmount || "0");
  return asked === 0n || (asked !== null && asked === insuredCents(shipment.insurance));
}

function validateProviderInsurance(
  requestedAmount: string | null | undefined,
  shipment: EasyPostShipment,
  providerMode: PostageProviderMode,
) {
  if (!isInsuredAsAsked(requestedAmount, shipment)) {
    throw new PostageLabelProviderError({
      kind: "capability",
      capability: "insurance",
      message: "EasyPost did not confirm the requested insurance amount.",
      providerName: "easypost",
      providerMode,
      // The label is bought all the same, so the error names it for its caller to give back.
      boughtLabel: {
        providerShipmentId: shipment.id,
        providerLabelId: shipment.postage_label?.id ?? shipment.id,
        trackingIdentifier: shipment.tracking_code || null,
      },
    });
  }
}

type EasyPostRate = Readonly<{
  id: string;
  carrier: string;
  service: string;
  rate: string;
  currency: string;
}>;

type EasyPostShipment = Readonly<{
  id: string;
  mode: PostageProviderMode;
  insurance?: string | null;
  reference?: string | null;
  rates?: readonly EasyPostRate[];
  selected_rate?: EasyPostRate | null;
  postage_label?: Readonly<{
    id?: string;
    label_url?: string;
    label_pdf_url?: string;
  }> | null;
  tracking_code?: string | null;
  tracker?: Readonly<{ public_url?: string | null }> | null;
  refund_status?: string | null;
}>;

type EasyPostAddressVerification = Readonly<{
  success?: boolean | null;
  errors?: readonly Readonly<{ message?: string | null; code?: string | null; field?: string | null }>[];
  details?: Readonly<{
    latitude?: number | null;
    longitude?: number | null;
  }> | null;
}>;

type EasyPostAddress = Readonly<{
  id?: string;
  mode?: PostageProviderMode;
  name?: string | null;
  company?: string | null;
  street1?: string | null;
  street2?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
  verifications?: Readonly<{
    delivery?: EasyPostAddressVerification | null;
    zip4?: EasyPostAddressVerification | null;
  }> | null;
}>;

type EasyPostWebhookEvent = Readonly<{
  id?: unknown;
  object?: unknown;
  mode?: unknown;
  description?: unknown;
  status?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  result?: Readonly<{
    id?: unknown;
    object?: unknown;
    mode?: unknown;
    tracking_code?: unknown;
    status?: unknown;
    status_detail?: unknown;
    public_url?: unknown;
    shipment_id?: unknown;
    updated_at?: unknown;
  }>;
}>;

function mapPurchasedShipment(
  shipment: EasyPostShipment,
  fallbackRate: EasyPostRate | null,
  providerMode: PostageProviderMode,
) {
  const label = shipment.postage_label;
  const labelDocumentUrl = label?.label_pdf_url ?? label?.label_url;
  if (!labelDocumentUrl) {
    throw providerCapabilityError(
      "label-document",
      "EasyPost did not return a label PDF for this shipment.",
      providerMode,
    );
  }
  if (!shipment.tracking_code) {
    throw providerCapabilityError(
      "tracking",
      "EasyPost did not return a tracking number for this shipment.",
      providerMode,
    );
  }

  return {
    providerName: "easypost",
    providerMode: shipment.mode ?? providerMode,
    providerShipmentId: shipment.id,
    providerLabelId: label?.id ?? shipment.id,
    providerRateId: shipment.selected_rate?.id ?? fallbackRate?.id ?? null,
    carrierName: shipment.selected_rate?.carrier ?? fallbackRate?.carrier ?? "USPS",
    serviceLevel: shipment.selected_rate?.service ?? fallbackRate?.service ?? "USPS",
    labelReference: label?.id ?? shipment.id,
    labelDocumentUrl,
    trackingIdentifier: shipment.tracking_code,
    publicTrackingUrl: easyPostTrackingPublicUrl(shipment.tracker?.public_url),
    postageAmountCents: moneyToCents(shipment.selected_rate?.rate ?? fallbackRate?.rate),
    postageCurrency: shipment.selected_rate?.currency ?? fallbackRate?.currency ?? "USD",
    purchasedAt: new Date().toISOString(),
  };
}

/** What a shipment says of its refund; null when none was asked for. */
function shipmentRefund(shipment: EasyPostShipment | null): UspsShipmentRefund | null {
  switch (shipment?.refund_status) {
    case "submitted":
    case "refunded":
      return { status: shipment.refund_status, refundReference: shipment.id };
    // EasyPost's two refusals: the carrier said no, or this label cannot be refunded at all.
    case "rejected":
    case "not_applicable":
      return { status: "rejected", refundReference: shipment.id };
    default:
      return null;
  }
}

/** A shipment that has a label is bought, whether or not its tracking number is back yet. */
function mapBoughtShipment(shipment: EasyPostShipment, providerMode: PostageProviderMode): BoughtPostageLabel {
  const label = shipment.postage_label;
  return {
    providerName: "easypost",
    providerMode: shipment.mode ?? providerMode,
    providerShipmentId: shipment.id,
    providerLabelId: label?.id ?? shipment.id,
    carrierName: shipment.selected_rate?.carrier ?? "USPS",
    serviceLevel: shipment.selected_rate?.service ?? "USPS",
    labelDocumentUrl: label?.label_pdf_url ?? label?.label_url ?? null,
    trackingIdentifier: shipment.tracking_code || null,
    publicTrackingUrl: easyPostTrackingPublicUrl(shipment.tracker?.public_url),
    postageAmountCents: labelCents(shipment.selected_rate?.rate, shipment.insurance),
    postageCurrency: shipment.selected_rate?.currency ?? null,
    purchasedAt: new Date().toISOString(),
  };
}

function postageAddressFromEasyPost(address: EasyPostAddress, fallback: PostageAddress): PostageAddress {
  return {
    name: normalizeOptionalText(address.name) ?? fallback.name,
    company: normalizeOptionalText(address.company),
    street1: normalizeOptionalText(address.street1) ?? fallback.street1,
    street2: normalizeOptionalText(address.street2),
    city: normalizeOptionalText(address.city) ?? fallback.city,
    state: normalizeOptionalText(address.state) ?? fallback.state,
    postalCode: normalizeOptionalText(address.zip) ?? fallback.postalCode,
    country: normalizeOptionalText(address.country) ?? fallback.country,
    phone: normalizeOptionalText(address.phone) ?? fallback.phone ?? null,
    email: normalizeOptionalText(address.email) ?? fallback.email ?? null,
  };
}

function normalizedComparableAddress(address: PostageAddress) {
  return {
    street1: address.street1.trim().toLocaleUpperCase("en-US"),
    street2: (address.street2 ?? "").trim().toLocaleUpperCase("en-US"),
    city: address.city.trim().toLocaleUpperCase("en-US"),
    state: address.state.trim().toLocaleUpperCase("en-US"),
    postalCode: address.postalCode.trim().toLocaleUpperCase("en-US"),
    country: address.country.trim().toLocaleUpperCase("en-US"),
  };
}

function addressesMatch(left: PostageAddress, right: PostageAddress) {
  return JSON.stringify(normalizedComparableAddress(left)) === JSON.stringify(normalizedComparableAddress(right));
}

function verificationMessages(verification: EasyPostAddressVerification | null | undefined) {
  return (verification?.errors ?? []).flatMap((error) => {
    const message = normalizeOptionalText(error.message);
    const code = normalizeOptionalText(error.code);
    return message ? [`${code ? `${code}: ` : ""}${message}`] : [];
  });
}

function mapAddressVerification(
  address: EasyPostAddress,
  requestedAddress: PostageAddress,
  providerMode: PostageProviderMode,
): AddressVerificationResult {
  const normalizedAddress = postageAddressFromEasyPost(address, requestedAddress);
  const delivery = address.verifications?.delivery ?? null;
  const messages = verificationMessages(delivery);
  const checkedAt = new Date().toISOString();
  if (delivery?.success === true) {
    const corrected = !addressesMatch(requestedAddress, normalizedAddress);
    return {
      providerName: "easypost",
      providerMode: address.mode ?? providerMode,
      status: corrected ? "corrected" : "verified",
      checkedAt,
      address: normalizedAddress,
      suggestedAddress: corrected ? normalizedAddress : null,
      messages,
    };
  }

  const messageText = messages.join(" ").toLocaleLowerCase("en-US");
  const undeliverable =
    messageText.includes("undeliverable") ||
    messageText.includes("not deliverable") ||
    messageText.includes("invalid") ||
    messageText.includes("does not exist");

  return {
    providerName: "easypost",
    providerMode: address.mode ?? providerMode,
    status: undeliverable ? "undeliverable" : "unverified",
    checkedAt,
    address: requestedAddress,
    suggestedAddress: addressesMatch(requestedAddress, normalizedAddress) ? null : normalizedAddress,
    messages,
  };
}

/** EasyPost's names, in lower case, for the USPS services Fulfillment asks for by another name. */
const uspsServices: Readonly<Record<string, string>> = {
  usps_ground_advantage: "groundadvantage",
  usps_priority: "priority",
  priority_express: "express",
  media_mail: "mediamail",
  usps_first: "first",
  usps_first_class_mail: "first",
};

function uspsService(serviceLevel: string): string {
  const name = serviceLevel.trim().toLowerCase();
  return uspsServices[name] ?? name;
}

export function createEasyPostPostageLabelProvider(
  options: Readonly<{
    apiKey: string;
    apiBaseUrl?: string;
    mode?: PostageProviderMode;
    /** Quotes and buys shipments with a reviewed price with a live key too, for real money. */
    liveShipments?: boolean;
    fetch?: typeof globalThis.fetch;
  }>,
): PostageLabelProvider {
  const apiBaseUrl = options.apiBaseUrl ?? "https://api.easypost.com/v2";
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const authorization = `Basic ${globalThis.btoa(`${options.apiKey}:`)}`;
  const providerMode = options.mode ?? "test";

  async function easyPostRequest<T>(path: string, init: RequestInit = {}, unboughtCodes?: ReadonlySet<string>) {
    const response = await fetchImpl(`${apiBaseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
        ...init.headers,
      },
    });
    return parseEasyPostResponse<T>(response, providerMode, unboughtCodes);
  }

  /** Runs a step that buys nothing, so whatever stops it leaves nothing bought. */
  async function beforeBuying<T>(step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (error) {
      const known = error instanceof PostageLabelProviderError ? error : null;
      // A plain Error is this adapter's own check of the request; anything else is a failed connection.
      const explained = known ?? (error instanceof Error && error.name === "Error" ? error : null);
      throw new PostageLabelProviderError({
        kind: known?.kind ?? "provider",
        capability: known?.capability,
        message: explained?.message ?? "EasyPost did not answer. Nothing was bought.",
        providerName: "easypost",
        providerMode,
        nothingBought: true,
        cause: error,
      });
    }
  }

  /** A refund is asked for under a one-minute claim, so its calls end well inside it. */
  const refundTimeout = () => AbortSignal.timeout(15_000);

  /** One lookup that never answers must not hold up the job that settles the other labels. */
  const recoveryTimeout = () => AbortSignal.timeout(15_000);

  const shipmentPath = (providerShipmentId: string) => `/shipments/${encodeURIComponent(providerShipmentId)}`;

  /** Jobs store and log this error's message, so it never repeats EasyPost's own text. */
  const unclearRefund = (httpStatus: number, code: string | null = null) =>
    new PostageLabelProviderError({
      kind: "provider",
      message: `EasyPost did not say how the refund stands (status ${httpStatus}).`,
      providerName: "easypost",
      providerMode,
      providerCode: loggableCode(code),
      httpStatus,
    });

  const refusedRefund = async (response: Response) =>
    unclearRefund(response.status, easyPostErrorCode(await response.json().catch(() => null)));

  /**
   * How the refund stands by a successful answer about this shipment, or null when it names none. An answer
   * that cannot be read, is about something else or uses an unknown word throws: it is not "no refund".
   */
  async function answeredRefund(response: Response, providerShipmentId: string) {
    const shipment = (await response.json().catch(() => null)) as EasyPostShipment | null;
    const refund = shipmentRefund(shipment);
    if (shipment?.id !== providerShipmentId || (!refund && (shipment.refund_status ?? null) !== null)) {
      throw unclearRefund(response.status);
    }
    return { refund, shipment };
  }

  const refundFetch = (path: string, method: "GET" | "POST") =>
    fetchImpl(`${apiBaseUrl}${path}`, {
      method,
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      signal: refundTimeout(),
    });

  async function readRefund(providerShipmentId: string) {
    const response = await refundFetch(shipmentPath(providerShipmentId), "GET");
    if (!response.ok) throw await refusedRefund(response);
    return (await answeredRefund(response, providerShipmentId)).refund;
  }

  /** Asks for a label's money back. Throws unless EasyPost accepted the request or clearly refused it. */
  async function requestRefund(providerShipmentId: string) {
    const response = await refundFetch(`${shipmentPath(providerShipmentId)}/refund`, "POST");
    if (response.ok) {
      return { ...(await answeredRefund(response, providerShipmentId)), httpStatus: response.status };
    }
    const refusal = await refusedRefund(response);
    // A request that arrived twice may be refused although the first one stands.
    const standing = await readRefund(providerShipmentId);
    const refund: UspsShipmentRefund | null =
      standing ?? (response.status === 422 ? { status: "rejected", refundReference: null } : null);
    if (!refund) throw refusal;
    return { refund, shipment: null, httpStatus: response.status };
  }

  const liveShipments = options.liveShipments === true;

  /** Refuses to quote or buy with a live key where that is not turned on, before EasyPost is asked. */
  function requireSellable() {
    if (providerMode !== "test" && !liveShipments) {
      throw new PostageLiveModeError({
        message: "Live labels are not turned on here.",
        providerName: "easypost",
        providerMode,
      });
    }
  }

  /** Refuses a shipment that says it is in another mode than this key, or in none. */
  function requireOwnMode(shipment: EasyPostShipment) {
    if (shipment.mode !== providerMode) {
      throw new PostageLiveModeError({
        message: "The shipment is not in this postage account's mode.",
        providerName: "easypost",
        providerMode,
      });
    }
  }

  async function createRatedShipment(
    request: Omit<Parameters<PostageLabelProvider["purchaseUspsLabel"]>[0], "idempotencyKey"> &
      Readonly<{ idempotencyKey: string | null }>,
    signal?: AbortSignal,
  ) {
    const shipment = await easyPostRequest<EasyPostShipment>("/shipments", {
      method: "POST",
      signal,
      body: JSON.stringify({
        shipment: {
          ...(request.idempotencyKey ? { reference: request.idempotencyKey } : {}),
          to_address: normalizeAddress(request.recipient),
          from_address: normalizeAddress(request.sender),
          parcel: normalizePackage(request.package),
          options: {
            label_format: "PDF",
            ...(request.labelSize ? { label_size: request.labelSize } : {}),
            ...(request.deliveryConfirmation === "signature" ? { delivery_confirmation: "SIGNATURE" } : {}),
          },
        },
      }),
    });
    const service = uspsService(request.serviceLevel);
    const uspsRates = (shipment.rates ?? []).filter((rate) => rate.carrier.toLowerCase() === "usps");
    const selectedRate = uspsRates.find((rate) => rate.service.toLowerCase() === service) ?? null;

    if (!selectedRate) {
      throw providerCapabilityError(
        uspsRates.length === 0 ? "usps-rate" : "usps-service-level",
        uspsRates.length === 0
          ? "No USPS rates were returned for this shipment."
          : `USPS service level ${request.serviceLevel} is not available for this shipment.`,
        providerMode,
      );
    }
    return { shipment, selectedRate };
  }

  return {
    providerName: "easypost",
    providerMode,
    liveShipments,
    async verifyAddress(request) {
      const requestedAddress = request.address;
      const address = await easyPostRequest<EasyPostAddress>("/addresses", {
        method: "POST",
        body: JSON.stringify({
          address: {
            ...normalizeAddress(requestedAddress),
            verify: ["delivery"],
          },
        }),
      });

      return mapAddressVerification(address, requestedAddress, providerMode);
    },
    async quoteUspsLabel(request) {
      requireSellable();
      // Creating a shipment returns its rates and buys nothing.
      const { shipment, selectedRate } = await createRatedShipment({ ...request, idempotencyKey: null });
      requireOwnMode(shipment);
      const cents = labelCents(selectedRate.rate, request.insuranceAmount);
      if (cents === null) {
        throw providerCapabilityError("usps-rate", "EasyPost returned a USPS rate without an amount.", providerMode);
      }
      return {
        providerName: "easypost",
        providerMode,
        carrierName: selectedRate.carrier,
        serviceLevel: selectedRate.service,
        postageAmountCents: cents,
        postageCurrency: selectedRate.currency,
      };
    },
    async purchaseUspsLabel(request) {
      const { shipment, selectedRate } = await beforeBuying(async () => {
        const rated = await createRatedShipment(request, AbortSignal.timeout(15_000));
        // A key of the other mode than the one set here would buy with real money, or buy a label nobody can use.
        // Where EasyPost names neither mode there is nothing to compare, and the label is bought.
        if (asPostageProviderMode(rated.shipment.mode)) requireOwnMode(rated.shipment);
        return rated;
      });

      // Ends inside the caller's one-minute claim. Whether it bought is then for the recovery to find
      // out. A return label's caller holds no such claim, so its purchase waits for the answer.
      const forReturn = request.subjectKind === "return-shipment";
      const purchased = await easyPostRequest<EasyPostShipment>(
        `/shipments/${shipment.id}/buy`,
        {
          method: "POST",
          signal: forReturn ? undefined : AbortSignal.timeout(40_000),
          body: JSON.stringify({
            rate: { id: selectedRate.id },
            ...(request.insuranceAmount ? { insurance: request.insuranceAmount } : {}),
          }),
        },
        // Return labels only: they carry no insurance, which EasyPost could refuse after buying the postage, and
        // no seller is shown the refusal, which may be about our own EasyPost account.
        forReturn && !request.insuranceAmount ? refusedBuyCodes : undefined,
      );

      validateProviderInsurance(request.insuranceAmount, purchased, providerMode);
      return mapPurchasedShipment(purchased, selectedRate, providerMode);
    },
    async recoverPurchasedUspsLabel(request) {
      const response = await fetchImpl(`${apiBaseUrl}/shipments/${encodeURIComponent(request.idempotencyKey)}`, {
        method: "GET",
        signal: recoveryTimeout(),
        headers: {
          Authorization: authorization,
          "Content-Type": "application/json",
        },
      });
      let shipment: EasyPostShipment | undefined;
      if (response.status === 404) {
        // A wrong address answers 404 as well, so the account's latest purchases have to be readable
        // and must not hold it either.
        const recent = await easyPostRequest<{ shipments: readonly EasyPostShipment[] }>("/shipments?page_size=100", {
          method: "GET",
          signal: recoveryTimeout(),
        });
        shipment = recent.shipments.find((candidate) => candidate.reference === request.idempotencyKey);
      } else {
        shipment = await parseEasyPostResponse<EasyPostShipment>(response, providerMode);
        // An answer that is no shipment, such as one cut off, does not say that nothing was bought.
        if (typeof shipment?.id !== "string") {
          throw new PostageLabelProviderError({
            kind: "provider",
            message: "EasyPost's answer about this label could not be read.",
            providerName: "easypost",
            providerMode,
          });
        }
      }
      if (!shipment?.postage_label) {
        return null;
      }
      validateProviderInsurance(request.insuranceAmount, shipment, providerMode);
      return mapPurchasedShipment(shipment, shipment.selected_rate ?? null, providerMode);
    },
    async createUspsShipment(request) {
      requireSellable();
      const { shipment } = await createRatedShipment(request);
      requireOwnMode(shipment);
      return { providerName: "easypost", providerMode, providerShipmentId: shipment.id };
    },
    async buyUspsShipment(request) {
      const path = `/shipments/${encodeURIComponent(request.providerShipmentId)}`;
      const boughtAsAsked = (bought: EasyPostShipment) => {
        validateProviderInsurance(request.insuranceAmount, bought, providerMode);
        return mapBoughtShipment(bought, providerMode);
      };
      const shipment = await easyPostRequest<EasyPostShipment>(path, { method: "GET" });
      // Everything below is checked before /buy, so a refusal here has bought nothing.
      requireOwnMode(shipment);
      if (shipment.postage_label) return boughtAsAsked(shipment);
      requireSellable();
      const service = uspsService(request.serviceLevel);
      const rate = (shipment.rates ?? []).find(
        (candidate) => candidate.carrier.toLowerCase() === "usps" && candidate.service.toLowerCase() === service,
      );
      if (!rate) {
        throw providerCapabilityError(
          "usps-service-level",
          `USPS service level ${request.serviceLevel} is not available for this shipment.`,
          providerMode,
        );
      }
      const cents = labelCents(rate.rate, request.insuranceAmount);
      if (rate.currency !== request.maxPostage.currency || cents === null || cents > request.maxPostage.amountCents) {
        throw new PostageRateChangedError({
          message: "The USPS rate is not the reviewed price.",
          quotedAmountCents: request.maxPostage.amountCents,
          currentAmountCents: rate.currency === request.maxPostage.currency ? cents : null,
          providerName: "easypost",
          providerMode,
        });
      }
      const response = await fetchImpl(`${apiBaseUrl}${path}/buy`, {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({
          rate: { id: rate.id },
          ...(request.insuranceAmount ? { insurance: request.insuranceAmount } : {}),
        }),
      });
      const body = (await response.json().catch(() => null)) as EasyPostShipment | null;
      if (response.ok && body?.postage_label) return boughtAsAsked(body);
      // EasyPost never buys one shipment twice: its Errors Guide documents SHIPMENT.POSTAGE.EXISTS
      // for a shipment already bought and SHIPMENT.PURCHASE.IN_PROGRESS for one being bought. For
      // one already bought, its label is the answer; anything else stays unknown to the caller.
      if (easyPostErrorCode(body) === "SHIPMENT.POSTAGE.EXISTS") {
        const bought = await easyPostRequest<EasyPostShipment>(path, { method: "GET" });
        if (bought.postage_label) return boughtAsAsked(bought);
      }
      throw new PostageLabelProviderError({
        kind: "provider",
        message: response.ok ? "EasyPost did not return the bought label." : getEasyPostErrorMessage(body),
        providerName: "easypost",
        providerMode,
      });
    },
    async retrieveUspsShipment(request) {
      const shipment = await easyPostRequest<EasyPostShipment>(
        `/shipments/${encodeURIComponent(request.providerShipmentId)}`,
        { method: "GET", signal: recoveryTimeout() },
      );
      if (!shipment.postage_label) return null;
      const refund = shipmentRefund(shipment)?.status;
      return {
        ...mapBoughtShipment(shipment, providerMode),
        ...(refund ? { refund } : {}),
        ...(isInsuredAsAsked(request.insuranceAmount, shipment) ? {} : { lacksInsurance: true as const }),
      };
    },
    async refundUspsShipment(request) {
      const known = await readRefund(request.providerShipmentId);
      if (known) return known;
      const { refund, httpStatus } = await requestRefund(request.providerShipmentId);
      if (refund) return refund;
      throw unclearRefund(httpStatus);
    },
    readUspsShipmentRefund: (request) => readRefund(request.providerShipmentId),
    async readLabelDocument(request) {
      const refused = (message: string) =>
        new PostageLabelProviderError({ kind: "provider", message, providerName: "easypost", providerMode });
      const location = easyPostLabelDocumentLocation(request.labelDocumentUrl);
      if (!location) throw refused("EasyPost does not keep label documents there.");
      // A stored file: no API key is sent, nothing is bought, and a redirect elsewhere is refused.
      const response = await fetchImpl(location, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
      const limit = Math.min(request.maxBytes ?? maxLabelDocumentBytes, maxLabelDocumentBytes);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw refused("EasyPost did not return the label document.");
      }
      if (Number(response.headers.get("content-length") ?? 0) > limit) {
        await response.body?.cancel().catch(() => {});
        throw refused("The label document is too large.");
      }
      const bytes = await readAtMost(response, limit);
      if (!bytes) throw refused("The label document is too large.");
      const contentType = labelDocumentType(bytes);
      if (!contentType) throw refused("The label document is not a PDF or an image.");
      return { contentType, bytes };
    },
    async voidLabel(request) {
      const { refund, shipment } = await requestRefund(request.providerShipmentId);
      return {
        providerName: "easypost",
        providerMode: shipment?.mode ?? providerMode,
        refundReference: refund ? refund.refundReference : request.providerShipmentId,
        // An accepted request that names no status has been submitted.
        refundStatus: refund?.status ?? "submitted",
        voidedAt: new Date().toISOString(),
      };
    },
  };
}

export function createEasyPostPostageWebhookGateway(
  options: Readonly<{
    webhookSecret?: string | null;
    requireSignature?: boolean;
    timestampToleranceMinutes?: number;
    now?: () => Date;
  }> = {},
): PostageProviderWebhookGateway {
  const now = options.now ?? (() => new Date());
  const requireSignature = options.requireSignature ?? true;

  return {
    async processPostageProviderWebhook(input) {
      if (requireSignature) {
        verifyEasyPostWebhookSignature({
          ...input,
          webhookSecret: options.webhookSecret,
          timestampToleranceMinutes: options.timestampToleranceMinutes,
          now,
        });
      }

      const payload = JSON.parse(input.rawBody) as EasyPostWebhookEvent;
      return normalizeEasyPostWebhookEvent(payload, now().toISOString());
    },
  };
}

export function verifyEasyPostWebhookSignature(
  input: Readonly<{
    rawBody: string;
    method: string;
    path: string;
    headers: Headers;
    webhookSecret?: string | null;
    timestampToleranceMinutes?: number;
    now?: () => Date;
  }>,
) {
  const webhookSecret = normalizeOptionalText(input.webhookSecret);
  if (!webhookSecret) {
    throw new Error("EasyPost webhook secret is required.");
  }

  const timestamp = requireHeader(input.headers, "x-timestamp");
  const signedPath = requireHeader(input.headers, "x-path");
  if (signedPath !== input.path) {
    throw new Error("EasyPost webhook signed path does not match the request path.");
  }

  assertFreshEasyPostWebhookTimestamp(timestamp, input.timestampToleranceMinutes, input.now ?? (() => new Date()));
  const signature = parseEasyPostHmacSignature(requireHeader(input.headers, "x-hmac-signature-v2"));
  const signedPayload = `${timestamp}${input.method.toUpperCase()}${signedPath}${input.rawBody}`;
  const expected = createHmac("sha256", webhookSecret).update(signedPayload, "utf8").digest("hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  const receivedBuffer = Buffer.from(signature, "hex");
  if (expectedBuffer.length !== receivedBuffer.length || !timingSafeEqual(expectedBuffer, receivedBuffer)) {
    throw new Error("EasyPost webhook signature verification failed.");
  }
}

function normalizeEasyPostWebhookEvent(
  payload: EasyPostWebhookEvent,
  receivedAt: string,
): PostageProviderWebhookEvent | null {
  const providerEventId = normalizeOptionalText(asString(payload.id));
  const description = normalizeOptionalText(asString(payload.description));
  const result = payload.result;
  if (!providerEventId || !description || !result) {
    return null;
  }

  const resultObject = normalizeOptionalText(asString(result.object));
  const resultId = normalizeOptionalText(asString(result.id));
  const providerMode = asPostageProviderMode(result.mode) ?? asPostageProviderMode(payload.mode) ?? "test";
  const occurredAt =
    normalizeOptionalText(asString(result.updated_at)) ??
    normalizeOptionalText(asString(payload.updated_at)) ??
    normalizeOptionalText(asString(payload.created_at)) ??
    receivedAt;

  if (description.startsWith("tracker.") && resultObject === "Tracker" && resultId) {
    return {
      providerEventId,
      providerName: "easypost",
      providerMode,
      eventKind: "tracking-status",
      providerObjectReference: resultId,
      providerShipmentId: normalizeOptionalText(asString(result.shipment_id)),
      trackingIdentifier: normalizeOptionalText(asString(result.tracking_code)),
      status: normalizeOptionalText(asString(result.status)),
      statusDetail: normalizeOptionalText(asString(result.status_detail)),
      message: normalizeOptionalText(asString(result.public_url)),
      occurredAt,
      receivedAt,
      payload,
    };
  }

  if (description.startsWith("refund.") && resultId) {
    return {
      providerEventId,
      providerName: "easypost",
      providerMode,
      eventKind: "refund-status",
      providerObjectReference: resultId,
      providerShipmentId: normalizeOptionalText(asString(result.shipment_id)),
      trackingIdentifier: normalizeOptionalText(asString(result.tracking_code)),
      status: normalizeOptionalText(asString(result.status)),
      occurredAt,
      receivedAt,
      payload,
    };
  }

  return {
    providerEventId,
    providerName: "easypost",
    providerMode,
    eventKind: "provider-event",
    providerObjectReference: resultId ?? providerEventId,
    status: normalizeOptionalText(asString(payload.status)),
    occurredAt,
    receivedAt,
    payload,
  };
}

function requireHeader(headers: Headers, name: string) {
  const value = normalizeOptionalText(headers.get(name));
  if (!value) {
    throw new Error(`EasyPost webhook header '${name}' is required.`);
  }

  return value;
}

function parseEasyPostHmacSignature(value: string) {
  const prefix = "hmac-sha256-hex=";
  const normalized = value.toLowerCase();
  const signature = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
  if (!/^[a-f0-9]{64}$/.test(signature)) {
    throw new Error("EasyPost webhook signature format is invalid.");
  }

  return signature;
}

function assertFreshEasyPostWebhookTimestamp(value: string, toleranceMinutes = 1, now: () => Date) {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error("EasyPost webhook timestamp format is invalid.");
  }

  const toleranceMs = Math.max(0, Math.min(toleranceMinutes, 60)) * 60_000;
  const deltaMs = now().getTime() - parsed;
  if (deltaMs > toleranceMs || deltaMs < -30_000) {
    throw new Error("EasyPost webhook timestamp is outside the allowed tolerance.");
  }
}

function asString(value: unknown) {
  return typeof value === "string" ? value : null;
}

function asPostageProviderMode(value: unknown): PostageProviderMode | null {
  return value === "production" || value === "test" ? value : null;
}
