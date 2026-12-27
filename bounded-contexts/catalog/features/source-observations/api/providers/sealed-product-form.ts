/**
 * A sealed product's form, from its printed name alone: a provider's product type has called theme decks and fat packs
 * booster packs. A name that says none of the forms is only "sealed-product", so its size is never guessed.
 */
export function sealedProductFormFromName(
  productName: string,
): "booster-pack" | "booster-box" | "bundle" | "deck" | "sealed-product" {
  const normalized = productName.trim().toLowerCase();
  if (/\bcase\b/u.test(normalized)) return "sealed-product";
  // Several sold as one product: one pack's or one deck's form would give it one pack's or one deck's size.
  if (/\bset of \d+\b|\b\d+x\b|\bbooster packs\b/u.test(normalized)) return "sealed-product";
  // A booster box is also sold as a booster display.
  if (/\bbooster (?:box|display)\b/u.test(normalized)) return "booster-box";
  if (/\bdisplay\b/u.test(normalized)) return "sealed-product";
  if (normalized.includes("booster pack")) return "booster-pack";
  // Magic sold its bundles as fat packs until 2016.
  if (normalized.includes("bundle") || normalized.includes("fat pack")) return "bundle";
  if (normalized.includes("deck")) return "deck";
  return "sealed-product";
}
