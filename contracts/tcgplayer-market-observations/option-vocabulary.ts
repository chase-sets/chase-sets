/**
 * TCGplayer's own names for a SKU's condition, printing and language, grouped under the Catalog
 * option key each name means. Catalog's TCGplayer provider profiles map SKUs to Catalog options
 * with these lists, and Inventory resolves a seller's SKUs with the same lists, so both read
 * TCGplayer's words the same way. A name missing here is unknown evidence, never a guess.
 */
export type TcgplayerOptionSynonym = Readonly<{ optionKey: string; providerValues: readonly string[] }>;

export const tcgplayerConditionSynonyms = [
  { optionKey: "pristine", providerValues: ["Pristine"] },
  { optionKey: "mint", providerValues: ["Mint"] },
  { optionKey: "near-mint", providerValues: ["Near Mint", "Near-Mint", "NM"] },
  { optionKey: "excellent", providerValues: ["Excellent", "Lightly Played", "LP"] },
  { optionKey: "good", providerValues: ["Good", "Moderately Played", "MP"] },
  { optionKey: "poor", providerValues: ["Poor", "Heavily Played", "HP"] },
  { optionKey: "damaged", providerValues: ["Damaged", "DMG"] },
] as const satisfies readonly TcgplayerOptionSynonym[];

/** The printing names most TCGplayer product lines use. */
export const tcgplayerPrintingSynonyms = [
  { optionKey: "normal", providerValues: ["Normal", "Standard"] },
  { optionKey: "holofoil", providerValues: ["Holofoil", "Holo", "Foil"] },
  { optionKey: "reverse-holofoil", providerValues: ["Reverse Holofoil", "Reverse Holo", "Reverse"] },
] as const satisfies readonly TcgplayerOptionSynonym[];

export const tcgplayerMagicPrintingSynonyms = [
  { optionKey: "normal", providerValues: ["Normal", "Standard", "Nonfoil", "Non-Foil"] },
  { optionKey: "foil", providerValues: ["Foil", "Holofoil"] },
] as const satisfies readonly TcgplayerOptionSynonym[];

/** Yu-Gi-Oh SKUs name the edition where other product lines name the printing. */
export const tcgplayerYugiohPrintingSynonyms = [
  { optionKey: "unlimited", providerValues: ["Unlimited", "Unlimited Edition"] },
  { optionKey: "first-edition", providerValues: ["1st Edition", "First Edition", "1st"] },
  { optionKey: "limited", providerValues: ["Limited", "Limited Edition"] },
  { optionKey: "duel-terminal", providerValues: ["Duel Terminal"] },
] as const satisfies readonly TcgplayerOptionSynonym[];

/**
 * Pokemon cards printed in two editions: TCGplayer names a holo's edition and finish together, and
 * a card without foil by its edition alone, as Yu-Gi-Oh does.
 */
export const tcgplayerPokemonEditionPrintingSynonyms = [
  { optionKey: "unlimited-holofoil", providerValues: ["Unlimited Holofoil"] },
  { optionKey: "first-edition-holofoil", providerValues: ["1st Edition Holofoil", "First Edition Holofoil"] },
] as const satisfies readonly TcgplayerOptionSynonym[];

export const tcgplayerOnePiecePrintingSynonyms = [
  { optionKey: "normal", providerValues: ["Normal", "Standard"] },
  { optionKey: "foil", providerValues: ["Foil", "Holofoil"] },
  { optionKey: "parallel", providerValues: ["Parallel", "Parallel Foil"] },
] as const satisfies readonly TcgplayerOptionSynonym[];

export const tcgplayerLorcanaPrintingSynonyms = [
  { optionKey: "normal", providerValues: ["Normal", "Standard"] },
  { optionKey: "foil", providerValues: ["Foil", "Cold Foil", "Holofoil"] },
  { optionKey: "enchanted", providerValues: ["Enchanted", "Alternate Art", "Alt Art"] },
] as const satisfies readonly TcgplayerOptionSynonym[];

/** Every printing name above, from every product line: a SKU's printing means one of these keys. */
export const tcgplayerAnyPrintingSynonyms: readonly TcgplayerOptionSynonym[] = Object.freeze([
  ...tcgplayerPrintingSynonyms,
  ...tcgplayerMagicPrintingSynonyms,
  ...tcgplayerYugiohPrintingSynonyms,
  ...tcgplayerPokemonEditionPrintingSynonyms,
  ...tcgplayerOnePiecePrintingSynonyms,
  ...tcgplayerLorcanaPrintingSynonyms,
]);

/**
 * The TCGplayer printing keys a Catalog Item's card variant proves, by the variant label Catalog
 * writes to the item's Card Variant field. Catalog's TCGdex profile, its Magic and Lorcana
 * finishes and its One Piece printings name these labels; a Catalog test keeps this list in step
 * with them. TCGplayer calls the ordinary print of a card with a 1st Edition Unlimited, and sells
 * Shadowless cards as Unlimited SKUs of their own product. A ball pattern is a product of its own too, sold as
 * Holofoil up to White Flare and as Reverse Holofoil in Ascended Heroes. A label not listed here, including
 * another provider's and one Catalog could not classify, is not printing evidence either way.
 */
export const catalogCardVariantPrintings = [
  { label: "Standard Set", printingKeys: ["normal", "unlimited"] },
  { label: "Standard Set Foil", printingKeys: ["holofoil", "unlimited-holofoil"] },
  { label: "Unlimited", printingKeys: ["normal", "unlimited"] },
  { label: "Unlimited Foil", printingKeys: ["holofoil", "unlimited-holofoil"] },
  { label: "Shadowless", printingKeys: ["unlimited", "unlimited-holofoil"] },
  { label: "Shadowless - Red Cheeks", printingKeys: ["unlimited", "unlimited-holofoil"] },
  { label: "Error - Red Cheeks (1st Edition)", printingKeys: ["first-edition"] },
  { label: "Error - No Symbol", printingKeys: ["holofoil", "unlimited-holofoil"] },
  { label: "Error - Holo Cutout", printingKeys: ["holofoil", "unlimited-holofoil"] },
  { label: "Error - No Holo", printingKeys: ["normal", "unlimited", "holofoil", "unlimited-holofoil"] },
  { label: "1999-2000 Print", printingKeys: ["unlimited", "unlimited-holofoil"] },
  { label: "1st Edition", printingKeys: ["first-edition", "first-edition-holofoil"] },
  { label: "Parallel Set - Reverse Foil", printingKeys: ["reverse-holofoil"] },
  { label: "Parallel Set", printingKeys: ["reverse-holofoil"] },
  { label: "Parallel Set - Energy Foil", printingKeys: ["reverse-holofoil"] },
  { label: "Parallel Set - Firework Foil", printingKeys: ["reverse-holofoil"] },
  { label: "Parallel Set - Set Logo Stamp", printingKeys: ["reverse-holofoil"] },
  { label: "Premium Parallel Set - Poke Ball", printingKeys: ["holofoil", "reverse-holofoil"] },
  { label: "Premium Parallel Set - Master Ball", printingKeys: ["holofoil"] },
  { label: "Premium Parallel Set - Dusk Ball", printingKeys: ["reverse-holofoil"] },
  { label: "Premium Parallel Set - Friend Ball", printingKeys: ["reverse-holofoil"] },
  { label: "Premium Parallel Set - Love Ball", printingKeys: ["reverse-holofoil"] },
  { label: "Premium Parallel Set - Quick Ball", printingKeys: ["reverse-holofoil"] },
  { label: "Premium Parallel Set - Team Rocket", printingKeys: ["reverse-holofoil"] },
  { label: "Nonfoil", printingKeys: ["normal"] },
  { label: "Foil", printingKeys: ["foil"] },
  { label: "Etched Foil", printingKeys: ["foil"] },
] as const satisfies readonly Readonly<{ label: string; printingKeys: readonly string[] }>[];
/**
 * Catalog labels a print that did not come in a booster pack, such as a stamped promo, with this prefix. Each is a
 * TCGplayer product of its own, so the product tells the print and its SKU only the finish.
 */
export const catalogSpecialPrintCardVariantPrefix = "Special Print - ";
const specialPrintPrintingKeys = [
  "normal",
  "holofoil",
  "reverse-holofoil",
  "unlimited",
  "unlimited-holofoil",
] as const satisfies readonly string[];
/** Catalog labels an unrecognized TCGdex variant with this prefix: a variant whose printing is unknown. */
export const catalogUnclassifiedCardVariantPrefix = "Unclassified Variant";

/**
 * The TCGplayer printing keys an item's card variant proves: null when the label carries no
 * printing evidence either way (no label, another provider's, or one Catalog could not classify),
 * empty when the variant is known but matches no TCGplayer printing.
 */
export function catalogCardVariantPrintingKeys(cardVariant: string | null): readonly string[] | null {
  if (cardVariant === null) return null;
  const value = normalizeTcgplayerOptionName(cardVariant);
  if (!value) return null;
  if (value.startsWith(normalizeTcgplayerOptionName(catalogSpecialPrintCardVariantPrefix))) {
    return specialPrintPrintingKeys;
  }
  const known = catalogCardVariantPrintings.find((entry) => normalizeTcgplayerOptionName(entry.label) === value);
  return known ? known.printingKeys : null;
}

/** Whether a card variant's label proves that a TCGplayer SKU of this printing is that card. */
export function catalogCardVariantProvesPrinting(cardVariant: string | null, printing: string): boolean {
  const proven = catalogCardVariantPrintingKeys(cardVariant);
  if (proven === null) return false;
  return tcgplayerOptionKeysFor(printing, tcgplayerAnyPrintingSynonyms).some((key) => proven.includes(key));
}

/**
 * The printings TCGplayer can list under another printing's product, where Catalog has an Item for
 * each. One printing keeps the plain `product:` key and the others end theirs with one of these. A
 * printing with a product of its own has the plain key too.
 */
export const tcgplayerSharedPrintings = [
  { sharedPrinting: "foil", printingKeys: ["foil", "unlimited-holofoil"] },
  { sharedPrinting: "1st-edition", printingKeys: ["first-edition", "first-edition-holofoil"] },
  { sharedPrinting: "reverse-holofoil", printingKeys: ["reverse-holofoil"] },
] as const satisfies readonly Readonly<{ sharedPrinting: string; printingKeys: readonly string[] }>[];
export type TcgplayerSharedPrinting = (typeof tcgplayerSharedPrintings)[number]["sharedPrinting"];

/** The shared printing a TCGplayer printing name can mean, in any product line; null for a plain one. */
export function tcgplayerSharedPrinting(printing: string): TcgplayerSharedPrinting | null {
  const keys = tcgplayerOptionKeysFor(printing, tcgplayerAnyPrintingSynonyms);
  const shared = tcgplayerSharedPrintings.find((entry) => entry.printingKeys.some((key) => keys.includes(key)));
  return shared?.sharedPrinting ?? null;
}

/** The Catalog reference key of a card that TCGplayer lists under another printing's product. */
export function tcgplayerSharedProductKey(productId: string, printing: TcgplayerSharedPrinting): string {
  return `product:${productId}:${printing}`;
}

/** Every Catalog reference key that names a TCGplayer product, plain or shared, as a PostgreSQL pattern. */
export const tcgplayerProductKeyPattern = `^product:[1-9][0-9]{0,9}(:(${tcgplayerSharedPrintings
  .map((entry) => entry.sharedPrinting)
  .join("|")}))?$`;

export const tcgplayerLanguageSynonyms = [
  { optionKey: "english", providerValues: ["English", "EN"] },
] as const satisfies readonly TcgplayerOptionSynonym[];

/** Matches TCGplayer names the way Catalog does: case, spacing and punctuation do not count. */
export function normalizeTcgplayerOptionName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** The option keys a TCGplayer name may mean under the given lists, in list order; empty when unknown. */
export function tcgplayerOptionKeysFor(
  providerValue: string,
  synonyms: readonly TcgplayerOptionSynonym[],
): readonly string[] {
  const value = normalizeTcgplayerOptionName(providerValue);
  if (!value) return [];
  const keys: string[] = [];
  for (const synonym of synonyms) {
    if (keys.includes(synonym.optionKey)) continue;
    if (synonym.providerValues.some((name) => normalizeTcgplayerOptionName(name) === value)) {
      keys.push(synonym.optionKey);
    }
  }
  return keys;
}
