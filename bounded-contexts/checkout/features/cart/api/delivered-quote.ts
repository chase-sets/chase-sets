import { createOrderingRequestApiClient, type CheckoutFulfillmentPreview } from "@chase-sets/ordering/server";
import { createPaymentsRequestApiClient } from "@chase-sets/payments/server";
import { centsToMoneyAmount, moneyToCents } from "@chase-sets/primitives/money";
import { checkoutDeliveryServiceabilityIssue } from "../../sessions/domain/delivery-serviceability";
import type { CheckoutShippingAddress } from "../../sessions/domain/domain";
import {
  applyCartReadinessToLines,
  estimateCartReadinessSubtotal,
  type CartReadinessRead,
  type CartReadinessSnapshot,
} from "../domain/readiness";
import type { CheckoutCartLineRow } from "../read-model/queries";
import { cartLineToSessionLine } from "./contracts";

type Figure = Readonly<{ state: "exact" | "estimated"; amount: string } | { state: "unavailable"; amount: null }>;
type Breakdown = Readonly<{ items: Figure; shipping: Figure; tax: Figure; fees: Figure; deliveredTotal: Figure }>;
type Allocation = Breakdown &
  Readonly<{
    snapshotId: string;
    unavailableReason:
      | "destination-required"
      | "destination-unavailable"
      | "cart-not-ready"
      | "fulfillment-unavailable"
      | "fees-unavailable"
      | null;
    sellers: readonly (Breakdown &
      Readonly<{
        groupId: string;
        deliveryEstimate: Readonly<{ earliestDate: string; latestDate: string }> | null;
      }>)[];
  }>;

export type CartDeliveredQuote = Readonly<{
  sourceRevision: string;
  currency: "USD";
  destination: "first-saved" | "unavailable";
  shippingOption: "standard";
  paymentMethodCategory: "card";
  requestedBalanceCreditAmount: "0.00";
  current: Allocation;
  alternative: Allocation | null;
  comparison: "lower" | "not-lower" | "no-candidate" | "unavailable";
  savings: Figure;
}>;

const unavailable = { state: "unavailable", amount: null } as const;
const exact = (amount: string) => ({ state: "exact", amount }) as const;
const estimated = (amount: string) => ({ state: "estimated", amount }) as const;
const unknown = {
  items: unavailable,
  shipping: unavailable,
  tax: unavailable,
  fees: unavailable,
  deliveredTotal: unavailable,
};
const basis = {
  currency: "USD",
  shippingOption: "standard",
  paymentMethodCategory: "card",
  requestedBalanceCreditAmount: "0.00",
} as const;

// Ordering can return a partial preview, or a newer version of a listing.
// Only compare the same locks, quantities and prices that the cart displayed.
function matchesCart(
  preview: CheckoutFulfillmentPreview,
  lines: readonly CheckoutCartLineRow[],
  snapshot: CartReadinessSnapshot,
) {
  if (
    preview.unavailableLineKeys.length ||
    preview.unavailableLines.length ||
    preview.materialChangeReasons.length ||
    preview.readyLineKeys.length !== lines.length ||
    preview.sellerGroups.length !== snapshot.fulfillmentGroups.length
  )
    return false;
  const ready = new Set(preview.readyLineKeys);
  // Ordering groups by seller and can split a lock across fee schedules.
  // Its per-product line keys are positional, so reconcile quantities by listing.
  const remaining = new Map<
    string,
    { productId: string; catalogItemId: string; seller: string; unit: bigint; quantity: number }
  >();
  for (const cart of lines) {
    const id = cart.locked_listing_id;
    const seller = snapshot.fulfillmentGroups.find((group) => group.lineIds.includes(cart.line_id))?.sellerAccountId;
    const price = snapshot.linePresentations.find((item) => item.lineId === cart.line_id)?.price;
    if (!ready.delete(cart.line_id) || !id || !seller || price?.currency !== "USD" || cart.quantity <= 0) return false;
    const unit = moneyToCents(price.amount) / BigInt(cart.quantity);
    if (unit * BigInt(cart.quantity) !== moneyToCents(price.amount)) return false;
    const prior = remaining.get(id);
    if (
      prior &&
      (prior.productId !== cart.product_id ||
        prior.catalogItemId !== cart.catalog_catalog_item_id ||
        prior.seller !== seller ||
        prior.unit !== unit)
    )
      return false;
    remaining.set(id, {
      productId: cart.product_id,
      catalogItemId: cart.catalog_catalog_item_id,
      seller,
      unit,
      quantity: cart.quantity + (prior?.quantity ?? 0),
    });
  }
  let items = 0n,
    shipping = 0n,
    tax = 0n;
  for (const group of preview.sellerGroups) {
    if (!group.lines.length) return false;
    let subtotal = 0n;
    for (const line of group.lines) {
      const cart = remaining.get(line.listingId);
      if (
        !cart ||
        line.materialChangeReasons.length ||
        !(line.priceState === "locked" || (line.priceState === "available" && line.lineKey === line.listingId)) ||
        line.productId !== cart.productId ||
        line.catalogItemId !== cart.catalogItemId ||
        !Number.isSafeInteger(line.quantity) ||
        line.quantity <= 0 ||
        line.quantity > cart.quantity ||
        line.sellerAccountId !== group.sellerAccountId ||
        cart.seller !== group.sellerAccountId ||
        moneyToCents(line.estimatedUnitPriceAmount) !== cart.unit ||
        cart.unit * BigInt(line.quantity) !== moneyToCents(line.estimatedLineTotalAmount)
      )
        return false;
      cart.quantity -= line.quantity;
      if (!cart.quantity) remaining.delete(line.listingId);
      subtotal += moneyToCents(line.estimatedLineTotalAmount);
    }
    if (
      subtotal !== moneyToCents(group.itemSubtotalAmount) ||
      subtotal + moneyToCents(group.shippingChargeAmount) + moneyToCents(group.salesTaxAmount) !==
        moneyToCents(group.totalAmount)
    )
      return false;
    items += subtotal;
    shipping += moneyToCents(group.shippingChargeAmount);
    tax += moneyToCents(group.salesTaxAmount);
  }
  return (
    !remaining.size &&
    items === moneyToCents(preview.totals.itemSubtotalAmount) &&
    shipping === moneyToCents(preview.totals.shippingAmount) &&
    tax === moneyToCents(preview.totals.salesTaxAmount) &&
    items + shipping + tax === moneyToCents(preview.totals.totalAmount)
  );
}

async function previewFees(request: Request, amount: string) {
  try {
    const status = await createPaymentsRequestApiClient(request).previewCheckoutStatus({
      amount,
      currencyCode: "usd",
      requestedBalanceCreditAmount: basis.requestedBalanceCreditAmount,
      paymentMethodCategory: basis.paymentMethodCategory,
    });
    const fee = status.marketplace_checkout_fee;
    if (
      !status.can_start_payment ||
      status.currency_code.toLowerCase() !== "usd" ||
      status.amount !== amount ||
      fee.payment_method_category !== basis.paymentMethodCategory ||
      fee.external_basis_amount !== amount ||
      moneyToCents(fee.total_amount) !== moneyToCents(amount) + moneyToCents(fee.marketplace_checkout_fee_amount)
    )
      return null;
    return fee;
  } catch {
    return null;
  }
}

async function quoteAllocation(
  request: Request,
  cartLines: readonly CheckoutCartLineRow[],
  snapshot: CartReadinessSnapshot,
  address: CheckoutShippingAddress | null | undefined,
): Promise<Allocation> {
  const subtotal = estimateCartReadinessSubtotal(cartLines, snapshot);
  const missing = (unavailableReason: Allocation["unavailableReason"]): Allocation => ({
    ...unknown,
    snapshotId: snapshot.snapshotId,
    unavailableReason,
    items: subtotal?.currency === "USD" ? estimated(subtotal.amount) : unavailable,
    sellers: snapshot.fulfillmentGroups.map((group) => ({
      ...unknown,
      groupId: group.groupId,
      deliveryEstimate: null,
    })),
  });
  if (
    subtotal?.currency !== "USD" ||
    !snapshot.fulfillmentGroups.length ||
    snapshot.includedLineIds.length !== cartLines.length
  )
    return missing("cart-not-ready");
  if (address === null) return missing("destination-required");
  if (!address || checkoutDeliveryServiceabilityIssue(address)) return missing("destination-unavailable");
  const lines = applyCartReadinessToLines(cartLines, snapshot);
  let preview: CheckoutFulfillmentPreview;
  try {
    preview = await createOrderingRequestApiClient(request).previewCheckoutFulfillment({
      checkoutSessionId: `cart-preview:${snapshot.snapshotId}`,
      sourceType: "cart-checkout",
      shippingOption: basis.shippingOption,
      shippingAddress: address,
      optimizationGoal: "lowest-total",
      lines: lines.map(cartLineToSessionLine),
    });
    if (!matchesCart(preview, lines, snapshot)) return missing("fulfillment-unavailable");
  } catch {
    return missing("fulfillment-unavailable");
  }

  const { totals } = preview;
  const fee = await previewFees(request, totals.totalAmount);
  const feeCents = fee ? moneyToCents(fee.marketplace_checkout_fee_amount) : 0n;
  const totalCents = moneyToCents(totals.totalAmount);
  let remainder = feeCents;
  return {
    snapshotId: snapshot.snapshotId,
    unavailableReason: fee ? null : "fees-unavailable",
    items: exact(totals.itemSubtotalAmount),
    shipping: exact(totals.shippingAmount),
    tax: estimated(totals.salesTaxAmount),
    fees: fee ? estimated(fee.marketplace_checkout_fee_amount) : unavailable,
    deliveredTotal: fee ? estimated(fee.total_amount) : unavailable,
    sellers: preview.sellerGroups.map((group, index) => {
      // One cart fee, never one fixed charge per seller. These shares are display estimates only.
      const sellerCents = moneyToCents(group.totalAmount);
      const share =
        index === preview.sellerGroups.length - 1 ? remainder : totalCents ? (sellerCents * feeCents) / totalCents : 0n;
      remainder -= share;
      return {
        groupId: snapshot.fulfillmentGroups.find((g) => g.sellerAccountId === group.sellerAccountId)!.groupId,
        items: exact(group.itemSubtotalAmount),
        shipping: exact(group.shippingChargeAmount),
        tax: estimated(group.salesTaxAmount),
        fees: fee ? estimated(centsToMoneyAmount(share)) : unavailable,
        deliveredTotal: fee ? estimated(centsToMoneyAmount(sellerCents + share)) : unavailable,
        deliveryEstimate: group.deliveryEstimate
          ? {
              earliestDate: group.deliveryEstimate.earliestDate,
              latestDate: group.deliveryEstimate.latestDate,
            }
          : null,
      };
    }),
  };
}

export async function readCartDeliveredQuote(
  request: Request,
  lines: readonly CheckoutCartLineRow[],
  readiness: CartReadinessRead,
  firstAddress: () => Promise<CheckoutShippingAddress | null>,
): Promise<CartDeliveredQuote> {
  const address = await firstAddress().catch(() => undefined);
  const [current, candidate] = await Promise.all([
    quoteAllocation(request, lines, readiness.declined, address),
    readiness.accepted ? quoteAllocation(request, lines, readiness.accepted, address) : null,
  ]);
  const delta =
    current.deliveredTotal.amount && candidate?.deliveredTotal.amount
      ? moneyToCents(current.deliveredTotal.amount) - moneyToCents(candidate.deliveredTotal.amount)
      : null;
  const lower = delta !== null && delta > 0n;
  return {
    ...basis,
    sourceRevision: readiness.declined.sourceRevision,
    destination: address && !checkoutDeliveryServiceabilityIssue(address) ? "first-saved" : "unavailable",
    current,
    alternative: lower ? candidate : null,
    comparison: !candidate ? "no-candidate" : delta === null ? "unavailable" : lower ? "lower" : "not-lower",
    savings: lower ? estimated(centsToMoneyAmount(delta)) : unavailable,
  };
}

export function publicCartReadiness(readiness: CartReadinessRead, quote?: CartDeliveredQuote): CartReadinessRead {
  const amount = quote?.savings.amount;
  if (!amount || !readiness.accepted) return { ...readiness, accepted: null };
  const offered = (snapshot: CartReadinessSnapshot) => ({
    ...snapshot,
    optimization: { ...snapshot.optimization, available: true, savingsAmount: amount },
  });
  return {
    ...readiness,
    loaded: offered(readiness.loaded),
    declined: offered(readiness.declined),
    accepted: offered(readiness.accepted),
    savings: { amount, currency: quote.currency },
  };
}
