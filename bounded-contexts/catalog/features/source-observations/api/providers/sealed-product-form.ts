import type { SourceObservationSealedProductForm } from "../../domain/domain";

/** Several sold as one product: "Set of 3", "3x", "x3", "10-Count", "10 Pack". It must not get the size of one. */
const severalAsOne =
  /\bof (?:[2-9]|\d{2,})\b|\b(?:[2-9]|\d{2,})x\b|\bx ?(?:[2-9]|\d{2,})\b|\b(?:[2-9]|\d{2,}|two|three|four|five|six|ten|twelve|double|twin|triple)[- ]?(?:count|ct|pack|pk|pcs?|pieces?)\b/u;

/**
 * Products unlike the others of their form. Collector boosters of two Masters sets are four large packs to a box. For
 * the decks and kits the maker repeats a bundle's size and weight, so nobody can tell which size is theirs.
 */
const unlikeItsForm = new RegExp(
  [
    String.raw`\b(?:commander masters|double masters 2022)\b.*\bcollector booster\b`,
    String.raw`\bfoundations\b.*\bcommander deck\b`,
    String.raw`\bbloomburrow\b.*\bstarter kit\b`,
    String.raw`\b2023\b.*\bstarter kit\b|\bstarter kit\b.*\b2023\b`,
  ].join("|"),
  "u",
);

/**
 * A sealed product's form, from its printed name alone: a provider's product type has called theme decks and fat packs
 * booster packs. A form gives a product its size, so a name that says none of the forms, or that may mean a larger or
 * smaller package than the form's usual one, is only "sealed-product" and gets no size.
 */
export function sealedProductFormFromName(
  productName: string,
): Exclude<SourceObservationSealedProductForm, "deck" | "elite-trainer-box" | "tin"> {
  const normalized = productName.trim().toLowerCase();
  if (/\bcases?\b/u.test(normalized) || severalAsOne.test(normalized) || unlikeItsForm.test(normalized))
    return "sealed-product";
  // Boosters with another number of cards than the ordinary one, and boxes of another size.
  if (/\bjumpstart\b|\b(?:beyond|epilogue|jumbo|mini|half) booster\b/u.test(normalized)) return "sealed-product";
  // A box of collector boosters holds 12 packs. The booster box size is for one of 24 to 36.
  if (/\bcollector booster (?:box|display)\b/u.test(normalized)) return "collector-booster-box";
  // A booster box is also sold as a booster display.
  if (/\bbooster (?:box|display)\b/u.test(normalized)) return "booster-box";
  // A box or display of anything else, and "Booster Pack (3 Packs)".
  if (/\b(?:displays?|box(?:es)?|packs)\b/u.test(normalized)) return "sealed-product";
  // Sold in other packaging than the pack, deck or kit they hold.
  if (/\bblisters?\b|\b(?:two|2)-player\b|\bcollector['\u2019]s edition\b/u.test(normalized)) return "sealed-product";
  // "Gift Bundle", "Bundle: Compleat Edition" and "Commander Deck Bundle" are other packages than the plain bundle.
  if (/\bbundle\b/u.test(normalized))
    return /(?:^|- |\bbooster )bundle$/u.test(normalized) ? "bundle" : "sealed-product";
  if (/\bbooster pack\b/u.test(normalized)) return "booster-pack";
  if (/\billumineer['\u2019]s trove\b/u.test(normalized)) return "trove";
  if (/\bgift set\b/u.test(normalized)) return "gift-set";
  if (/\bstarter kit\b/u.test(normalized)) return "starter-kit";
  if (/\bcommander deck\b/u.test(normalized)) return "commander-deck";
  if (/\btheme deck\b/u.test(normalized)) return "theme-deck";
  if (/\bstarter deck\b/u.test(normalized)) return "starter-deck";
  return "sealed-product";
}
