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
 * language }]`). A product that does not list the SKU is `sku-absent`; an answer whose product or
 * SKU entry is malformed, or lists the SKU twice, is `unreadable` rather than a guess.
 */
export function tcgplayerSkuFactsFromProductDetail(detail: unknown, skuId: string): TcgplayerSkuObservation {
  if (!ID.test(skuId) || detail === null || typeof detail !== "object" || Array.isArray(detail)) {
    return { kind: "unreadable" };
  }
  const record = detail as Record<string, unknown>;
  const productId = providerId(record.productId);
  if (!productId || !Array.isArray(record.skus)) return { kind: "unreadable" };
  const matches = record.skus.filter(
    (entry): entry is Record<string, unknown> =>
      entry !== null && typeof entry === "object" && providerId((entry as Record<string, unknown>).sku) === skuId,
  );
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
