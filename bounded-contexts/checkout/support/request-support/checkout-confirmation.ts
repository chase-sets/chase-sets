import { createInternalAuthRequestApiClient } from "@chase-sets/auth/server";
import { createOrderingRequestApiClient } from "@chase-sets/ordering/server";
import { createPaymentsRequestApiClient, hasPaymentsFreshReadAfterWriteSource } from "@chase-sets/payments/server";
import { createMarketplaceRequestApiClient, MarketplaceApiError } from "@chase-sets/marketplace/server";
import { createInventoryRequestApiClient, inventoryMutationAttemptFromSource } from "@chase-sets/inventory/server";
import {
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  decodeFreshWriteReceipt,
  readApiErrorCode,
  readFreshWriteToken,
} from "@chase-sets/http/responses";
import type { AgenticProcessorPaymentInput } from "@chase-sets/payment-processing";
import {
  checkoutSessionSourceCreatesOrders,
  toOrderingSourceForCheckoutOrderCreation,
} from "@chase-sets/checkout-order-source";
import { checkoutHoldLines } from "../../features/sessions/domain/fulfillment-preview";
import type { CheckoutSessionRow } from "../../features/sessions/read-model/queries";
import { CheckoutDomainError } from "../runtime-support/common";
import type { GuestContactAuthority } from "./guest-contact-authority";
export { normalizeRequestedBalanceCreditAmount } from "./balance-credit";
export { isPaymentConfirmationTokenId } from "@chase-sets/payments/server";

export type { GuestContactAuthority } from "./guest-contact-authority";
export type { CheckoutFulfillmentPreview } from "@chase-sets/ordering/server";

const UNREADABLE_GUEST_CONTACT: GuestContactAuthority = { state: "indeterminate", reason: "unreadable" };

/** A guest checkout can order and pay only once Auth holds its contact. */
export function requiresBoundGuestContact(actor: Readonly<{ roleKey?: string | null }> | null | undefined) {
  return actor?.roleKey === "guest-buyer";
}

function ownContactField(body: object, key: "contactEmail" | "contactName"): string | null | undefined {
  if (!Object.hasOwn(body, key)) {
    return undefined;
  }
  const value: unknown = (body as Record<string, unknown>)[key];
  if (value === null) {
    return null;
  }
  return typeof value === "string" ? value.trim() : undefined;
}

/**
 * Reads Auth's answer for the guest's own contact (the read and the bind alike). Auth always sends
 * both fields, each a string or null; a body without both, or of any other shape, is unreadable, so
 * a malformed answer passes as neither bound nor unbound. Explicit nulls or blanks are unbound.
 */
export function guestContactAuthorityFromOwnContact(body: unknown): GuestContactAuthority {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return UNREADABLE_GUEST_CONTACT;
  }
  const contactEmail = ownContactField(body, "contactEmail");
  const contactName = ownContactField(body, "contactName");
  if (contactEmail === undefined || contactName === undefined) {
    return UNREADABLE_GUEST_CONTACT;
  }
  return contactEmail && contactName ? { state: "bound", contactEmail, contactName } : { state: "unbound" };
}

export function guestContactAuthorityFromReadError(error: unknown): GuestContactAuthority {
  return { state: "indeterminate", reason: authErrorStatus(error) === 429 ? "rate-limited" : "unreadable" };
}

/**
 * Reads the guest's own contact from Auth (`GET /guest-checkout/contact`), which only the internal
 * client may call. It has limiters of its own, so a checkout's renders spend none of the claim flow's.
 */
export async function readGuestContactAuthorityThroughAuth(request: Request): Promise<GuestContactAuthority> {
  try {
    return guestContactAuthorityFromOwnContact(
      await createInternalAuthRequestApiClient(request).getGuestCheckoutContact<unknown>(),
    );
  } catch (error) {
    return guestContactAuthorityFromReadError(error);
  }
}

/** How a guest's contact save ended. Only `bound` lets the checkout continue. */
export type GuestContactBindResult =
  | Readonly<{ outcome: "bound"; authority: Extract<GuestContactAuthority, { state: "bound" }> }>
  | Readonly<{ outcome: "sign-in-required" | "invalid" | "retry-later" | "locked" }>;

function authErrorStatus(error: unknown) {
  return error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : null;
}

function authErrorCode(error: unknown) {
  if (!(error instanceof Error) || !("body" in error)) {
    return null;
  }
  const body = error.body;
  if (!body || typeof body !== "object" || !("error" in body)) {
    return null;
  }
  const detail = body.error;
  return detail && typeof detail === "object" && "code" in detail && typeof detail.code === "string"
    ? detail.code
    : null;
}

/**
 * Binds a guest's contact through Auth's internal route. Auth spends its contact limiter before it
 * validates the body, so an empty name or email is refused here without a call.
 */
export async function bindGuestContactThroughAuth(
  request: Request,
  input: Readonly<{ email: string; displayName: string }>,
): Promise<GuestContactBindResult> {
  const email = input.email.trim().toLowerCase();
  const displayName = input.displayName.trim();
  if (!email || !displayName || !email.includes("@")) {
    return { outcome: "invalid" };
  }
  try {
    const bound = await createInternalAuthRequestApiClient(request).bindGuestCheckoutContact<unknown>({
      email,
      displayName,
    });
    const authority = guestContactAuthorityFromOwnContact(bound);
    return authority.state === "bound" ? { outcome: "bound", authority } : { outcome: "retry-later" };
  } catch (error) {
    const status = authErrorStatus(error);
    const code = authErrorCode(error);
    if (status === 409 && code === "account_sign_in_required") {
      return { outcome: "sign-in-required" };
    }
    if (status === 409 && code === "guest_contact_locked") {
      return { outcome: "locked" };
    }
    if (status === 400) {
      return { outcome: "invalid" };
    }
    // A limiter refusal, or a save whose outcome is unknown: the guest keeps the values and tries
    // again; an identical retry is idempotent in Auth.
    return { outcome: "retry-later" };
  }
}

export async function readCheckoutPaymentStartThroughPayments(request: Request, sessionId: string) {
  try {
    return await createPaymentsRequestApiClient(request).getCheckoutPaymentStart(sessionId);
  } catch {
    return { state: "ambiguous" as const };
  }
}

export type CheckoutInventoryReservation = Readonly<{
  holdId: string;
  lineKey: string;
  sellerAccountId: string;
  inventoryItemId: string;
  quantity: number;
  expiresAt: string;
  extensionCount: number;
  status: "active" | "expired" | "converted" | "released";
}>;

export type CheckoutInventoryReservationUnavailableLine = Readonly<{
  lineKey: string;
  sellerAccountId: string;
  inventoryItemId: string;
  catalogItemId: string;
  productId: string;
  itemTitle: string;
  productSummary: string | null;
  quantity: number;
  reason: "reserved-by-another-buyer";
}>;

export type CheckoutInventoryReservationAttempt = Readonly<{
  reservations: readonly CheckoutInventoryReservation[];
  unavailableLines: readonly CheckoutInventoryReservationUnavailableLine[];
}>;

function parseOrderIds(value: unknown) {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

const defaultPaymentStartReadinessRetry = {
  // Payment start waits on a chained handoff after Ordering order creation:
  // Inventory reserves stock, Ordering records pending-payment, then Payments
  // projects the updated order input. The default covers that multi-context
  // readiness path without changing Payments' strict payment-ready rule.
  maxAttempts: 24,
  delayMs: 500,
} as const;

const paymentOrderReadinessPendingCodes = new Set(["order_input_not_ready", "order_not_payment_ready"]);

type PaymentStartReadinessRetryOptions = Readonly<{
  maxAttempts?: number;
  delayMs?: number;
}>;

function responseLikeErrorStatus(error: unknown) {
  return typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
    ? error.status
    : null;
}

function responseLikeErrorBody(error: unknown) {
  return typeof error === "object" && error !== null && "body" in error ? (error as { body?: unknown }).body : null;
}

function paymentOrderReadinessIsPending(error: unknown) {
  const status = responseLikeErrorStatus(error);
  const code = readApiErrorCode(responseLikeErrorBody(error));

  if (status === 503 && code === "projection_freshness_timeout") {
    return true;
  }

  return status === 400 && paymentOrderReadinessPendingCodes.has(code ?? "");
}

function checkoutReservationIsUnavailable(error: unknown) {
  return (
    responseLikeErrorStatus(error) === 409 &&
    readApiErrorCode(responseLikeErrorBody(error)) === "checkout_reservation_unavailable"
  );
}

function reservationIsUsable(reservation: CheckoutInventoryReservation, nowMs: number) {
  if (reservation.status !== "active") {
    return false;
  }

  const expiresAtMs = Date.parse(reservation.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

function normalizeRetryAttemptCount(value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) {
    return defaultPaymentStartReadinessRetry.maxAttempts;
  }

  return Math.max(1, Math.floor(value));
}

function normalizeRetryDelayMs(value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) {
    return defaultPaymentStartReadinessRetry.delayMs;
  }

  return Math.max(0, Math.floor(value));
}

async function waitForPaymentStartRetry(delayMs: number) {
  if (delayMs <= 0) {
    return;
  }

  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

export async function createCheckoutOrdersThroughOrdering(
  request: Request,
  session: CheckoutSessionRow,
  options: Readonly<{
    fulfillmentPreviewRevision?: string | null;
    acknowledgedMaterialChanges?: boolean;
    checkoutReservations?: readonly CheckoutInventoryReservation[];
  }> = {},
) {
  if (!session.shipping_address) {
    throw new Error("Shipping destination is required before checkout can create purchases.");
  }

  if (!checkoutSessionSourceCreatesOrders(session.source_type)) {
    throw new Error("Offer intent submits a Marketplace offer and does not create orders during checkout.");
  }

  const orderingSourceType = toOrderingSourceForCheckoutOrderCreation(session.source_type);
  const orderingApi = createOrderingRequestApiClient(request);
  const preview = await orderingApi.previewCheckoutFulfillment({
    checkoutSessionId: session.session_id,
    sourceType: orderingSourceType,
    shippingOption: session.shipping_option,
    shippingAddress: session.shipping_address,
    optimizationGoal: session.optimization_goal,
    lines: session.lines,
  });
  const result = await orderingApi.createCheckoutOrders({
    checkoutSessionId: session.session_id,
    sourceType: orderingSourceType,
    shippingOption: session.shipping_option,
    shippingAddress: session.shipping_address,
    optimizationGoal: session.optimization_goal,
    fulfillmentPreviewRevision: options.fulfillmentPreviewRevision ?? preview.revision,
    acknowledgedMaterialChanges: options.acknowledgedMaterialChanges,
    checkoutReservations: options.checkoutReservations?.map((reservation) => ({
      holdId: reservation.holdId,
      sellerAccountId: reservation.sellerAccountId,
      inventoryItemId: reservation.inventoryItemId,
      quantity: reservation.quantity,
    })),
    lines: session.lines,
    authenticityCheckOptIn:
      session.authenticity_check_opt_in?.selected && session.authenticity_check_opt_in.quoteFingerprint
        ? { selected: true, quoteFingerprint: session.authenticity_check_opt_in.quoteFingerprint }
        : undefined,
  });

  return {
    orderIds: parseOrderIds((result as { orderIds?: unknown }).orderIds),
    readyLineKeys: preview.readyLineKeys,
    writeResult: result,
  };
}

async function recoverCheckoutInventoryWrite<T>(
  api: ReturnType<typeof createInventoryRequestApiClient>,
  attemptId: string,
  family: "hold-create" | "hold-release",
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : null;
    if (!(error instanceof TypeError) && status !== 408 && !(status !== null && status >= 500)) throw error;
    const receipt = await api.getMutationAttempt(attemptId).catch(() => null);
    if (receipt?.family === family) return receipt.result as T;
    throw new Error("Inventory reservation result is uncertain; check the original attempt before continuing.");
  }
}

export async function createCheckoutInventoryReservations(
  request: Request,
  session: CheckoutSessionRow,
  preview = session.fulfillment_preview_snapshot,
): Promise<CheckoutInventoryReservationAttempt> {
  if (!preview) {
    return { reservations: [], unavailableLines: [] };
  }

  const nowMs = Date.now();
  const existingByLine = new Map<string, CheckoutInventoryReservation[]>();
  for (const reservation of session.checkout_reservations) {
    const key = `${reservation.lineKey}|${reservation.sellerAccountId}|${reservation.inventoryItemId}`;
    existingByLine.set(key, [...(existingByLine.get(key) ?? []), reservation]);
  }
  const reservations: CheckoutInventoryReservation[] = [];
  const unavailableLines: CheckoutInventoryReservationUnavailableLine[] = [];

  for (const line of checkoutHoldLines(preview)) {
    const key = `${line.lineKey}|${line.sellerAccountId}|${line.inventoryItemId}`;
    const existingReservations = existingByLine.get(key) ?? [];
    const existingReservation = existingReservations.find((reservation) => reservationIsUsable(reservation, nowMs));
    if (existingReservation) {
      reservations.push(existingReservation);
      continue;
    }

    try {
      const reservationAttempt = existingReservations.length + 1;
      const mutationAttemptId = inventoryMutationAttemptFromSource(
        JSON.stringify([session.session_id, line.lineKey, line.inventoryItemId, reservationAttempt]),
        "checkout-reservation-create",
      );
      const inventoryApi = createInventoryRequestApiClient(request, { mutationAttemptId });
      const reservation = (await recoverCheckoutInventoryWrite(inventoryApi, mutationAttemptId, "hold-create", () =>
        inventoryApi.createCheckoutReservation({
          checkoutSessionId: session.session_id,
          lineKey: line.lineKey,
          sellerAccountId: line.sellerAccountId,
          inventoryItemId: line.inventoryItemId,
          quantity: line.quantity,
          reservationAttempt,
        }),
      )) as CheckoutInventoryReservation;
      reservations.push(reservation);
    } catch (error) {
      if (!checkoutReservationIsUnavailable(error)) {
        throw error;
      }

      unavailableLines.push({
        lineKey: line.lineKey,
        sellerAccountId: line.sellerAccountId,
        inventoryItemId: line.inventoryItemId,
        catalogItemId: line.catalogItemId,
        productId: line.productId,
        itemTitle: line.itemTitle,
        productSummary: line.productSummary,
        quantity: line.quantity,
        reason: "reserved-by-another-buyer",
      });
    }
  }

  return { reservations, unavailableLines };
}

export async function releaseCheckoutInventoryReservations(
  request: Request,
  session: CheckoutSessionRow,
): Promise<CheckoutInventoryReservation[]> {
  const released: CheckoutInventoryReservation[] = [];

  for (const reservation of session.checkout_reservations) {
    if (reservation.status !== "active") {
      continue;
    }

    const mutationAttemptId = inventoryMutationAttemptFromSource(
      JSON.stringify([session.session_id, reservation.holdId]),
      "checkout-reservation-release",
    );
    const inventoryApi = createInventoryRequestApiClient(request, { mutationAttemptId });
    const release = (await recoverCheckoutInventoryWrite(inventoryApi, mutationAttemptId, "hold-release", () =>
      inventoryApi.releaseCheckoutReservation(reservation.holdId, {
        checkoutSessionId: session.session_id,
        lineKey: reservation.lineKey,
      }),
    )) as Partial<CheckoutInventoryReservation>;

    released.push({
      holdId: String(release.holdId ?? reservation.holdId),
      sellerAccountId: String(release.sellerAccountId ?? reservation.sellerAccountId),
      inventoryItemId: String(release.inventoryItemId ?? reservation.inventoryItemId),
      lineKey: String(release.lineKey ?? reservation.lineKey),
      quantity: Number(release.quantity ?? reservation.quantity),
      expiresAt: String(release.expiresAt ?? reservation.expiresAt),
      extensionCount: Number(release.extensionCount ?? reservation.extensionCount),
      status: "released",
    });
  }

  return released;
}

export function previewCartFulfillmentThroughOrdering(
  request: Request,
  fetch: typeof globalThis.fetch,
  params: Parameters<ReturnType<typeof createOrderingRequestApiClient>["previewCheckoutFulfillment"]>[0],
) {
  return createOrderingRequestApiClient(request, { fetch }).previewCheckoutFulfillment(params);
}

export function previewCartFeesThroughPayments(
  request: Request,
  fetch: typeof globalThis.fetch,
  params: Parameters<ReturnType<typeof createPaymentsRequestApiClient>["previewCheckoutStatus"]>[0],
) {
  return createPaymentsRequestApiClient(request, { fetch }).previewCheckoutStatus(params);
}

export async function previewBuyNowCheckoutSupplyThroughOrdering(
  request: Request,
  params: Readonly<{
    checkoutSessionId: string;
    shippingOption: CheckoutSessionRow["shipping_option"];
    optimizationGoal: CheckoutSessionRow["optimization_goal"];
    line: CheckoutSessionRow["lines"][number];
    shippingAddress?: CheckoutSessionRow["shipping_address"];
  }>,
) {
  const orderingApi = createOrderingRequestApiClient(request);
  return orderingApi.previewCheckoutFulfillment({
    checkoutSessionId: params.checkoutSessionId,
    sourceType: "buy-now",
    shippingOption: params.shippingOption,
    ...(params.shippingAddress ? { shippingAddress: params.shippingAddress } : {}),
    optimizationGoal: params.optimizationGoal,
    lines: [params.line],
  });
}

export async function previewCheckoutFulfillmentThroughOrdering(
  request: Request,
  session: CheckoutSessionRow,
  options: Readonly<{
    shippingOption?: CheckoutSessionRow["shipping_option"];
    shippingAddress?: CheckoutSessionRow["shipping_address"];
  }> = {},
) {
  if (!checkoutSessionSourceCreatesOrders(session.source_type)) {
    return null;
  }

  const orderingApi = createOrderingRequestApiClient(request);
  return orderingApi.previewCheckoutFulfillment({
    checkoutSessionId: session.session_id,
    sourceType: toOrderingSourceForCheckoutOrderCreation(session.source_type),
    shippingOption: options.shippingOption ?? session.shipping_option,
    shippingAddress: options.shippingAddress ?? session.shipping_address,
    optimizationGoal: session.optimization_goal,
    lines: session.lines,
    authenticityCheckOptIn:
      session.authenticity_check_opt_in?.selected && session.authenticity_check_opt_in.quoteFingerprint
        ? { selected: true, quoteFingerprint: session.authenticity_check_opt_in.quoteFingerprint }
        : undefined,
  });
}

export async function createCheckoutPaymentThroughPayments(
  request: Request,
  sessionId: string,
  orderIds: readonly string[],
  requestedBalanceCreditAmount?: string | null,
  paymentMethodCategory: string = "card",
  marketplaceCheckoutFeeQuoteFingerprint?: string | null,
  savedCheckoutInstrumentId?: string | null,
  savePaymentMethodForFuture?: boolean,
  returnUrlPath?: string | null,
  agenticPayment?: AgenticProcessorPaymentInput["agenticPayment"] | null,
  orderCreationWriteResult?: unknown,
  options?: PaymentStartReadinessRetryOptions & Readonly<{ confirmationTokenId?: string }>,
  preReadCheckoutStatus?: unknown,
) {
  const confirmationTokenId = options?.confirmationTokenId;
  const confirmedFingerprint = marketplaceCheckoutFeeQuoteFingerprint?.trim();
  if (!confirmedFingerprint) {
    throw new Error("Review the payment quote before creating checkout payment.");
  }

  const hasSameRequestOrderWrite = hasPaymentsFreshReadAfterWriteSource(orderCreationWriteResult);
  const forwardedFreshReadHeaders = paymentsFreshReadHeadersFromForwardedRequest(request);
  const needsOrderInputFreshRead =
    hasSameRequestOrderWrite || readFreshWriteToken(request) !== null || forwardedFreshReadHeaders !== undefined;
  const paymentsApi = createPaymentsApiForCheckoutOrderRead(request, {
    orderCreationWriteResult,
    forwardedFreshReadHeaders,
    hasSameRequestOrderWrite,
  });
  const shouldRetryPendingOrderReadiness = orderIds.length > 0;

  const maxAttempts = shouldRetryPendingOrderReadiness ? normalizeRetryAttemptCount(options?.maxAttempts) : 1;
  const delayMs = normalizeRetryDelayMs(options?.delayMs);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let sentCreate = false;
    try {
      if (needsOrderInputFreshRead && (attempt > 1 || preReadCheckoutStatus === undefined)) {
        await paymentsApi.getCheckoutStatus({
          orderIds,
          requestedBalanceCreditAmount,
          paymentMethodCategory,
        });
      }

      sentCreate = true;
      return await paymentsApi.createAccountPayment({
        orderIds,
        sourceContext: "checkout",
        sourceReferenceId: sessionId,
        requestedBalanceCreditAmount,
        paymentMethodCategory,
        marketplaceCheckoutFeeQuoteFingerprint: confirmedFingerprint,
        savedCheckoutInstrumentId,
        savePaymentMethodForFuture,
        returnUrlPath,
        agenticPayment,
        ...(confirmationTokenId ? { confirmationTokenId } : {}),
      });
    } catch (error) {
      if (confirmationTokenId && sentCreate) {
        const status = typeof error === "object" && error !== null && "status" in error ? error.status : null;
        if (typeof status !== "number" || status === 408 || status >= 500) {
          throw new CheckoutDomainError("Payment status is not yet known.", "payment_start_ambiguous");
        }
      }
      if (attempt >= maxAttempts || !paymentOrderReadinessIsPending(error)) {
        throw error;
      }

      await waitForPaymentStartRetry(delayMs);
    }
  }

  throw new Error("Payment start retry loop exited without creating payment.");
}

export async function getCheckoutPaymentStatusThroughPayments(
  request: Request,
  orderIds: readonly string[],
  requestedBalanceCreditAmount?: string | null,
  paymentMethodCategory: string = "card",
  orderCreationWriteResult?: unknown,
  readinessRetry?: PaymentStartReadinessRetryOptions,
) {
  const forwardedFreshReadHeaders = paymentsFreshReadHeadersFromForwardedRequest(request);
  const hasSameRequestOrderWrite = hasPaymentsFreshReadAfterWriteSource(orderCreationWriteResult);
  const shouldRetryPendingOrderReadiness = orderIds.length > 0;
  const paymentsApi = createPaymentsApiForCheckoutOrderRead(request, {
    orderCreationWriteResult,
    forwardedFreshReadHeaders,
    hasSameRequestOrderWrite,
  });

  const maxAttempts = shouldRetryPendingOrderReadiness ? normalizeRetryAttemptCount(readinessRetry?.maxAttempts) : 1;
  const delayMs = normalizeRetryDelayMs(readinessRetry?.delayMs);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await paymentsApi.getCheckoutStatus({
        orderIds,
        requestedBalanceCreditAmount,
        paymentMethodCategory,
      });
    } catch (error) {
      if (attempt >= maxAttempts || !paymentOrderReadinessIsPending(error)) {
        throw error;
      }

      await waitForPaymentStartRetry(delayMs);
    }
  }

  throw new Error("Payment checkout status retry loop exited without reading server totals.");
}

function createPaymentsApiForCheckoutOrderRead(
  request: Request,
  options: Readonly<{
    orderCreationWriteResult?: unknown;
    forwardedFreshReadHeaders?: HeadersInit | undefined;
    hasSameRequestOrderWrite?: boolean;
  }>,
) {
  return options.hasSameRequestOrderWrite
    ? createPaymentsRequestApiClient(request, { afterWriteSource: options.orderCreationWriteResult })
    : options.forwardedFreshReadHeaders
      ? createPaymentsRequestApiClient(request, { headers: options.forwardedFreshReadHeaders })
      : createPaymentsRequestApiClient(request);
}

function paymentsFreshReadHeadersFromForwardedRequest(request: Request): HeadersInit | undefined {
  const encodedReceipt = request.headers.get(CHASE_SETS_READ_AFTER_WRITE_HEADER);
  const receipt = decodeFreshWriteReceipt(encodedReceipt);
  if (!receipt || receipt.sources.length === 0 || !encodedReceipt) {
    return undefined;
  }

  const headers = new Headers();
  headers.set(CHASE_SETS_READ_AFTER_WRITE_HEADER, encodedReceipt);
  headers.set(CHASE_SETS_READ_TARGET_CONTEXT_HEADER, "payments");
  return headers;
}

function offerIdForCheckoutSession(sessionId: string) {
  return `off_${sessionId.replace(/^chk_?/, "")}`;
}

function isAlreadySubmittedOfferError(error: unknown) {
  if (!(error instanceof MarketplaceApiError) || error.status !== 400) {
    return false;
  }

  const message =
    typeof error.body === "object" &&
    error.body !== null &&
    "error" in error.body &&
    typeof (error.body as { error?: { message?: unknown } }).error?.message === "string"
      ? (error.body as { error: { message: string } }).error.message
      : "";

  return message.includes("Offer has already been submitted.");
}

export type PurchaseIntentSubmissionResult = Readonly<{
  offerId: string;
  writeResult: unknown | null;
}>;

export async function submitPurchaseIntentThroughMarketplace(request: Request, session: CheckoutSessionRow) {
  if (!session.shipping_address) {
    throw new Error("Shipping destination is required before checkout can place purchase intent.");
  }

  if (session.source_type !== "offer-intent") {
    throw new Error("Only purchase-intent checkout can submit an offer.");
  }

  const line = session.lines[0];
  if (!line) {
    throw new Error("Purchase intent requires one checkout line.");
  }

  const offerPriceAmount = line.offerPriceAmount?.trim();
  const offerPriceCurrencyCode = line.offerPriceCurrencyCode?.trim().toUpperCase();
  if (!offerPriceAmount || !offerPriceCurrencyCode || !/^[A-Z]{3}$/.test(offerPriceCurrencyCode)) {
    throw new Error("Purchase intent requires a complete Offer amount and currency.");
  }

  const marketplaceApi = createMarketplaceRequestApiClient(request);
  const offerId = offerIdForCheckoutSession(session.session_id);

  try {
    const offer = (await marketplaceApi.createSubmittedOffer({
      offerId,
      attemptId: offerId.padEnd(22, "_"),
      catalogItemId: line.catalogItemId,
      productId: line.productId,
      itemTitle: line.itemTitle,
      itemSubtitle: line.itemSubtitle,
      selectedOptions: line.selectedOptions,
      productSummary: line.productSummary,
      shippingDestinationSnapshot: session.shipping_address,
      priceAmount: offerPriceAmount,
      priceCurrencyCode: offerPriceCurrencyCode,
      quantityRequested: line.quantity,
    })) as { id?: string; offer_id?: string };

    return {
      offerId: offer.id ?? offer.offer_id ?? offerId,
      writeResult: offer,
    } satisfies PurchaseIntentSubmissionResult;
  } catch (error) {
    if (isAlreadySubmittedOfferError(error)) {
      return {
        offerId,
        writeResult: null,
      } satisfies PurchaseIntentSubmissionResult;
    }

    throw error;
  }
}
