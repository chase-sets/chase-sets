// Discovery market listing rows store `product_measure_snapshot` and `graded_card` as jsonb
// objects, and SQL NULL when absent, so the SQL `IS NOT NULL` visibility gates and the realtime
// patches agree. Listing creation once wrote a jsonb string holding the object's JSON text, and a
// jsonb `null` when absent; until the schema backfill runs, readers accept both through
// `listingJsonObject`.

export type ListingJsonObject = Readonly<Record<string, unknown>>;

/** The stored object, parsing a legacy JSON-text value; null for anything that is not an object. */
export function listingJsonObject(value: unknown): ListingJsonObject | null {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }

  return candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
    ? (candidate as ListingJsonObject)
    : null;
}

/**
 * A jsonb column parameter: the object's JSON text, or SQL NULL. Pass it without a `jsonb`
 * cast, which would serialize it a second time and store `null` as jsonb `null`.
 */
export function listingJsonObjectParameter(value: unknown): string | null {
  const object = listingJsonObject(value);
  return object === null ? null : JSON.stringify(object);
}
