import { tcgplayerLanguageCode, type TcgplayerSkuFacts } from "@chase-sets/tcgplayer-market-observations/sku-facts";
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
}>;

/** Seller-facing question kinds. Each one has exactly one recovery action: pick an option. */
export type ChannelSkuQuestion = "choose-condition" | "choose-printing" | "choose-language" | "choose-details";
/** Seller-facing reasons a SKU stays out of managed supply. */
export type ChannelSkuExclusion =
  | "not-in-catalog"
  | "language-not-in-catalog"
  | "printing-not-in-catalog"
  | "condition-not-in-catalog"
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

/** One option whose code or label equals a candidate, in candidate order; two matches are no match. */
function matchOption(dimension: InventoryProductDimension, candidates: readonly string[]): string | null {
  for (const candidate of candidates.map(key).filter(Boolean)) {
    const matches = dimension.allowedOptions.filter((option) => optionKeys(option).has(candidate));
    if (matches.length === 1) return matches[0]!.optionId;
    if (matches.length > 1) return null;
  }
  return null;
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

/**
 * Resolves observed SKU facts to one exact Catalog Product. Only structured identities link:
 * the SKU's exact Product reference, else its provider product's Catalog Item plus options mapped
 * from TCGplayer's condition, printing and language. A seller's earlier choice answers only the
 * dimension it names. Nothing is matched by title and no language is assumed.
 */
export function resolveChannelSku(
  facts: TcgplayerSkuFacts,
  target: ChannelSkuCatalogTarget | null,
  sellerSelection: readonly InventorySelectedOptionEntry[] = [],
): ChannelSkuResolution {
  if (!target || target.status !== "active") return { kind: "excluded", reason: "not-in-catalog" };
  const schema = target.productSchema;
  const matched = (selection: readonly InventorySelectedOptionEntry[]): ChannelSkuResolution | null => {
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
      return null;
    }
  };

  if (target.exactSelection) {
    const exact = target.exactSelection;
    const answered = sellerSelection.filter(
      (entry) =>
        !exact.some((option) => option.dimensionId === entry.dimensionId) &&
        schema?.dimensions.some(
          (dimension) =>
            dimension.dimensionId === entry.dimensionId &&
            dimension.allowedOptions.some((option) => option.optionId === entry.optionId),
        ),
    );
    const selection = [...exact, ...answered];
    return matched(selection) ?? needsDetails(target, selection);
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
    const chosen = sellerSelection.find((entry) => entry.dimensionId === dimension.dimensionId);
    if (chosen && dimension.allowedOptions.some((option) => option.optionId === chosen.optionId)) {
      selection.push({ dimensionId: dimension.dimensionId, optionId: chosen.optionId });
      continue;
    }
    const optionId = matchOption(dimension, candidatesFor(kind, facts, languageCode));
    if (!optionId) {
      return {
        kind: "needs-you",
        question: questionFor[kind],
        catalogItemId: target.catalogItemId,
        dimensionId: dimension.dimensionId,
        selectedOptions: selection,
      };
    }
    selection.push({ dimensionId: dimension.dimensionId, optionId });
  }

  // Other required dimensions (for example a finish only the Catalog models) are the seller's to confirm.
  const answered = new Set(selection.map((entry) => entry.dimensionId));
  for (const entry of sellerSelection) {
    if (answered.has(entry.dimensionId)) continue;
    const dimension = schema?.dimensions.find((candidate) => candidate.dimensionId === entry.dimensionId);
    if (dimension?.allowedOptions.some((option) => option.optionId === entry.optionId)) selection.push(entry);
  }
  return matched(selection) ?? needsDetails(target, selection);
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
    selectedOptions: selection.filter((entry) => record[entry.dimensionId] === entry.optionId),
  };
}
