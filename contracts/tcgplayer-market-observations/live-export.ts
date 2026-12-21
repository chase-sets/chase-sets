export const tcgplayerLiveExportHeader = [
  "TCGplayer Id",
  "Product Line",
  "Set Name",
  "Product Name",
  "Title",
  "Number",
  "Rarity",
  "Condition",
  "TCG Market Price",
  "TCG Direct Low",
  "TCG Low Price With Shipping",
  "TCG Low Price",
  "Total Quantity",
  "Add to Quantity",
  "TCG Marketplace Price",
  "Photo URL",
] as const;

export type TcgplayerStockObservation = Readonly<{
  kind: "observed";
  sku: Readonly<{ kind: "sku"; id: string }>;
  product: Readonly<{ kind: "product"; id: string }> | null;
  totalQuantity: number;
  pendingQuantityDelta: number;
  lowPriceText: string;
  marketPriceText: string;
  askingPriceText: string;
  askingPriceMinor: number | null;
}>;

export type TcgplayerCustomListingObservation = Readonly<{
  kind: "custom";
  id: string;
}>;

export function isTcgplayerCustomListingId(value: string): boolean {
  return /^C-\d+$/.test(value);
}

// The provider's Live and Staged sheets use the same stock columns. Only
// enriched input can supply a product ID; the numeric namespaces overlap.
export function normalizeTcgplayerExportRow(
  fields: Readonly<Record<string, string>>,
  productId?: string,
):
  | TcgplayerStockObservation
  | TcgplayerCustomListingObservation
  | Readonly<{ kind: "refused"; reason: "invalid-input" | "invalid-integer" }> {
  const skuId = fields["TCGplayer Id"] ?? "";
  if (isTcgplayerCustomListingId(skuId)) {
    if (productId && !/^[1-9]\d*$/.test(productId)) return { kind: "refused", reason: "invalid-input" };
    return { kind: "custom", id: skuId };
  }
  if (!/^[1-9]\d*$/.test(skuId) || (productId && !/^[1-9]\d*$/.test(productId))) {
    return { kind: "refused", reason: "invalid-input" };
  }
  const totalQuantity = parseInteger(fields["Total Quantity"] ?? "", 0);
  const pendingQuantityDelta = parseInteger(fields["Add to Quantity"] ?? "", -1_000_000);
  if (totalQuantity === null || pendingQuantityDelta === null) return { kind: "refused", reason: "invalid-integer" };
  const askingPriceText = fields["TCG Marketplace Price"] ?? "";
  return {
    kind: "observed",
    sku: { kind: "sku", id: skuId },
    product: productId ? { kind: "product", id: productId } : null,
    totalQuantity,
    pendingQuantityDelta,
    lowPriceText: fields["TCG Low Price"] ?? "",
    marketPriceText: fields["TCG Market Price"] ?? "",
    askingPriceText,
    askingPriceMinor: parseTcgplayerMoneyToMinorUnits(askingPriceText),
  };
}

function parseInteger(value: string, min: number): number | null {
  if (!/^-?(?:0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= 1_000_000 ? parsed : null;
}

export function parseTcgplayerMoneyToMinorUnits(value: string): number | null {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  if (
    fraction
      .slice(2)
      .split("")
      .some((digit) => digit !== "0")
  )
    return null;
  const minorText = `${whole}${fraction.padEnd(2, "0").slice(0, 2)}`.replace(/^0+(?=\d)/, "");
  const minor = Number(minorText || "0");
  return Number.isSafeInteger(minor) ? minor : null;
}
