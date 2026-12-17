// Discovery market listing rows store `product_measure_snapshot` and `graded_card` as jsonb
// objects, and SQL NULL when absent, so the SQL `IS NOT NULL` visibility gates and the realtime
// patches agree (#12748). Rows written before that fix may still hold a jsonb string containing
// the object's JSON text, or a jsonb `null`; readers accept both through `listingJsonObject`.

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
