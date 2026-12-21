// Pure helpers shared by the service worker, through its bundled runtime, and by the closing scripts, so
// the batch and the closing comparison read a Staged row the same way. No node or chrome API is used here.

export const PRICE = "TCG Marketplace Price";
export const TOTAL = "Total Quantity";
export const ADD = "Add to Quantity";
/** The founder's two preferred canary rows; without both, a canary is the first two eligible rows. */
export const preferredCanaryIds: readonly string[] = Object.freeze(["8527463", "8527473"]);

/** A price in whole cents. Exports write four decimal places; anything below a cent must be zero. */
export function strictPrice(value: string): number {
  if (!/^\d+(?:\.\d{1,4})?$/.test(value)) throw new Error("price-invalid");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > 2 && /[^0]/.test(fraction.slice(2))) throw new Error("price-sub-cent");
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0").slice(0, 2));
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error("price-invalid");
  return minor;
}
export function strictUploadPrice(minor: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error("price-invalid");
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}
export function minorOrNull(value: string | undefined): number | null {
  try {
    return strictPrice(value ?? "");
  } catch {
    return null;
  }
}

type Columns = Readonly<Record<string, string>>;
/**
 * The seller columns on which two readings of one row disagree. The caller passes seller columns only:
 * the product parser has already set the provider's market columns aside. Prices compare as exact cents.
 */
export function sellerDifferences(a: Columns, b: Columns): string[] {
  const differing = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (key === PRICE) {
      const left = minorOrNull(a[key]);
      const right = minorOrNull(b[key]);
      if (left === null || right === null ? a[key] !== b[key] : left !== right) differing.push(key);
    } else if (a[key] !== b[key]) differing.push(key);
  }
  return differing;
}
export function sellerEqual(a: Columns, b: Columns, skip: readonly string[] = []): boolean {
  return sellerDifferences(a, b).every((key) => skip.includes(key));
}
