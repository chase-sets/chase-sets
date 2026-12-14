import {
  tcgplayerLanguageCode,
  tcgplayerLanguageVocabulary,
  type TcgplayerSkuFacts,
} from "@chase-sets/tcgplayer-market-observations/sku-facts";
import {
  createInventoryProductDescriptor,
  getOrderedDimensions,
  isDimensionActive,
  selectionEntriesToRecord,
  type InventoryProductDimension,
  type InventoryProductOption,
  type InventoryProductSchema,
  type InventorySelectedOptionEntry,
} from "../../inventory-items/integrations/catalog/versioning";

/** The Catalog Item a SKU's provider product points to, from Inventory's Catalog mirror. */
export type ChannelSkuCatalogTarget = Readonly<{
  catalogItemId: string;
  status: string;
  languageCode: string;
  productSchema: InventoryProductSchema | null;
  /** Options from an exact Catalog Product reference for this SKU; null when only the item is linked. */
  exactSelection: readonly InventorySelectedOptionEntry[] | null;
  /** The Catalog Item the SKU's provider product maps to, when Catalog maps it; must agree with an exact reference. */
  productReferenceCatalogItemId: string | null;
}>;

/** Seller-facing question kinds. Each one has exactly one recovery action: pick an option. */
export type ChannelSkuQuestion = "choose-condition" | "choose-printing" | "choose-language" | "choose-details";
/** Seller-facing reasons a SKU stays out of managed supply. */
export type ChannelSkuExclusion =
  | "not-in-catalog"
  | "language-not-in-catalog"
  | "printing-not-in-catalog"
  | "condition-not-in-catalog"
  | "catalog-reference-conflict"
  | "not-found-on-channel";

export type ChannelSkuResolution =
  | Readonly<{
      kind: "matched";
      catalogItemId: string;
      productId: string;
      selectedOptions: readonly InventorySelectedOptionEntry[];
    }>
  | Readonly<{
      kind: "needs-you";
      question: ChannelSkuQuestion;
      catalogItemId: string;
      dimensionId: string;
      /** The only options the seller may pick, in Catalog order: each one is still consistent with the facts. */
      optionIds: readonly string[];
      selectedOptions: readonly InventorySelectedOptionEntry[];
    }>
  | Readonly<{ kind: "excluded"; reason: ChannelSkuExclusion }>;

type FactDimension = "condition" | "printing" | "language";

const dimensionNames: Readonly<Record<FactDimension, readonly string[]>> = {
  condition: ["condition"],
  printing: ["printing", "finish"],
  language: ["language"],
};

/** The provider vocabulary Catalog's TCGplayer profile already maps; exact labels are tried first. */
const conditionSynonyms: Readonly<Record<string, readonly string[]>> = {
  nearmint: ["near-mint"],
  lightlyplayed: ["excellent"],
  moderatelyplayed: ["good"],
  heavilyplayed: ["poor"],
  damaged: ["damaged"],
};
const printingSynonyms: Readonly<Record<string, readonly string[]>> = {
  normal: ["normal", "standard"],
  holofoil: ["holofoil", "holo", "foil"],
  foil: ["foil", "holofoil"],
  reverseholofoil: ["reverse-holofoil", "reverse-holo"],
};
function vocabulary(synonyms: Readonly<Record<string, readonly string[]>>): ReadonlySet<string> {
  return new Set([...Object.keys(synonyms), ...Object.values(synonyms).flat()].map(key));
}
/**
 * Values whose meaning is known. A known fact that matches no option of the Catalog Item is a
 * value the item does not carry, so the SKU is held out; a seller cannot relabel it. An option
 * named by a known value is never a plausible answer for some other, unknown fact.
 */
const knownValues: Readonly<Record<FactDimension, ReadonlySet<string>>> = {
  condition: vocabulary(conditionSynonyms),
  printing: vocabulary(printingSynonyms),
  language: new Set(tcgplayerLanguageVocabulary.map(key)),
};
/** Values that carry no distinction when the Catalog Item has no dimension for them. */
const neutralValues: Readonly<Record<FactDimension, readonly string[]>> = {
  condition: ["sealed", "unopened"],
  printing: ["normal", "sealed"],
  language: [],
};

function key(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function findDimension(schema: InventoryProductSchema | null, kind: FactDimension): InventoryProductDimension | null {
  if (!schema) return null;
  const names = new Set(dimensionNames[kind].map(key));
  const matches = schema.dimensions.filter(
    (dimension) => names.has(key(dimension.dimensionName)) || names.has(key(dimension.dimensionId)),
  );
  return matches.length === 1 ? matches[0]! : null;
}

function optionKeys(option: InventoryProductOption): Set<string> {
  return new Set([option.code, option.label].filter((value) => typeof value === "string" && value).map(key));
}

type OptionMatch =
  | Readonly<{ kind: "one"; optionId: string }>
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "ambiguous"; optionIds: readonly string[] }>;

/** One option whose code or label equals a candidate, in candidate order; two matches are ambiguous. */
function matchOption(dimension: InventoryProductDimension, candidates: readonly string[]): OptionMatch {
  for (const candidate of candidates.map(key).filter(Boolean)) {
    const matches = dimension.allowedOptions.filter((option) => optionKeys(option).has(candidate));
    if (matches.length === 1) return { kind: "one", optionId: matches[0]!.optionId };
    if (matches.length > 1) return { kind: "ambiguous", optionIds: matches.map((option) => option.optionId) };
  }
  return { kind: "none" };
}

/**
 * The options a fact that settled nothing may still be. An ambiguous fact may be only the options
 * it names. A known fact naming no option is not carried, so nothing is plausible. An unknown fact
 * may be only an option whose own name is not some other known value.
 */
function plausibleOptions(
  kind: FactDimension,
  dimension: InventoryProductDimension,
  observed: Exclude<OptionMatch, { kind: "one" }>,
  facts: TcgplayerSkuFacts,
): readonly string[] {
  if (observed.kind === "ambiguous") return observed.optionIds;
  const fact = key(kind === "condition" ? facts.condition : kind === "printing" ? facts.printing : facts.language);
  const known = knownValues[kind];
  if (known.has(fact)) return [];
  return dimension.allowedOptions
    .filter((option) => ![...optionKeys(option)].some((value) => known.has(value)))
    .map((option) => option.optionId);
}

function candidatesFor(kind: FactDimension, facts: TcgplayerSkuFacts, languageCode: string | null): string[] {
  if (kind === "condition") return [facts.condition, ...(conditionSynonyms[key(facts.condition)] ?? [])];
  if (kind === "printing") return [facts.printing, ...(printingSynonyms[key(facts.printing)] ?? [])];
  return languageCode ? [languageCode, facts.language] : [];
}

const questionFor: Readonly<Record<FactDimension, ChannelSkuQuestion>> = {
  condition: "choose-condition",
  printing: "choose-printing",
  language: "choose-language",
};
const exclusionFor: Readonly<Record<FactDimension, ChannelSkuExclusion>> = {
  condition: "condition-not-in-catalog",
  printing: "printing-not-in-catalog",
  language: "language-not-in-catalog",
};

function allowed(
  schema: InventoryProductSchema | null,
  entry: InventorySelectedOptionEntry | undefined,
): entry is InventorySelectedOptionEntry {
  return Boolean(
    entry &&
    schema?.dimensions.some(
      (dimension) =>
        dimension.dimensionId === entry.dimensionId &&
        dimension.allowedOptions.some((option) => option.optionId === entry.optionId),
    ),
  );
}

/**
 * Resolves observed SKU facts to one exact Catalog Product. Only structured identities link: the
 * SKU's provider product's Catalog Item (or the SKU's exact Product reference) plus options mapped
 * from TCGplayer's condition, printing and language. An exact reference is never trusted on its
 * own: every observed fact must agree with it, or the SKU is held out. A seller's earlier choice
 * answers only a dimension the facts could not settle, and only with an option the facts still
 * allow. Nothing is matched by title and no language is assumed.
 */
export function resolveChannelSku(
  facts: TcgplayerSkuFacts,
  target: ChannelSkuCatalogTarget | null,
  sellerSelection: readonly InventorySelectedOptionEntry[] = [],
): ChannelSkuResolution {
  if (!target || target.status !== "active") return { kind: "excluded", reason: "not-in-catalog" };
  const schema = target.productSchema;
  const exact = target.exactSelection;
  if (
    exact !== null &&
    target.productReferenceCatalogItemId !== null &&
    target.productReferenceCatalogItemId !== target.catalogItemId
  ) {
    return { kind: "excluded", reason: "catalog-reference-conflict" };
  }
  const languageCode = tcgplayerLanguageCode(facts.language);
  const selection: InventorySelectedOptionEntry[] = [];
  for (const kind of ["condition", "printing", "language"] as const) {
    const dimension = findDimension(schema, kind);
    if (!dimension) {
      if (kind === "language") {
        if (languageCode === null || languageCode !== target.languageCode.trim().toLowerCase()) {
          return { kind: "excluded", reason: "language-not-in-catalog" };
        }
        continue;
      }
      const value = key(kind === "condition" ? facts.condition : facts.printing);
      if (!neutralValues[kind].some((neutral) => key(neutral) === value)) {
        return { kind: "excluded", reason: exclusionFor[kind] };
      }
      continue;
    }
    const referenced = exact?.find((entry) => entry.dimensionId === dimension.dimensionId)?.optionId ?? null;
    const observed = matchOption(dimension, candidatesFor(kind, facts, languageCode));
    if (observed.kind === "one") {
      if (referenced !== null && referenced !== observed.optionId) {
        return { kind: "excluded", reason: "catalog-reference-conflict" };
      }
      selection.push({ dimensionId: dimension.dimensionId, optionId: observed.optionId });
      continue;
    }
    // Only a fact that is ambiguous, or unknown with a Catalog option it could still be, is a
    // question; a fact that contradicts every option is held out without a seller override.
    const optionIds = plausibleOptions(kind, dimension, observed, facts);
    if (optionIds.length === 0) return { kind: "excluded", reason: exclusionFor[kind] };
    if (referenced !== null && !optionIds.includes(referenced)) {
      return { kind: "excluded", reason: "catalog-reference-conflict" };
    }
    const chosen = sellerSelection.find((entry) => entry.dimensionId === dimension.dimensionId);
    if (chosen && optionIds.includes(chosen.optionId)) {
      if (referenced !== null && referenced !== chosen.optionId) {
        return { kind: "excluded", reason: "catalog-reference-conflict" };
      }
      selection.push({ dimensionId: dimension.dimensionId, optionId: chosen.optionId });
      continue;
    }
    return {
      kind: "needs-you",
      question: questionFor[kind],
      catalogItemId: target.catalogItemId,
      dimensionId: dimension.dimensionId,
      optionIds,
      selectedOptions: selection,
    };
  }

  // Dimensions TCGplayer does not report (for example an edition) come from the exact reference,
  // else from the seller's answer.
  const answered = new Set(selection.map((entry) => entry.dimensionId));
  for (const entry of [...(exact ?? []), ...sellerSelection]) {
    if (answered.has(entry.dimensionId) || !allowed(schema, entry)) continue;
    selection.push({ dimensionId: entry.dimensionId, optionId: entry.optionId });
    answered.add(entry.dimensionId);
  }
  try {
    const descriptor = createInventoryProductDescriptor({
      catalogItemId: target.catalogItemId,
      productSchema: schema,
      selection,
    });
    return {
      kind: "matched",
      catalogItemId: target.catalogItemId,
      productId: descriptor.productId,
      selectedOptions: descriptor.selection,
    };
  } catch {
    return needsDetails(target, selection);
  }
}

function needsDetails(
  target: ChannelSkuCatalogTarget,
  selection: readonly InventorySelectedOptionEntry[],
): ChannelSkuResolution {
  const schema = target.productSchema;
  const record = selectionEntriesToRecord(selection);
  const missing = schema
    ? getOrderedDimensions(schema).find(
        (dimension) => dimension.required && isDimensionActive(dimension, record) && !record[dimension.dimensionId],
      )
    : undefined;
  if (!missing) return { kind: "excluded", reason: "not-in-catalog" };
  return {
    kind: "needs-you",
    question: "choose-details",
    catalogItemId: target.catalogItemId,
    dimensionId: missing.dimensionId,
    optionIds: missing.allowedOptions.map((option) => option.optionId),
    selectedOptions: selection.filter((entry) => record[entry.dimensionId] === entry.optionId),
  };
}
