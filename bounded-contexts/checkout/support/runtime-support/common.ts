import type { TypedUlid } from "@chase-sets/primitives/typed-ids";
import { resolveProductSelection } from "@chase-sets/product-selection";
import { unhandledVariantMessage } from "@chase-sets/primitives/unhandled-variant";

export type CartLineId = TypedUlid<"cli">;
export type SellListLineId = TypedUlid<"sll">;

export type ShippingOption = "standard" | "expedited" | "priority";

export type VersionSelectedOptionEntry = Readonly<{
  dimensionId: string;
  optionId: string;
}>;

export type CheckoutVersionApplicabilityClause = Readonly<{
  dimensionId: string;
  optionIds: string[];
}>;

export type CheckoutVersionChoice = Readonly<{
  optionId: string;
  code: string;
  label_i18n?: unknown;
  label: string;
  appliesWhen?: CheckoutVersionApplicabilityClause[];
}>;

export type CheckoutVersionDimension = Readonly<{
  dimensionId: string;
  dimensionName: string;
  required: boolean;
  appliesWhen: CheckoutVersionApplicabilityClause[];
  allowedOptions: CheckoutVersionChoice[];
}>;

export type CheckoutVersionSchema = Readonly<{
  canonicalDimensionOrder: Array<{ dimensionId: string; dimensionName: string }>;
  dimensions: CheckoutVersionDimension[];
}>;

export type CheckoutProductDescriptor = Readonly<{
  productId: string;
  selection: VersionSelectedOptionEntry[];
}>;

export class CheckoutDomainError extends Error {
  public constructor(
    message: string,
    public readonly code = "validation_failed",
  ) {
    super(message);
    this.name = "CheckoutDomainError";
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new CheckoutDomainError(message);
  }
}

export function assertNever(value: never): never {
  throw new CheckoutDomainError(unhandledVariantMessage(value));
}

export function ensurePositiveInteger(value: number, message: string) {
  assert(Number.isInteger(value) && value > 0, message);
  return value;
}

/** The largest number the quantity columns of the Cart, Sell List and Checkout read models hold. */
const MAX_LINE_QUANTITY = 2_147_483_647;

/** The quantity of a line that is about to be stored; `subject` starts the refusal, e.g. "Cart quantity". */
export function ensureLineQuantity(value: number, subject: string) {
  ensurePositiveInteger(value, `${subject} must be a positive whole number.`);
  assert(value <= MAX_LINE_QUANTITY, `${subject} must be at most ${MAX_LINE_QUANTITY}.`);
  return value;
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

export function normalizeVersionSelection(value: readonly VersionSelectedOptionEntry[]): VersionSelectedOptionEntry[] {
  const normalized = value
    .map((entry) => ({
      dimensionId: normalizeRequiredText(entry.dimensionId, "Selected options must include a dimension."),
      optionId: normalizeRequiredText(entry.optionId, "Selected options must include an option."),
    }))
    .sort(
      (left, right) => left.dimensionId.localeCompare(right.dimensionId) || left.optionId.localeCompare(right.optionId),
    );

  const seen = new Set<string>();
  for (const entry of normalized) {
    assert(!seen.has(entry.dimensionId), "Selected options may include each dimension at most once.");
    seen.add(entry.dimensionId);
  }

  return normalized;
}

export function summarizeCheckoutProductSelection(
  productSchema: CheckoutVersionSchema | null,
  selection: readonly VersionSelectedOptionEntry[],
): string | null {
  const labels = selection
    .map(
      (entry) =>
        productSchema?.dimensions
          .find((dimension) => dimension.dimensionId === entry.dimensionId)
          ?.allowedOptions.find((option) => option.optionId === entry.optionId)
          ?.label.trim() ?? "",
    )
    .filter((label) => label.length > 0);
  return labels.length > 0 ? labels.join(" / ") : null;
}

export function createCheckoutProductDescriptor(
  input: Readonly<{
    catalogItemId: string;
    productSchema: CheckoutVersionSchema | null;
    selection: readonly VersionSelectedOptionEntry[];
  }>,
): CheckoutProductDescriptor {
  const product = resolveProductSelection({
    catalogItemId: input.catalogItemId,
    schema: input.productSchema,
    selection: normalizeVersionSelection(input.selection),
  });
  if (product.problem !== null) {
    throw new CheckoutDomainError(product.problem);
  }

  return { productId: product.productId, selection: product.selection };
}

export function normalizeShippingOption(value: string): ShippingOption {
  switch (value.trim()) {
    case "standard":
      return "standard";
    case "expedited":
      return "expedited";
    case "priority":
      return "priority";
    default:
      throw new CheckoutDomainError(
        "Choose an available shipping method before continuing.",
        "shipping_option_unavailable",
      );
  }
}
