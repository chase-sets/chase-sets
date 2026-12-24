import { createHash } from "node:crypto";

/** The SKU of a listing Chase Sets creates. eBay allows letters and digits only. */
export function ebaySku(itemId: string) {
  return itemId.replace(/[^A-Za-z0-9]/gu, "");
}

/** Links keep a SKU as this hash. */
export function ebayVariation(sku: string) {
  return createHash("sha256").update(sku).digest("hex");
}
