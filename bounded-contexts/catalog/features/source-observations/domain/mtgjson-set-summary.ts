// The set identity an MTGJSON Source Observation keeps. An MTGJSON set file also
// carries every card, token, deck, booster sheet and sealed product (about 2.7 MB
// for Time Spiral). Copying that into each card's payload recorded hundreds of
// payload chunk events per card and stored the whole set once per card.
export const MTGJSON_SET_SUMMARY_FIELDS = [
  "code",
  "name",
  "type",
  "block",
  "parentCode",
  "releaseDate",
  "baseSetSize",
  "totalSetSize",
  "keyruneCode",
  "mtgoCode",
  "tcgplayerGroupId",
  "mcmId",
  "mcmName",
  "isFoilOnly",
  "isNonFoilOnly",
  "isOnlineOnly",
  "isPartialPreview",
  "languages",
] as const;

const SUMMARY_FIELDS: ReadonlySet<string> = new Set(MTGJSON_SET_SUMMARY_FIELDS);

/** Keep only the allowlisted identity fields of an MTGJSON set. */
export function summarizeMtgjsonSet(set: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const field of MTGJSON_SET_SUMMARY_FIELDS) {
    if (set[field] !== undefined) {
      summary[field] = set[field];
    }
  }
  return summary;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Trim the full set file out of an MTGJSON payload recorded before the adapter
 * kept only the set's identity. Returns the same payload when there is nothing
 * to trim, including for every other provider.
 */
export function trimLegacyMtgjsonSourcePayload<T>(providerKey: string, payload: T): T {
  if (providerKey !== "mtgjson" || !isRecord(payload) || !isRecord(payload.set)) {
    return payload;
  }
  const set = payload.set;
  if (Object.keys(set).every((field) => SUMMARY_FIELDS.has(field))) {
    return payload;
  }
  return { ...payload, set: summarizeMtgjsonSet(set) } as T;
}
