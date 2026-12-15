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
  ...tcgplayerOnePiecePrintingSynonyms,
  ...tcgplayerLorcanaPrintingSynonyms,
]);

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
