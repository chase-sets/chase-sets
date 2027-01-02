import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { ProductSelectionOption } from "@chase-sets/product-selection";
import {
  catalogCardVariantPrintingKeys,
  normalizeTcgplayerOptionName,
  tcgplayerAnyPrintingSynonyms,
  tcgplayerConditionSynonyms,
  tcgplayerLanguageSynonyms,
  tcgplayerOptionKeysFor,
  tcgplayerYugiohPrintingSynonyms,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import { tcgplayerLanguageCode, type TcgplayerSkuFacts } from "@chase-sets/tcgplayer-market-observations/sku-facts";
import { yugiohSingleEdition } from "@chase-sets/tcgplayer-market-observations/yugioh-single-editions";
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
  /**
   * The item's Catalog Card Variant label. For an item without a printing dimension, a known label
   * is the only evidence of which printing the item stands for; null or unknown labels prove none.
   */
  cardVariant: string | null;
  /** The item's Catalog card number, when Catalog set one: a listing with another number is another card. */
  cardNumber: string | null;
  blueprintId: string | null;
  /** The seller has another printing of this card, so the only edition it came in settles nothing (`provesOnlyEdition`). */
  holdsOtherPrinting?: boolean;
}>;

/**
 * The seller's own account-level statement about the form of their TCGplayer listings. Only
 * `all-raw` and `raw-except-marked` (some are slabs, marked one by one, the rest raw) are evidence
 * of a raw card; `some-graded` means the seller is still marking slabs, so nothing defaults yet.
 * `all-raw` says it of every listing, so stocking a graded copy of a card suggests nothing against it.
 */
export type ChannelSkuFormAssertion = "all-raw" | "some-graded" | "raw-except-marked";
export type ChannelSkuFormContext = Readonly<{
  assertion: ChannelSkuFormAssertion | null;
  assertedAt: string | null;
  /** Chase Sets already stocks a graded unit of this Catalog Item for the seller: unless all are raw, this SKU may be a slab. */
  holdsGradedUnit: boolean;
  /**
   * The seller once marked this SKU as a slab. It outlives changed listing evidence, so the SKU is
   * asked about again instead of defaulting to raw. Only the seller starting the SKU over clears it.
   */
  sellerMarkedSlab: boolean;
}>;
export const noFormEvidence: ChannelSkuFormContext = {
  assertion: null,
  assertedAt: null,
  holdsGradedUnit: false,
  sellerMarkedSlab: false,
};
/** Why a matched link's form is what it is; kept on the link as its audit trail. */
export type ChannelSkuFormEvidence =
  | Readonly<{ source: "seller-answer" }>
  | Readonly<{
      source: "seller-confirmed-raw";
      assertion: "all-raw" | "raw-except-marked";
      assertedAt: string;
      /** The form question this assertion answered, so revoking it can ask it again. */
      dimensionId: string;
      optionIds: readonly string[];
    }>;
export type ChannelSkuRawCandidate = Readonly<{
  productId: string;
  selectedOptions: readonly InventorySelectedOptionEntry[];
}>;

export function isRawDefault(assertion: ChannelSkuFormAssertion | null): assertion is "all-raw" | "raw-except-marked" {
  return assertion === "all-raw" || assertion === "raw-except-marked";
}

/**
 * Seller-facing question kinds. Each one has exactly one recovery action: pick an option, except
 * `confirm-raw-listings`, which every SKU waiting on form shares: one account-level answer.
 */
export type ChannelSkuQuestion =
  | "confirm-raw-listings"
  | "choose-form"
  | "choose-condition"
  | "choose-printing"
  | "choose-language"
  | "choose-details";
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
      /** Present when the item has a form: what proved it. */
      formEvidence: ChannelSkuFormEvidence | null;
      /** Only the edition the card came in names its printing, so it may not join another printing of the seller's. */
      printingSettledByCard?: true;
    }>
  | Readonly<{
      kind: "needs-you";
      question: ChannelSkuQuestion;
      catalogItemId: string;
      dimensionId: string;
      /** The only options the seller may pick, in Catalog order: each one is still consistent with the facts. */
      optionIds: readonly string[];
      selectedOptions: readonly InventorySelectedOptionEntry[];
      /** For `confirm-raw-listings` only: the Product this SKU becomes once the seller confirms raw cards. */
      rawCandidate: ChannelSkuRawCandidate | null;
    }>
  | Readonly<{ kind: "excluded"; reason: ChannelSkuExclusion }>;

type FactDimension = "form" | "condition" | "printing" | "language";

const dimensionNames: Readonly<Record<FactDimension, readonly string[]>> = {
  form: ["form", "product form"],
  condition: ["condition"],
  printing: ["printing", "finish"],
  language: ["language"],
};
/**
 * The question asked when an item models no printing and nothing proves which printing it stands
 * for: the seller confirms their listing's own printing is this item. It is no Catalog dimension,
 * and its one option names the SKU's printing, so an answer never carries over to another printing.
 */
export const channelSkuPrintingConfirmationDimensionId = "channel-sku:printing";
export function channelSkuPrintingConfirmationOptionId(printing: string): string {
  return `printing:${key(printing)}`;
}

/**
 * Whether two SKUs of one card name the same printing. TCGplayer has more than one name for an
 * edition (`1st Edition`, `First Edition`); every other name is compared as it is written.
 */
export function isSamePrinting(one: string, other: string): boolean {
  if (key(one) === key(other)) return true;
  const editions = tcgplayerOptionKeysFor(one, tcgplayerYugiohPrintingSynonyms);
  return tcgplayerOptionKeysFor(other, tcgplayerYugiohPrintingSynonyms).some((edition) => editions.includes(edition));
}

/** Values that carry no distinction when the Catalog Item has no dimension for them. */
const neutralValues: Readonly<Record<"condition" | "printing", readonly string[]>> = {
  condition: ["sealed", "unopened"],
  printing: ["normal", "sealed"],
};

function key(value: string): string {
  return normalizeTcgplayerOptionName(value);
}

/**
 * Every dimension of the item that a fact speaks to, in schema order. An item may model a printing
 * twice (a Printing and a Finish): the fact must then prove an option in each, so none is filled
 * from anything but the fact itself.
 */
function findDimensions(
  schema: InventoryProductSchema | null,
  kind: FactDimension,
): readonly InventoryProductDimension[] {
  if (!schema) return [];
  const names = new Set(dimensionNames[kind].map(key));
  return schema.dimensions.filter(
    (dimension) => names.has(key(dimension.dimensionName)) || names.has(key(dimension.dimensionId)),
  );
}

/**
 * The Catalog option keys a SKU fact may mean, read through Catalog's own TCGplayer vocabulary.
 * Empty means the fact is not positive evidence for any option. A printing may mean any product
 * line's key for that name (Holofoil is `holofoil` for Pokemon and `foil` for Magic). Form is
 * not reported: a graded condition fits a raw card or a slab a seller lists under that condition,
 * and a sealed one fits an unopened product. These keys only bound the seller's answer.
 */
function optionKeysFor(kind: FactDimension, facts: TcgplayerSkuFacts, languageCode: string | null): readonly string[] {
  switch (kind) {
    case "form":
      if (tcgplayerOptionKeysFor(facts.condition, tcgplayerConditionSynonyms).length > 0) return ["raw", "graded"];
      return neutralValues.condition.some((value) => key(value) === key(facts.condition)) ? ["unopened"] : [];
    case "condition":
      return tcgplayerOptionKeysFor(facts.condition, tcgplayerConditionSynonyms);
    case "printing":
      return tcgplayerOptionKeysFor(facts.printing, tcgplayerAnyPrintingSynonyms);
    case "language":
      return [
        ...(languageCode ? [languageCode] : []),
        ...tcgplayerOptionKeysFor(facts.language, tcgplayerLanguageSynonyms),
      ];
  }
}

/** The options a fact names, in Catalog order: an option is named only when its code is one of the keys. */
function namedOptions(options: readonly InventoryProductOption[], optionKeys: readonly string[]): readonly string[] {
  const keys = new Set(optionKeys.map(key).filter(Boolean));
  return options.filter((option) => keys.has(key(option.code))).map((option) => option.optionId);
}

const questionFor: Readonly<Record<FactDimension, ChannelSkuQuestion>> = {
  form: "choose-form",
  condition: "choose-condition",
  printing: "choose-printing",
  language: "choose-language",
};
const exclusionFor: Readonly<Record<FactDimension, ChannelSkuExclusion>> = {
  form: "condition-not-in-catalog",
  condition: "condition-not-in-catalog",
  printing: "printing-not-in-catalog",
  language: "language-not-in-catalog",
};

/**
 * Whether the choices made so far already keep an option from applying. A clause on a dimension
 * still to be chosen does not, unless the item has no such dimension.
 */
function ruledOut(
  schema: InventoryProductSchema | null,
  option: Pick<ProductSelectionOption, "appliesWhen">,
  selections: Readonly<Record<string, string>>,
): boolean {
  return (option.appliesWhen ?? []).some(({ dimensionId, optionIds }) => {
    const chosen = selections[dimensionId];
    return chosen === undefined
      ? !schema?.dimensions.some((dimension) => dimension.dimensionId === dimensionId)
      : !optionIds.includes(chosen);
  });
}

/**
 * Resolves observed SKU facts to one exact Catalog Product. Only structured identities link: the
 * SKU's provider product's Catalog Item (or the SKU's exact Product reference) plus options mapped
 * from TCGplayer's condition, printing and language through Catalog's TCGplayer vocabulary. A fact
 * the vocabulary does not know, or that names no option of the item, holds the SKU out; no seller
 * answer can override it. Only a fact that names two options of the item is a question, and the
 * seller picks only between those. An exact reference is never trusted on its own: every fact must
 * agree with it, and a listing whose card number differs from the item's is another card. Nothing
 * is matched by title and no language is assumed.
 */
export function resolveChannelSku(
  facts: TcgplayerSkuFacts,
  target: ChannelSkuCatalogTarget | null,
  sellerSelection: readonly InventorySelectedOptionEntry[] = [],
  form: ChannelSkuFormContext = noFormEvidence,
  /** The card number on the seller's listing, when the channel's export gave one. */
  listingNumber: string | null = null,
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
  if (!sameCardNumber(listingNumber, target.cardNumber))
    return { kind: "excluded", reason: "catalog-reference-conflict" };
  const languageCode = languageCodeOf(facts.language);
  // Every fact is checked before anything is asked, so a seller never answers for a SKU that is held out.
  const unsupported = unsupportedFact(schema, facts, languageCode, target.languageCode, target.cardVariant);
  if (unsupported) return { kind: "excluded", reason: unsupported };
  const selection: InventorySelectedOptionEntry[] = [];
  let formEvidence: ChannelSkuFormEvidence | null = null;
  const onlyEdition = !target.holdsOtherPrinting && provesOnlyEdition(target, listingNumber, facts.printing);
  let printingSettledByCard = false;
  const ask = (
    question: ChannelSkuQuestion,
    dimensionId: string,
    optionIds: readonly string[],
    rawCandidate: ChannelSkuRawCandidate | null = null,
  ): ChannelSkuResolution => ({
    kind: "needs-you",
    question,
    catalogItemId: target.catalogItemId,
    dimensionId,
    optionIds,
    selectedOptions: [...selection],
    rawCandidate,
  });

  /** Fills one dimension from the facts; a resolution ends matching here, null moves on. */
  const decide = (kind: FactDimension, dimension: InventoryProductDimension): ChannelSkuResolution | null => {
    // A dimension an earlier answer switched off (a slab's raw condition) is not asked or filled.
    const selections = selectionEntriesToRecord(selection);
    if (!isDimensionActive(dimension, selections)) return null;
    const referenced = exact?.find((entry) => entry.dimensionId === dimension.dimensionId)?.optionId ?? null;
    const possible = dimension.allowedOptions.filter((option) => !ruledOut(schema, option, selections));
    const optionIds = namedOptions(possible, optionKeysFor(kind, facts, languageCode));
    if (optionIds.length === 0) return { kind: "excluded", reason: exclusionFor[kind] };
    if (kind === "form") {
      // One TCGplayer SKU carries raw cards and graded slabs a seller lists under its condition,
      // so neither the condition nor Catalog's SKU reference proves the seller's item. Only the
      // seller does: per SKU, or once for the account ("my TCGplayer listings are raw cards").
      if (referenced !== null && !optionIds.includes(referenced)) {
        return { kind: "excluded", reason: "catalog-reference-conflict" };
      }
      const chosen = sellerSelection.find((entry) => entry.dimensionId === dimension.dimensionId);
      if (chosen && optionIds.includes(chosen.optionId)) {
        selection.push({ dimensionId: dimension.dimensionId, optionId: chosen.optionId });
        formEvidence = { source: "seller-answer" };
        return null;
      }
      // The seller's own earlier mark is evidence this SKU may be a slab, and so is a graded unit in
      // stock unless they said every listing is raw: ask about this SKU itself.
      if (form.sellerMarkedSlab || (form.holdsGradedUnit && form.assertion !== "all-raw"))
        return ask(questionFor.form, dimension.dimensionId, optionIds);
      const rawOption = dimension.allowedOptions.find(
        (option) => key(option.code) === "raw" && optionIds.includes(option.optionId),
      );
      if (isRawDefault(form.assertion) && form.assertedAt) {
        // The seller said their listings are raw cards; an item that cannot be raw contradicts that.
        if (!rawOption) return { kind: "excluded", reason: "condition-not-in-catalog" };
        selection.push({ dimensionId: dimension.dimensionId, optionId: rawOption.optionId });
        formEvidence = {
          source: "seller-confirmed-raw",
          assertion: form.assertion,
          assertedAt: form.assertedAt,
          dimensionId: dimension.dimensionId,
          optionIds,
        };
        return null;
      }
      // Unanswered, or the seller is still marking slabs: held on the one account-level question,
      // carrying the Product it becomes once raw is confirmed. A card that settles its own printing
      // carries none: it is matched then from the card as it is then.
      const ifRaw =
        rawOption && !onlyEdition
          ? resolveChannelSku(
              facts,
              target,
              sellerSelection,
              {
                assertion: "all-raw",
                assertedAt: "1970-01-01T00:00:00.000Z",
                holdsGradedUnit: false,
                sellerMarkedSlab: false,
              },
              listingNumber,
            )
          : null;
      return ask(
        "confirm-raw-listings",
        dimension.dimensionId,
        optionIds,
        ifRaw?.kind === "matched" ? { productId: ifRaw.productId, selectedOptions: ifRaw.selectedOptions } : null,
      );
    }
    if (optionIds.length === 1) {
      if (referenced !== null && referenced !== optionIds[0]) {
        return { kind: "excluded", reason: "catalog-reference-conflict" };
      }
      selection.push({ dimensionId: dimension.dimensionId, optionId: optionIds[0]! });
      return null;
    }
    // The fact names more than one option of this item: only the seller can say which.
    if (referenced !== null && !optionIds.includes(referenced)) {
      return { kind: "excluded", reason: "catalog-reference-conflict" };
    }
    const chosen = sellerSelection.find((entry) => entry.dimensionId === dimension.dimensionId);
    if (chosen && optionIds.includes(chosen.optionId)) {
      if (referenced !== null && referenced !== chosen.optionId) {
        return { kind: "excluded", reason: "catalog-reference-conflict" };
      }
      selection.push({ dimensionId: dimension.dimensionId, optionId: chosen.optionId });
      return null;
    }
    return ask(questionFor[kind], dimension.dimensionId, optionIds);
  };

  for (const kind of ["form", "condition", "printing", "language"] as const) {
    const dimensions = findDimensions(schema, kind);
    if (dimensions.length === 0) {
      if (kind === "language") {
        if (languageCode === null || languageCode !== target.languageCode.trim().toLowerCase()) {
          return { kind: "excluded", reason: "language-not-in-catalog" };
        }
        continue;
      }
      if (kind === "form") continue;
      if (kind === "condition") {
        if (!sealedValue("condition", facts.condition)) return { kind: "excluded", reason: exclusionFor.condition };
        continue;
      }
      const fit = printingWithoutDimension(facts, target.cardVariant);
      if (fit === "excluded") return { kind: "excluded", reason: exclusionFor.printing };
      if (fit === "ask" && onlyEdition) printingSettledByCard = true;
      else if (fit === "ask") {
        // Nothing proves which printing this card stands for, so its listing's printing never
        // defaults to it: the seller confirms, once, that this listing is this card.
        const optionId = channelSkuPrintingConfirmationOptionId(facts.printing);
        const confirmed = sellerSelection.some(
          (entry) => entry.dimensionId === channelSkuPrintingConfirmationDimensionId && entry.optionId === optionId,
        );
        if (!confirmed) return ask(questionFor.printing, channelSkuPrintingConfirmationDimensionId, [optionId]);
      }
      continue;
    }
    for (const dimension of dimensions) {
      const decided = decide(kind, dimension);
      if (decided) return decided;
    }
  }

  // Dimensions TCGplayer does not report (for example an edition) come from the exact reference,
  // else from the seller's answer, and only while the facts leave that dimension in play.
  const answered = new Set(selection.map((entry) => entry.dimensionId));
  for (const entry of [...(exact ?? []), ...sellerSelection]) {
    if (answered.has(entry.dimensionId) || !inPlay(schema, entry, selection)) continue;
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
      formEvidence,
      ...(printingSettledByCard ? { printingSettledByCard } : {}),
    };
  } catch {
    return needsDetails(target, selection);
  }
}

/** The first fact the item cannot carry at all, whatever is answered; null when every fact fits. */
function unsupportedFact(
  schema: InventoryProductSchema | null,
  facts: TcgplayerSkuFacts,
  languageCode: string | null,
  itemLanguageCode: string,
  cardVariant: string | null,
): ChannelSkuExclusion | null {
  for (const kind of ["form", "condition", "printing", "language"] as const) {
    const dimensions = findDimensions(schema, kind);
    // Two form dimensions leave no single question a seller could answer.
    if (kind === "form" && dimensions.length > 1) return "catalog-reference-conflict";
    for (const dimension of dimensions) {
      const optionKeys = optionKeysFor(kind, facts, languageCode);
      if (namedOptions(dimension.allowedOptions, optionKeys).length === 0) return exclusionFor[kind];
    }
    if (dimensions.length > 0 || kind === "form") continue;
    if (kind === "language") {
      if (languageCode === null || languageCode !== itemLanguageCode.trim().toLowerCase()) return exclusionFor[kind];
    } else if (kind === "condition") {
      if (!sealedValue("condition", facts.condition)) return exclusionFor[kind];
    } else if (printingWithoutDimension(facts, cardVariant) === "excluded") {
      return exclusionFor[kind];
    }
  }
  return null;
}

function sealedValue(kind: "condition" | "printing", value: string): boolean {
  return neutralValues[kind].some((neutral) => key(neutral) === key(value));
}

/**
 * Whether a SKU's printing fits an item with no printing dimension. An item whose Card Variant
 * names its printing (a Standard Set Foil card is a Holofoil one) fits exactly the SKUs whose
 * printing means that, and a known variant naming no TCGplayer printing fits none. A sealed
 * product has no printing to prove, so only a neutral one (Normal, Sealed) fits it. For a card
 * whose variant proves nothing (none, another provider's label, or one Catalog could not classify)
 * a printing the vocabulary knows is asked about, never assumed to be Normal, unless
 * `provesOnlyEdition` settles it.
 */
function printingWithoutDimension(facts: TcgplayerSkuFacts, cardVariant: string | null): "fits" | "ask" | "excluded" {
  const named = new Set(tcgplayerOptionKeysFor(facts.printing, tcgplayerAnyPrintingSynonyms).map(key));
  const proven = catalogCardVariantPrintingKeys(cardVariant);
  if (proven !== null) return proven.some((printing) => named.has(key(printing))) ? "fits" : "excluded";
  if (sealedValue("condition", facts.condition)) return sealedValue("printing", facts.printing) ? "fits" : "excluded";
  return named.size > 0 ? "ask" : "excluded";
}

/**
 * Whether a Yu-Gi-Oh! card settles its SKU's printing by itself: its print exists in one edition only,
 * and the SKU is of that edition. The listing has to carry the item's number exactly, since two
 * prints of a card differ in little else (`MRD-041`, `MRD-EN041`). Anything else proves nothing, a
 * SKU of another edition included, and is asked about.
 */
export function provesOnlyEdition(
  item: Readonly<{ blueprintId: string | null; languageCode: string; cardNumber: string | null }>,
  listingNumber: string | null,
  printing: string,
): boolean {
  if (item.blueprintId !== catalogSeedIds.blueprints.yugiohCardPrint || item.languageCode !== "en") return false;
  if (item.cardNumber === null || item.cardNumber !== listingNumber) return false;
  const edition = yugiohSingleEdition(item.cardNumber);
  return edition !== null && tcgplayerOptionKeysFor(printing, tcgplayerYugiohPrintingSynonyms).includes(edition);
}

/**
 * Whether a listing's card number can be this item's. Numbers are compared by their last run of
 * digits before any set total (`025/165` and `25` agree, `TG05` and `TG5` agree), so differing
 * notation never holds a card out while a different card number always does. When both sides
 * also name a collector prefix (the letters before those digits, without a set code's language
 * segment, so `LOB-EN001` and `LOB-001` agree), the prefixes must agree too: `GG05` is not `TG05`.
 * Either side missing, or carrying no digits, proves nothing.
 */
export function sameCardNumber(listingNumber: string | null, itemNumber: string | null): boolean {
  const listing = cardNumberParts(listingNumber);
  const item = cardNumberParts(itemNumber);
  if (listing === null || item === null) return true;
  if (listing.digits !== item.digits) return false;
  return listing.prefix === null || item.prefix === null || listing.prefix === item.prefix;
}

/** A hyphenated language segment of a set code (`LOB-EN001`), which is notation, not a different card. */
const setCodeLanguage = /-(?:EN|EU|NA|JP|JA|KR|KO|DE|FR|IT|SP|ES|PT|AE|E|G|F|I|S|P)-?$/;

function cardNumberParts(value: string | null): Readonly<{ digits: string; prefix: string | null }> | null {
  const head = value?.split("/")[0]?.toUpperCase() ?? "";
  const last = /^(.*?)(\d+)\D*$/.exec(head);
  if (!last) return null;
  const prefix = last[1]!.replace(setCodeLanguage, "").replace(/[^A-Z0-9]/g, "");
  return { digits: last[2]!.replace(/^0+(?=\d)/, ""), prefix: /[A-Z]/.test(prefix) ? prefix : null };
}

/** The language code a TCGplayer language name or abbreviation (`EN`) means, or null when unknown. */
function languageCodeOf(language: string): string | null {
  const named = tcgplayerLanguageCode(language);
  if (named !== null) return named;
  const codes = tcgplayerOptionKeysFor(language, tcgplayerLanguageSynonyms)
    .map(tcgplayerLanguageCode)
    .filter((code): code is string => code !== null);
  return codes.length === 1 ? codes[0]! : null;
}

function inPlay(
  schema: InventoryProductSchema | null,
  entry: InventorySelectedOptionEntry,
  selection: readonly InventorySelectedOptionEntry[],
): boolean {
  const selections = selectionEntriesToRecord(selection);
  const dimension = schema?.dimensions.find((candidate) => candidate.dimensionId === entry.dimensionId);
  const option = dimension?.allowedOptions.find((candidate) => candidate.optionId === entry.optionId);
  return Boolean(
    dimension && option && isDimensionActive(dimension, selections) && !ruledOut(schema, option, selections),
  );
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
  const options = missing?.allowedOptions.filter((option) => !ruledOut(schema, option, record)) ?? [];
  if (!missing || options.length === 0) return { kind: "excluded", reason: "not-in-catalog" };
  return {
    kind: "needs-you",
    question: "choose-details",
    catalogItemId: target.catalogItemId,
    dimensionId: missing.dimensionId,
    optionIds: options.map((option) => option.optionId),
    selectedOptions: selection.filter((entry) => record[entry.dimensionId] === entry.optionId),
    rawCandidate: null,
  };
}
