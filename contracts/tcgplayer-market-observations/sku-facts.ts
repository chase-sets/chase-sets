/**
 * What a seller's connector observes about one TCGplayer SKU: the provider's own product
 * identity and the SKU's condition, printing and language exactly as TCGplayer names them.
 * Product detail lists every SKU of a product, so this is read from structured provider data,
 * never inferred from titles or export columns.
 */
export type TcgplayerSkuFacts = Readonly<{
  skuId: string;
  productId: string;
  condition: string;
  printing: string;
  language: string;
}>;

export type TcgplayerSkuObservation =
  | Readonly<{ kind: "observed"; facts: TcgplayerSkuFacts }>
  | Readonly<{ kind: "sku-absent" }>
  | Readonly<{ kind: "unreadable" }>;

const ID = /^[1-9]\d{0,15}$/;
const MAX_VALUE_LENGTH = 64;
const factKeys = ["skuId", "productId", "condition", "printing", "language"] as const;

function providerValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_VALUE_LENGTH && !/[\u0000-\u001f]/.test(trimmed) ? trimmed : null;
}

function providerId(value: unknown): string | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === "string" && ID.test(text) ? text : null;
}

/** Closed-record check for facts crossing a process boundary. */
export function readTcgplayerSkuFacts(value: unknown): TcgplayerSkuFacts | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== [...factKeys].sort().join(",")) return null;
  const skuId = providerId(record.skuId);
  const productId = providerId(record.productId);
  const condition = providerValue(record.condition);
  const printing = providerValue(record.printing);
  const language = providerValue(record.language);
  if (!skuId || !productId || !condition || !printing || !language) return null;
  if (record.skuId !== skuId || record.productId !== productId) return null;
  if (record.condition !== condition || record.printing !== printing || record.language !== language) return null;
  return { skuId, productId, condition, printing, language };
}

/**
 * Reads one SKU out of a TCGplayer product-detail answer (`skus: [{ sku, condition, variant,
 * language }]`). Only a fully readable SKU list that does not name the SKU is `sku-absent`; an
 * entry whose SKU is null, missing or malformed could be the one asked about, so that answer is
 * `unreadable`, as is a malformed product or matching entry, or a SKU listed twice. Never a guess.
 */
export function tcgplayerSkuFactsFromProductDetail(detail: unknown, skuId: string): TcgplayerSkuObservation {
  if (!ID.test(skuId) || detail === null || typeof detail !== "object" || Array.isArray(detail)) {
    return { kind: "unreadable" };
  }
  const record = detail as Record<string, unknown>;
  const productId = providerId(record.productId);
  if (!productId || !Array.isArray(record.skus)) return { kind: "unreadable" };
  const entries: Record<string, unknown>[] = [];
  for (const entry of record.skus as unknown[]) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return { kind: "unreadable" };
    const entryRecord = entry as Record<string, unknown>;
    if (providerId(entryRecord.sku) === null) return { kind: "unreadable" };
    entries.push(entryRecord);
  }
  const matches = entries.filter((entry) => providerId(entry.sku) === skuId);
  if (matches.length === 0) return { kind: "sku-absent" };
  if (matches.length > 1) return { kind: "unreadable" };
  const [entry] = matches;
  const condition = providerValue(entry!.condition);
  const printing = providerValue(entry!.variant);
  const language = providerValue(entry!.language);
  if (!condition || !printing || !language) return { kind: "unreadable" };
  return { kind: "observed", facts: { skuId, productId, condition, printing, language } };
}

/**
 * TCGplayer language names mapped to the language codes Catalog Items carry. A language missing
 * here stays unknown; nothing defaults to English.
 */
const tcgplayerLanguageCodes: Readonly<Record<string, string>> = Object.freeze({
  english: "en",
  japanese: "ja",
  korean: "ko",
  french: "fr",
  german: "de",
  italian: "it",
  portuguese: "pt",
  spanish: "es",
  russian: "ru",
  "chinese (s)": "zh-hans",
  "chinese (t)": "zh-hant",
});

export function tcgplayerLanguageCode(language: string): string | null {
  return tcgplayerLanguageCodes[language.trim().toLowerCase()] ?? null;
}

/**
 * Every TCGplayer language name and code above. A value outside it is a language TCGplayer names
 * that Chase Sets does not know, which is different evidence from a known language.
 */
export const tcgplayerLanguageVocabulary: readonly string[] = Object.freeze([
  ...Object.keys(tcgplayerLanguageCodes),
  ...Object.values(tcgplayerLanguageCodes),
]);
