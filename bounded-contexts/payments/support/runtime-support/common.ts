import type { TypedUlid } from "@chase-sets/primitives/typed-ids";
import type { AccountId, OrderId, PaymentId } from "@chase-sets/primitives/typed-ids";
import {
  addMoneyAmounts,
  compareMoneyAmounts,
  centsToMoneyAmount,
  moneyToCents,
  subtractMoneyAmounts,
  tryMoneyToCents,
} from "@chase-sets/primitives/money";
import { unhandledVariantMessage } from "@chase-sets/primitives/unhandled-variant";

export type RefundId = TypedUlid<"rfd">;

export type PaymentStatus =
  | "provider-pending"
  | "pending-confirmation"
  | "captured"
  | "failed"
  | "cancelled"
  | "partially-refunded"
  | "refunded"
  | "disputed";

export type RefundStatus = "requested" | "issued" | "failed";

export type CurrencyCode = "usd";

export type PaymentProcessorName = "stripe";

export class PaymentsDomainError extends Error {
  public constructor(
    message: string,
    public readonly code = "validation_failed",
  ) {
    super(message);
    this.name = "PaymentsDomainError";
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new PaymentsDomainError(message);
  }
}

export function assertNever(value: never): never {
  throw new PaymentsDomainError(unhandledVariantMessage(value));
}

export function normalizeRequiredText(value: string, message: string): string {
  const normalized = value.trim();
  assert(normalized.length > 0, message);
  return normalized;
}

export function normalizeOptionalText(value?: string | null): string | null {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}

export function ensureIsoTimestamp(value: string, message: string): string {
  assert(!Number.isNaN(Date.parse(value)), message);
  return value;
}

export function normalizeMoneyAmount(
  value: string,
  options: Readonly<{ allowZero?: boolean; fieldName?: string }> = {},
) {
  const normalized = value.trim();
  const fieldName = options.fieldName ?? "Amount";

  const cents = tryMoneyToCents(normalized);
  assert(cents !== null, `${fieldName} must be a valid decimal.`);

  assert(
    options.allowZero ? cents >= 0n : cents > 0n,
    `${fieldName} must be ${options.allowZero ? "zero or greater" : "greater than zero"}.`,
  );

  return centsToMoneyAmount(cents);
}

export function moneyToMinorUnits(value: string): number {
  return Number(moneyToCents(normalizeMoneyAmount(value, { allowZero: true, fieldName: "Amount" })));
}

export function addMoney(left: string, right: string) {
  return addMoneyAmounts(left, right);
}

export function subtractMoney(left: string, right: string) {
  return subtractMoneyAmounts(left, right);
}

export function compareMoney(left: string, right: string): -1 | 0 | 1 {
  return compareMoneyAmounts(left, right);
}

export function normalizeCurrencyCode(value: string): CurrencyCode {
  const normalized = value.trim().toLowerCase();
  assert(normalized === "usd", "Only USD payments are supported.");
  return normalized;
}

/** Whether the processor holds exactly the amount this payment asked it for. No reported amount is no match. */
export function isCapturedInFull(
  captured: Readonly<{ amount?: string | null; currencyCode?: string | null }>,
  expected: Readonly<{ amount: string; currencyCode: string }>,
) {
  return (
    !!captured.amount &&
    compareMoney(captured.amount, expected.amount) === 0 &&
    captured.currencyCode?.toLowerCase() === expected.currencyCode.toLowerCase()
  );
}

/** Whether the processor names another amount or currency than it was asked for. Naming no amount is no difference. */
export function isForAnotherAmount(
  reported: Readonly<{ amount?: string | null; currencyCode?: string | null }>,
  expected: Readonly<{ amount: string; currencyCode: string }>,
) {
  return !!reported.amount && !isCapturedInFull(reported, expected);
}

export function normalizePaymentStatus(value: string): PaymentStatus {
  switch (value.trim()) {
    case "provider-pending":
      return "provider-pending";
    case "pending-confirmation":
      return "pending-confirmation";
    case "captured":
      return "captured";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "partially-refunded":
      return "partially-refunded";
    case "refunded":
      return "refunded";
    case "disputed":
      return "disputed";
    default:
      throw new PaymentsDomainError("Payment status is not supported.");
  }
}

export function normalizeRefundStatus(value: string): RefundStatus {
  switch (value.trim()) {
    case "requested":
      return "requested";
    case "issued":
      return "issued";
    case "failed":
      return "failed";
    default:
      throw new PaymentsDomainError("Refund status is not supported.");
  }
}

export function normalizeProcessorName(value: string): PaymentProcessorName {
  const normalized = value.trim().toLowerCase();
  assert(normalized === "stripe", "Only Stripe payments are supported.");
  return normalized;
}

export function normalizeOrderIds(orderIds: readonly string[]): OrderId[] {
  assert(orderIds.length > 0, "Payments must include at least one order.");

  const normalized = [
    ...new Set(orderIds.map((orderId) => normalizeRequiredText(orderId, "Payments must reference valid orders."))),
  ];

  assert(normalized.length > 0, "Payments must include at least one order.");

  return normalized as OrderId[];
}

export type BuyerOrderSnapshot = Readonly<{
  orderId: OrderId;
  buyerAccountId: AccountId;
  totalAmount: string;
  status: string;
}>;

export type PaymentSummary = Readonly<{
  paymentId: PaymentId;
  buyerAccountId: AccountId;
  orderIds: readonly OrderId[];
  amount: string;
  currencyCode: CurrencyCode;
  processorName: PaymentProcessorName;
  processorPaymentReference: string;
  processorClientSecret: string | null;
  processorRedirectUrl: string | null;
  processorStatus: string;
  status: PaymentStatus;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: string;
  updatedAt: string;
  capturedAt: string | null;
  failedAt: string | null;
  cancelledAt: string | null;
}>;
