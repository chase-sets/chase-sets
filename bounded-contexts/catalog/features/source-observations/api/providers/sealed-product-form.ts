import type { SourceObservationSealedProductForm } from "../../domain/domain";

/**
 * A sealed product's form, from its printed name alone: a provider's product type has called theme decks and fat packs
 * booster packs. A form gives a product its size, so a name that says none of the forms, or that may mean a larger or
 * smaller package than the form's usual one, is only "sealed-product" and gets no size.
 */
export function sealedProductFormFromName(
  productName: string,
): Exclude<SourceObservationSealedProductForm, "deck" | "elite-trainer-box" | "tin"> {
  const normalized = productName.trim().toLowerCase();
  if (/\bcase\b/u.test(normalized)) return "sealed-product";
  // Several sold as one product: one pack's or one deck's form would give it one pack's or one deck's size.
  if (/\bset of \d+\b|\b(?:[2-9]|\d{2,})x\b/u.test(normalized)) return "sealed-product";
  // A booster box is also sold as a booster display.
  if (/\bbooster (?:box|display)\b/u.test(normalized)) return "booster-box";
  if (/\bdisplay\b/u.test(normalized)) return "sealed-product";
  if (/\bbooster pack\b/u.test(normalized)) return "booster-pack";
  // Sold in larger packaging than the deck or kit they hold.
  if (/\bblister\b|\b(?:two|2)-player\b|\bcollector['\u2019]s edition\b/u.test(normalized)) return "sealed-product";
  // "Gift Bundle", "Bundle: Compleat Edition" and "Commander Deck Bundle" are other packages than the plain bundle.
  if (/\bbundle\b/u.test(normalized))
    return /(?:^|- |\bbooster )bundle$/u.test(normalized) ? "bundle" : "sealed-product";
  if (/\billumineer['\u2019]s trove\b/u.test(normalized)) return "trove";
  if (/\bgift set\b/u.test(normalized)) return "gift-set";
  if (/\bstarter kit\b/u.test(normalized)) return "starter-kit";
  if (/\bcommander deck\b/u.test(normalized)) return "commander-deck";
  if (/\btheme deck\b/u.test(normalized)) return "theme-deck";
  if (/\bstarter deck\b/u.test(normalized)) return "starter-deck";
  return "sealed-product";
}
