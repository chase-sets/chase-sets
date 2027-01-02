import type { TcgplayerCardProduct } from "../../../../operator-session/domain/extension/card-products/contract";

/** One printing the Catalog holds as an Item, by the identity its own card source gave it. */
export type CatalogCardPrinting = Readonly<{
  catalogItemId: string;
  name: string;
  number: string;
  /** The rarity of a Yu-Gi-Oh! card, or the art of a One Piece card; null is a One Piece card's ordinary art. */
  variantKey: string | null;
}>;

export type CardProductExclusionCode =
  | "card-number-missing"
  | "card-version-unknown"
  | "card-name-differs"
  | "catalog-item-missing"
  | "catalog-item-ambiguous"
  | "marketplace-product-ambiguous"
  | "catalog-item-has-another-product"
  | "marketplace-product-on-another-item"
  | "catalog-item-refused";

export type CardProductMatches = Readonly<{
  matches: readonly Readonly<{ product: TcgplayerCardProduct; printing: CatalogCardPrinting }>[];
  exclusions: readonly Readonly<{ product: TcgplayerCardProduct; code: CardProductExclusionCode }>[];
}>;

type CardVersion = Readonly<{ variantKey: string | null; name: string }>;

// Marketplace names carry marks in parentheses: "Yamato (121) (Alternate Art)". Case and punctuation differ by source.
const parenthesized = /\(([^()]*)\)/g;
/** A card name without case, accents or punctuation. */
export const plainCardName = (value: string) =>
  value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
const squeeze = (value: string) => value.replace(/\s+/g, " ").trim();
const printedNumber = (value: string) => value.trim().toUpperCase();

export function groupBy<T>(values: readonly T[], keyOf: (value: T) => string): ReadonlyMap<string, readonly T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const group = groups.get(keyOf(value));
    if (group) group.push(value);
    else groups.set(keyOf(value), [value]);
  }
  return groups;
}

// The arts a One Piece card can have besides its ordinary one, by the mark TCGplayer gives each.
const onePieceArts: ReadonlyMap<string, string> = new Map([
  ["alternate art", "altArt"],
  ["parallel", "altArt"],
  ["box topper", "altArt"],
  ["sp", "specialAltArt"],
  ["manga", "mangaAltArt"],
]);
const onePieceArtOrder = ["altArt", "specialAltArt", "mangaAltArt"];

/** The art a One Piece product's name says it has, or null when the name says something this does not know. */
function onePieceVersion(product: TcgplayerCardProduct, itemNames: ReadonlySet<string>): CardVersion | null {
  const number = printedNumber(product.number!);
  const shortNumber = number.slice(number.lastIndexOf("-") + 1);
  let art: string | null = null;
  let unknown = false;
  const name = product.productName
    .replace(new RegExp(`\\s-\\s${number.replace(/[^A-Z0-9]/g, "\\$&")}(?=\\s|$)`, "i"), "")
    .replace(parenthesized, (mark, text: string) => {
      const value = squeeze(text).toLowerCase();
      if (value.toUpperCase() === number || value === shortNumber) return "";
      const next = onePieceArts.get(value);
      if (!next) {
        unknown = true;
        return mark;
      }
      if (!art || onePieceArtOrder.indexOf(next) > onePieceArtOrder.indexOf(art)) art = next;
      return "";
    });
  // An unknown mark may be part of the card's own name, as in "Mr.2.Bon.Kurei(Bentham)".
  if (unknown && !itemNames.has(plainCardName(name))) return null;
  return { variantKey: art, name: plainCardName(name) };
}

/** Yu-Gi-Oh! prints one card in several rarities under one number, so the rarity names the printing. */
function yugiohVersion(product: TcgplayerCardProduct): CardVersion | null {
  if (!product.rarityName) return null;
  const rarity = product.rarityName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const name = product.productName.replace(parenthesized, (mark, text: string) =>
    plainCardName(text) === plainCardName(product.rarityName!) ? "" : mark,
  );
  return { variantKey: rarity === "common-short-print" ? "common" : rarity, name: plainCardName(name) };
}

/**
 * Pairs a set's marketplace cards with the printings the Catalog holds, by printed number and version. A card
 * that fits no printing, or that shares one with another card its name does not settle, is left out and named.
 */
export function matchCardProducts(
  input: Readonly<{
    game: string;
    products: readonly TcgplayerCardProduct[];
    printings: readonly CatalogCardPrinting[];
    /** The product ids the marketplace reference of each Item already holds. */
    linkedProducts: ReadonlyMap<string, ReadonlySet<number>>;
    /** The Item each product id is already on. */
    linkedItems: ReadonlyMap<number, string>;
  }>,
): CardProductMatches {
  const matches: { product: TcgplayerCardProduct; printing: CatalogCardPrinting }[] = [];
  const exclusions: { product: TcgplayerCardProduct; code: CardProductExclusionCode }[] = [];
  const key = (number: string, variantKey: string | null) => `${printedNumber(number)}|${variantKey ?? ""}`;
  const byKey = groupBy(input.printings, ({ number, variantKey }) => key(number, variantKey));
  const byNumber = groupBy(input.printings, ({ number }) => printedNumber(number));
  const versions: { product: TcgplayerCardProduct; name: string; key: string }[] = [];
  for (const product of input.products) {
    if (!product.number) {
      exclusions.push({ product, code: "card-number-missing" });
      continue;
    }
    const version =
      input.game === "one-piece"
        ? onePieceVersion(
            product,
            new Set((byNumber.get(printedNumber(product.number)) ?? []).map(({ name }) => plainCardName(name))),
          )
        : yugiohVersion(product);
    if (!version) {
      exclusions.push({ product, code: "card-version-unknown" });
      continue;
    }
    versions.push({ product, name: version.name, key: key(product.number, version.variantKey) });
  }
  for (const [groupKey, group] of groupBy(versions, (version) => version.key)) {
    const exclude = (entries: typeof group, code: CardProductExclusionCode) => {
      for (const { product } of entries) exclusions.push({ product, code });
    };
    const printings = byKey.get(groupKey) ?? [];
    const printing = printings[0];
    if (!printing || printings.length > 1) {
      exclude(group, printing ? "catalog-item-ambiguous" : "catalog-item-missing");
      continue;
    }
    const linked = input.linkedProducts.get(printing.catalogItemId) ?? new Set<number>();
    const already = group.filter(({ product }) => linked.has(product.productId));
    const named = group.filter(({ name }) => name === plainCardName(printing.name));
    const chosen = already[0] ?? (group.length === 1 ? group[0] : named.length === 1 ? named[0] : undefined);
    if (!chosen) {
      exclude(group, "marketplace-product-ambiguous");
      continue;
    }
    exclude(
      group.filter((entry) => entry !== chosen),
      "marketplace-product-ambiguous",
    );
    const holder = input.linkedItems.get(chosen.product.productId);
    if (holder !== undefined && holder !== printing.catalogItemId)
      exclude([chosen], "marketplace-product-on-another-item");
    else if (linked.size > 0 && !linked.has(chosen.product.productId))
      exclude([chosen], "catalog-item-has-another-product");
    else matches.push({ product: chosen.product, printing });
  }
  // Two printings can be one Item. It takes one product, and nothing here says which.
  const byItem = groupBy(matches, ({ printing }) => printing.catalogItemId);
  const sole = ({ printing }: (typeof matches)[number]) => byItem.get(printing.catalogItemId)!.length === 1;
  for (const match of matches)
    if (!sole(match)) exclusions.push({ product: match.product, code: "marketplace-product-ambiguous" });
  return { matches: matches.filter(sole), exclusions };
}
