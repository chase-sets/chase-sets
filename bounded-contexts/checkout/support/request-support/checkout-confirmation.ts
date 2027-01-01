import { createInternalAuthRequestApiClient } from "@chase-sets/auth/server";
import { createOrderingRequestApiClient } from "@chase-sets/ordering/server";
import { createPaymentsRequestApiClient, hasPaymentsFreshReadAfterWriteSource } from "@chase-sets/payments/server";
import { createMarketplaceRequestApiClient, MarketplaceApiError } from "@chase-sets/marketplace/server";
import {
  CHECKOUT_RESERVATIONS_PER_REQUEST,
  createInventoryRequestApiClient,
  inventoryMutationAttemptFromSource,
} from "@chase-sets/inventory/server";
import {
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  decodeFreshWriteReceipt,
  readApiErrorCode,
  readFreshWriteToken,
} from "@chase-sets/http/responses";
import { t } from "@chase-sets/localization";
import type { AgenticProcessorPaymentInput } from "@chase-sets/payment-processing";
import {
  checkoutSessionSourceCreatesOrders,
  toOrderingSourceForCheckoutOrderCreation,
} from "@chase-sets/checkout-order-source";
import {
  checkoutHoldLines,
  type CheckoutFulfillmentPreview as RecordedFulfillmentPreview,
} from "../../features/sessions/domain/fulfillment-preview";
import type { OrderedCheckoutLine } from "../../features/sessions/domain/domain";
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
  /** The holds this confirm orders from. */
  reservations: readonly CheckoutInventoryReservation[];
  /** Earlier holds that no longer hold anything. Checkout keeps them, so a later hold never takes one's name. */
  ended: readonly CheckoutInventoryReservation[];
  unavailableLines: readonly CheckoutInventoryReservationUnavailableLine[];
  /** Why placing stopped before every line had an answer. What was placed until then still holds stock. */
  failure?: Readonly<{ error: unknown }>;
}>;

function parseOrderIds(value: unknown) {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

/** What Ordering says its orders hold; undefined when it does not say, and then nothing counts as ordered. */
function parseOrderedLines(value: unknown): readonly OrderedCheckoutLine[] | undefined {
  const readable = (line: Partial<OrderedCheckoutLine> | null) =>
    typeof line?.lineKey === "string" && Number.isInteger(line.quantity) && line.quantity! > 0;
  return Array.isArray(value) && value.every(readable) ? value : undefined;
}

export type CheckoutOrders = Readonly<{
  orderIds: readonly string[];
  orderedLines: readonly OrderedCheckoutLine[] | undefined;
  writeResult?: unknown;
}>;

const defaultPaymentStartReadinessRetry = {
  // Payment start waits on a chained handoff after Ordering order creation:
  // Inventory reserves stock, Ordering records pending-payment, then Payments
  // projects the updated order input. The default covers that multi-context
  // readiness path without changing Payments' strict payment-ready rule.
  // `paymentStartWaitLimitMs` ends the wait first.
  maxAttempts: 61,
  delayMs: 500,
} as const;

/**
 * How long a buyer waits for the order to become payable. Each step of that handoff waits for its projection's turn,
 * and just after a worker starts a turn takes longest. An answer also takes time, up to 2.5 seconds when Payments holds
 * the read because its copy of the order is behind, so time ends the wait and not the number of tries.
 */
const paymentStartWaitLimitMs = 30_000;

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

function paymentReadWasHeld(error: unknown) {
  return (
    responseLikeErrorStatus(error) === 503 &&
    readApiErrorCode(responseLikeErrorBody(error)) === "projection_freshness_timeout"
  );
}

function paymentOrderReadinessIsPending(error: unknown, elapsedMs: number) {
  return (
    elapsedMs < paymentStartWaitLimitMs &&
    (paymentReadWasHeld(error) ||
      (responseLikeErrorStatus(error) === 400 &&
        paymentOrderReadinessPendingCodes.has(readApiErrorCode(responseLikeErrorBody(error)) ?? "")))
  );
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

/** Creates the orders for `preview`, the one the checkout's holds were placed from. */
export async function createCheckoutOrdersThroughOrdering(
  request: Request,
  session: CheckoutSessionRow,
  preview: RecordedFulfillmentPreview,
  options: Readonly<{
    fulfillmentPreviewRevision?: string | null;
    acknowledgedMaterialChanges?: boolean;
    checkoutReservations?: readonly CheckoutInventoryReservation[];
  }> = {},
): Promise<CheckoutOrders> {
  if (!session.shipping_address) {
    throw new CheckoutDomainError("Shipping destination is required before checkout can create purchases.");
  }

  if (!checkoutSessionSourceCreatesOrders(session.source_type)) {
    throw new Error("Offer intent submits a Marketplace offer and does not create orders during checkout.");
  }

  const orderingSourceType = toOrderingSourceForCheckoutOrderCreation(session.source_type);
  const result = await createOrderingRequestApiClient(request).createCheckoutOrders({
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
    orderedLines: parseOrderedLines(result.orderedLines),
    writeResult: result,
  };
}

/** The orders this checkout already became, though an earlier confirm never heard so. */
export async function findCheckoutOrdersThroughOrdering(
  request: Request,
  session: CheckoutSessionRow,
): Promise<CheckoutOrders> {
  if (!checkoutSessionSourceCreatesOrders(session.source_type)) return { orderIds: [], orderedLines: undefined };
  const result = await createOrderingRequestApiClient(request).findCheckoutOrders({
    checkoutSessionId: session.session_id,
    sourceType: toOrderingSourceForCheckoutOrderCreation(session.source_type),
  });
  return {
    orderIds: parseOrderIds(result.orderIds),
    orderedLines: parseOrderedLines(result.orderedLines),
  };
}

function checkoutStockUnconfirmed() {
  return new CheckoutDomainError(t("checkout.support.requestSupport.checkoutConfirmation.stock.unconfirmed"));
}

/** Whether Inventory may have done what it was asked although no answer came. */
function inventoryAnswerWasLost(error: unknown) {
  const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : null;
  return (
    error instanceof TypeError ||
    (error instanceof Error && error.name === "TimeoutError") ||
    status === 408 ||
    (status !== null && status >= 500)
  );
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
    if (!inventoryAnswerWasLost(error)) throw error;
    const receipt = await api.getMutationAttempt(attemptId).catch(() => null);
    if (receipt?.family === family) return receipt.result as T;
    // Nothing is ordered yet, and the next try names the same attempt, so the buyer may simply try again.
    console.error("Checkout could not confirm a stock hold with Inventory:", error);
    throw checkoutStockUnconfirmed();
  }
}

/** A checkout that keeps finding its earlier holds already ended gives up after this many. */
const checkoutHoldPlacementLimit = 5;

type CheckoutHoldLine = Pick<
  CheckoutInventoryReservation,
  "lineKey" | "sellerAccountId" | "inventoryItemId" | "quantity"
>;

function holdsLineStock(reservation: CheckoutInventoryReservation, line: Omit<CheckoutHoldLine, "quantity">) {
  return (
    reservation.lineKey === line.lineKey &&
    reservation.sellerAccountId === line.sellerAccountId &&
    reservation.inventoryItemId === line.inventoryItemId
  );
}

/** Names one try at one line's hold after the hold it follows, so asking again is the same try. */
function checkoutHoldAttemptId(sessionId: string, line: CheckoutHoldLine, follows: string | null) {
  return inventoryMutationAttemptFromSource(
    JSON.stringify([sessionId, line.lineKey, line.inventoryItemId, line.quantity, follows]),
    "checkout-reservation-create",
  );
}

/**
 * Holds the stock of every line the preview would order. A saved hold that still has the right stock
 * is kept; every other active one is released first, so it does not stand in the way of its successor.
 */
export async function createCheckoutInventoryReservations(
  request: Request,
  session: CheckoutSessionRow,
  preview: RecordedFulfillmentPreview,
): Promise<CheckoutInventoryReservationAttempt> {
  const nowMs = Date.now();
  const holdLines = checkoutHoldLines(preview);
  const kept = session.checkout_reservations.filter(
    (reservation) =>
      reservationIsUsable(reservation, nowMs) &&
      holdLines.some((line) => holdsLineStock(reservation, line) && reservation.quantity === line.quantity),
  );
  const released = await releaseCheckoutInventoryReservations(request, {
    ...session,
    checkout_reservations: session.checkout_reservations.filter(
      (reservation) => reservationIsUsable(reservation, nowMs) && !kept.includes(reservation),
    ),
  });
  const ended = session.checkout_reservations
    .filter((reservation) => !kept.includes(reservation))
    .map((reservation) =>
      reservation.status !== "active"
        ? reservation
        : {
            ...reservation,
            status: released.some((hold) => hold.holdId === reservation.holdId)
              ? ("released" as const)
              : ("expired" as const),
          },
    );

  const keptFor = (line: CheckoutHoldLine) => kept.find((reservation) => holdsLineStock(reservation, line));
  const { held, unavailable, failure } = await placeCheckoutHolds(
    request,
    session.session_id,
    holdLines
      .filter((line) => !keptFor(line))
      .map((line) => ({
        line,
        follows: session.checkout_reservations.filter((hold) => holdsLineStock(hold, line)).at(-1)?.holdId ?? null,
        placed: 0,
      })),
  );
  const reservations = holdLines.flatMap((line) => keptFor(line) ?? held.get(line) ?? []);
  return {
    // After a failure every hold that still holds stock stays on record, also a second one for the same line.
    reservations: failure ? [...new Set([...kept, ...reservations])] : reservations,
    ended,
    unavailableLines: holdLines
      .filter((line) => unavailable.has(line))
      .map((line) => ({
        lineKey: line.lineKey,
        sellerAccountId: line.sellerAccountId,
        inventoryItemId: line.inventoryItemId,
        catalogItemId: line.catalogItemId,
        productId: line.productId,
        itemTitle: line.itemTitle,
        productSummary: line.productSummary,
        quantity: line.quantity,
        reason: "reserved-by-another-buyer",
      })),
    ...(failure ? { failure } : {}),
  };
}

/** A line still to be held. `follows` is the hold its next attempt is named after, `placed` how many it has had. */
type PendingCheckoutHold = Readonly<{ line: CheckoutHoldLine; follows: string | null; placed: number }>;

function checkoutHoldRequest({ line, follows }: PendingCheckoutHold) {
  return {
    lineKey: line.lineKey,
    sellerAccountId: line.sellerAccountId,
    inventoryItemId: line.inventoryItemId,
    quantity: line.quantity,
    // Inventory passes over the numbers this checkout has used before.
    reservationAttempt: follows ? 2 : 1,
  };
}

/**
 * Asks Inventory for many lines at a time. Every line keeps the attempt it would have on its own, so a request
 * whose answer was lost is sent once more and returns what the first one stored. An Inventory that does not know
 * the batch yet is asked line by line.
 */
async function placeCheckoutHolds(
  request: Request,
  sessionId: string,
  lines: readonly PendingCheckoutHold[],
): Promise<
  Readonly<{
    held: ReadonlyMap<CheckoutHoldLine, CheckoutInventoryReservation>;
    unavailable: ReadonlySet<CheckoutHoldLine>;
    failure?: Readonly<{ error: unknown }>;
  }>
> {
  const held = new Map<CheckoutHoldLine, CheckoutInventoryReservation>();
  const unavailable = new Set<CheckoutHoldLine>();
  let pending = [...lines];
  let knowsBatches = true;
  let mayRepeat = true;
  const mayBeHeld = new Set<PendingCheckoutHold>();
  const fail = async (error: unknown) => {
    const unknown = [...mayBeHeld].filter(({ line }) => !held.has(line) && !unavailable.has(line));
    await findHoldsWithoutAnswer(request, sessionId, unknown, held);
    return { held, unavailable, failure: { error } };
  };
  while (pending.length > 0) {
    if (!knowsBatches || pending.length === 1) {
      const next = pending.shift()!;
      try {
        held.set(next.line, await placeCheckoutHold(request, sessionId, next));
      } catch (error) {
        if (!checkoutReservationIsUnavailable(error)) return fail(error);
        unavailable.add(next.line);
      }
      continue;
    }

    const asked = pending.slice(0, CHECKOUT_RESERVATIONS_PER_REQUEST);
    let answers;
    try {
      answers = await createInventoryRequestApiClient(request).createCheckoutReservations({
        checkoutSessionId: sessionId,
        lines: asked.map((hold) => ({
          ...checkoutHoldRequest(hold),
          mutationAttemptId: checkoutHoldAttemptId(sessionId, hold.line, hold.follows),
        })),
      });
    } catch (error) {
      if (responseLikeErrorStatus(error) === 404) {
        knowsBatches = false;
        continue;
      }
      if (!inventoryAnswerWasLost(error)) return fail(error);
      for (const hold of asked) mayBeHeld.add(hold);
      if (mayRepeat) {
        mayRepeat = false;
        continue;
      }
      console.error("Checkout could not confirm its stock holds with Inventory:", error);
      return fail(checkoutStockUnconfirmed());
    }

    // The first line is always tried. Without an answer for it, asking again would never end.
    let failure: Readonly<{ error: unknown }> | undefined =
      answers.length !== asked.length || answers[0]?.outcome === "not-tried"
        ? { error: checkoutStockUnconfirmed() }
        : undefined;
    const askAgain: PendingCheckoutHold[] = [];
    for (const [index, hold] of asked.entries()) {
      const answer = answers[index];
      if (answer?.outcome === "held") {
        const reservation = answer.reservation as CheckoutInventoryReservation;
        if (reservationIsUsable(reservation, Date.now())) held.set(hold.line, reservation);
        // The receipt of a hold whose time is up. The next attempt follows it.
        else if (hold.placed + 1 < checkoutHoldPlacementLimit)
          askAgain.push({ line: hold.line, follows: reservation.holdId, placed: hold.placed + 1 });
        else failure ??= { error: checkoutStockUnconfirmed() };
      } else if (answer?.outcome === "refused") {
        if (checkoutReservationIsUnavailable(answer.error)) unavailable.add(hold.line);
        else failure ??= { error: answer.error };
      } else {
        if (answer?.outcome !== "not-tried") {
          mayBeHeld.add(hold);
          if (!mayRepeat) failure ??= { error: checkoutStockUnconfirmed() };
          mayRepeat = false;
        }
        askAgain.push(hold);
      }
    }
    if (failure) return fail(failure.error);
    pending = [...askAgain, ...pending.slice(asked.length)];
  }
  return { held, unavailable };
}

/** Adds what Inventory stored for these lines to `held`, so that cancelling the checkout releases it. */
async function findHoldsWithoutAnswer(
  request: Request,
  sessionId: string,
  asked: readonly PendingCheckoutHold[],
  held: Map<CheckoutHoldLine, CheckoutInventoryReservation>,
) {
  for (const { line, follows } of asked) {
    const mutationAttemptId = checkoutHoldAttemptId(sessionId, line, follows);
    const inventoryApi = createInventoryRequestApiClient(request, { mutationAttemptId });
    try {
      const receipt = await inventoryApi.getMutationAttempt(mutationAttemptId);
      if (receipt?.family !== "hold-create") continue;
      const hold = receipt.result as CheckoutInventoryReservation;
      if (reservationIsUsable(hold, Date.now())) held.set(line, hold);
    } catch {
      // Inventory still does not answer. What it holds ends by itself.
      return;
    }
  }
}

/**
 * The holds an earlier confirm placed for `quote` whose answers Checkout never saved. Until they are
 * recorded, a new preview takes them for someone else's.
 */
export async function findUnrecordedCheckoutHolds(
  request: Request,
  session: CheckoutSessionRow,
  quote: RecordedFulfillmentPreview,
): Promise<CheckoutInventoryReservation[]> {
  const found: CheckoutInventoryReservation[] = [];
  for (const line of checkoutHoldLines(quote)) {
    const earlier = session.checkout_reservations.filter((reservation) => holdsLineStock(reservation, line));
    if (earlier.some((reservation) => reservationIsUsable(reservation, Date.now()))) continue;
    const mutationAttemptId = checkoutHoldAttemptId(session.session_id, line, earlier.at(-1)?.holdId ?? null);
    const receipt = await createInventoryRequestApiClient(request, { mutationAttemptId }).getMutationAttempt(
      mutationAttemptId,
    );
    if (receipt?.family !== "hold-create") continue;
    const hold = receipt.result as CheckoutInventoryReservation;
    if (reservationIsUsable(hold, Date.now())) found.push(hold);
  }
  return found;
}

/**
 * Places one line's hold. The attempt is named after the hold it follows, so asking again returns the
 * same hold, also when the first answer was lost before Checkout saved it. An answer about a hold whose
 * time is up is that hold's receipt; the next attempt then follows it.
 */
async function placeCheckoutHold(
  request: Request,
  sessionId: string,
  { line, follows: first, placed: before }: PendingCheckoutHold,
): Promise<CheckoutInventoryReservation> {
  let follows = first;
  for (let placed = before; placed < checkoutHoldPlacementLimit; placed += 1) {
    const mutationAttemptId = checkoutHoldAttemptId(sessionId, line, follows);
    const inventoryApi = createInventoryRequestApiClient(request, { mutationAttemptId });
    const reservation = (await recoverCheckoutInventoryWrite(inventoryApi, mutationAttemptId, "hold-create", () =>
      inventoryApi.createCheckoutReservation({
        checkoutSessionId: sessionId,
        ...checkoutHoldRequest({ line, follows, placed }),
      }),
    )) as CheckoutInventoryReservation;
    if (reservationIsUsable(reservation, Date.now())) return reservation;
    follows = reservation.holdId;
  }
  throw checkoutStockUnconfirmed();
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
    throw new CheckoutDomainError("Review the payment quote before creating checkout payment.");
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
  const startedAt = Date.now();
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
      if (attempt >= maxAttempts || !paymentOrderReadinessIsPending(error, Date.now() - startedAt)) {
        throw error;
      }

      await waitForPaymentStartRetry(delayMs);
    }
  }

  throw new Error("Payment start retry loop exited without creating payment.");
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
    throw new CheckoutDomainError("Shipping destination is required before checkout can place purchase intent.");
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
