import {
  tcgplayerSharedProductKey,
  type TcgplayerSharedPrinting,
} from "@chase-sets/tcgplayer-market-observations/option-vocabulary";
import type { TcgplayerCardProduct } from "../../../../operator-session/domain/extension/card-products/contract";
import {
  groupBy,
  plainCardName,
  type CardProductExclusionCode,
  type CatalogCardPrinting,
} from "./card-product-matching";

// A Pokemon card source names the product of most cards itself, and every finish of a card has an Item of its
// own. So these cards are matched by number and name, and the keys follow those the other Items already have.
// Issue: https://github.com/chase-sets/chase-sets/issues/15306

export type PokemonCardProductMatch = Readonly<{
  product: TcgplayerCardProduct;
  catalogItemId: string;
  externalKey: string;
}>;

/**
 * The finishes one marketplace product can cover, in the order the card source lists them: the first a card
 * has keeps the plain product key and each other one has the key of its printing.
 */
const sharedFinishes: readonly (readonly [variantKey: string, printing: TcgplayerSharedPrinting | null])[] = [
  ["standard", null],
  ["holofoil", "foil"],
  ["1st-edition", "1st-edition"],
  ["reverse-holo", "reverse-holofoil"],
];

/** A pattern TCGplayer sells as a product of its own. */
const patternVariants: ReadonlyMap<string, string> = new Map([
  ["poke ball pattern", "poke-ball"],
  ["master ball pattern", "master-ball"],
]);

/** Marks that describe the card with this number, and tell it from no other. */
const describingMarks: ReadonlySet<string> = new Set([
  "full art",
  "alternate full art",
  "texture full art",
  "full art promo",
  "alternate art secret",
  "secret",
  "secret rare",
  "prime",
  "shiny",
  "team plasma",
]);

/** "018/113" and "18" are one number, as are "XY01" and "XY1", or "SV1/SV94" and "SV1". */
function cardNumber(value: string): string {
  return value
    .split("/")[0]!
    .trim()
    .toUpperCase()
    .replace(/\d+/g, (digits) => digits.replace(/^0+(?=\d)/, ""));
}

const repeatedNumber = /^#?[A-Z]*\d+[A-Z]?(?:\/[A-Z]*\d+)?$/i;

/** A mark that sells one of the shared finishes as a product of its own: "(Reverse Holofoil)", "(30 - Non-Holo)". */
const separateFinish = /^(?:[#\w/]* ?- )?(?:(?:\w+ )?non-holo|(?:reverse )?holo(?:foil)?|1st edition|unlimited)$/;

/** A finish a source knows, whether or not it has an Item yet. */
export type KnownFinish = Readonly<{ number: string; variantKey: string | null }>;

type PokemonCard = Readonly<{ name: string; pattern: string | null }>;
type ReadCard = PokemonCard | "separate-finish" | null;

/** What a product's name says it is, or null when it has a mark this does not know: a stamp or an event print. */
function readCard(product: TcgplayerCardProduct, itemNames: ReadonlySet<string>): ReadCard {
  const number = cardNumber(product.number!);
  let pattern: string | null = null;
  let unknown = false;
  let isSeparate = false;
  const name = product.productName
    .replace(/\s-\s([A-Z]*\d+[A-Z]?(?:\/[A-Z]*\d+)?)(?=\s*(?:[([]|$))/i, (text, printed: string) =>
      cardNumber(printed) === number ? "" : text,
    )
    .replace(/\(([^()]*)\)|\[([^\][]*)\]/g, (mark, round?: string, square?: string) => {
      const text = (round ?? square ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      const isNumber = (words: string) => repeatedNumber.test(words) && cardNumber(words.replace("#", "")) === number;
      if (isNumber(text)) return "";
      // "(105 Full Art)" repeats the number before it describes the card.
      const [first, ...rest] = text.split(" ");
      const described = rest.length > 0 && isNumber(first!) ? rest.join(" ") : text;
      if (described === "delta species") return "\u03b4";
      if (describingMarks.has(described)) return "";
      const own = patternVariants.get(described);
      if (own && !pattern) {
        pattern = own;
        return "";
      }
      unknown = true;
      isSeparate ||= separateFinish.test(described);
      return mark;
    });
  const plain = plainCardName(name);
  // Some marks are part of the card's own name, as in "Professor's Research [Professor Oak]".
  if (unknown && !itemNames.has(plain)) return isSeparate ? "separate-finish" : null;
  return { name: plain, pattern };
}

/**
 * Pairs a set's Pokemon cards with the Items the Catalog holds, by printed number and name. An Item that has a
 * product keeps it, and a card that fits no Item, or cannot be told from another card, is left out and named.
 */
export function matchPokemonCardProducts(
  input: Readonly<{
    products: readonly TcgplayerCardProduct[];
    printings: readonly CatalogCardPrinting[];
    knownFinishes: readonly KnownFinish[];
    references: readonly Readonly<{ externalKey: string; catalogItemId: string }>[];
  }>,
): Readonly<{
  matches: readonly PokemonCardProductMatch[];
  exclusions: readonly Readonly<{ product: TcgplayerCardProduct; code: CardProductExclusionCode }>[];
}> {
  const matches: PokemonCardProductMatch[] = [];
  const exclusions: { product: TcgplayerCardProduct; code: CardProductExclusionCode }[] = [];
  const printingsByNumber = groupBy(input.printings, ({ number }) => cardNumber(number));
  const finishesByNumber = groupBy(input.knownFinishes, ({ number }) => cardNumber(number));
  const splitNumbers = new Set<string>();
  const keysOfItem = groupBy(input.references, ({ catalogItemId }) => catalogItemId);
  const holdersOfProduct = groupBy(input.references, ({ externalKey }) => externalKey.split(":")[1]!);

  const read: (PokemonCard & { product: TcgplayerCardProduct; number: string })[] = [];
  for (const product of input.products) {
    const number = product.number ? cardNumber(product.number) : "";
    if (!number) {
      exclusions.push({ product, code: "card-number-missing" });
      continue;
    }
    const names = new Set((printingsByNumber.get(number) ?? []).map(({ name }) => plainCardName(name)));
    const card = readCard(product, names);
    if (card === "separate-finish") splitNumbers.add(number);
    if (card && card !== "separate-finish") read.push({ ...card, product, number });
    else exclusions.push({ product, code: "card-version-unknown" });
  }

  for (const group of groupBy(read, ({ number, pattern }) => `${number}|${pattern ?? ""}`).values()) {
    const { number, pattern } = group[0]!;
    const exclude = (cards: typeof group, code: CardProductExclusionCode) => {
      for (const { product } of cards) exclusions.push({ product, code });
    };
    const atNumber = printingsByNumber.get(number) ?? [];
    // A first edition beside a shadowless print belongs to that print's product, which has a set of its own.
    const isShadowless = [...atNumber, ...(finishesByNumber.get(number) ?? [])].some(({ variantKey }) =>
      variantKey?.startsWith("shadowless"),
    );
    const finishes = pattern
      ? [[pattern, null] as const]
      : sharedFinishes.filter(([variantKey]) => !(isShadowless && variantKey === "1st-edition"));
    const items = finishes.map(([variantKey]) => atNumber.filter((printing) => printing.variantKey === variantKey));
    const present = items.flat();
    if (present.length === 0 || items.some((same) => new Set(same.map((item) => item.catalogItemId)).size > 1)) {
      exclude(group, present.length === 0 ? "catalog-item-missing" : "catalog-item-ambiguous");
      continue;
    }

    const held = new Map(present.map((item) => [item.catalogItemId, keysOfItem.get(item.catalogItemId) ?? []]));
    const isHeldHere = ({ product }: (typeof group)[number]) =>
      [...held.values()].flat().some(({ externalKey }) => externalKey.split(":")[1] === String(product.productId));
    const known = group.filter(isHeldHere);
    for (const { product } of known)
      for (const [catalogItemId, keys] of held)
        for (const { externalKey } of keys)
          if (externalKey.split(":")[1] === String(product.productId))
            matches.push({ product, catalogItemId, externalKey });

    const named = group.filter(({ name }) => present.every((item) => plainCardName(item.name) === name));
    const open = named.filter((card) => !known.includes(card));
    exclude(
      group.filter((card) => !known.includes(card) && !named.includes(card)),
      "card-name-differs",
    );
    const without = items
      .flatMap((same) => same.slice(0, 1))
      .filter((item) => held.get(item.catalogItemId)!.length === 0);
    // Where a finish is a product of its own, nothing says which finishes the other product covers.
    if (known.length + open.length !== 1 || (!pattern && splitNumbers.has(number))) {
      exclude(open, "marketplace-product-ambiguous");
      continue;
    }
    const chosen = known[0] ?? open[0]!;
    const isNew = known.length === 0;
    if (isNew && [...held.values()].some((keys) => keys.length > 0)) {
      exclude([chosen], "catalog-item-has-another-product");
      continue;
    }
    if (without.length === 0) continue;
    // A product that is already here keeps its links, but gives no further one unless it is named as new ones are.
    if (!named.includes(chosen)) {
      exclude([chosen], "card-name-differs");
      continue;
    }
    const productId = String(chosen.product.productId);
    if ((holdersOfProduct.get(productId) ?? []).some(({ catalogItemId }) => !held.has(catalogItemId))) {
      exclude([chosen], "marketplace-product-on-another-item");
      continue;
    }
    const plainKey = `product:${productId}`;
    const plainIsTaken = (holdersOfProduct.get(productId) ?? []).some(({ externalKey }) => externalKey === plainKey);
    // An Item with another product means the finishes here are not all this one's.
    if (
      !isNew &&
      present.some((item) =>
        held.get(item.catalogItemId)!.some(({ externalKey }) => externalKey.split(":")[1] !== productId),
      )
    )
      continue;
    // A finish that waits for its Item keeps its place, so the key does not depend on what is promoted first.
    const existing = new Set(
      [...atNumber, ...(finishesByNumber.get(number) ?? [])].map(({ variantKey }) => variantKey),
    );
    const first = finishes.find(([variantKey]) => existing.has(variantKey))![0];
    for (const item of without) {
      const printing = sharedFinishes.find(([variantKey]) => variantKey === item.variantKey)?.[1];
      if (item.variantKey === first && !plainIsTaken)
        matches.push({ product: chosen.product, catalogItemId: item.catalogItemId, externalKey: plainKey });
      else if (printing)
        matches.push({
          product: chosen.product,
          catalogItemId: item.catalogItemId,
          externalKey: tcgplayerSharedProductKey(productId, printing),
        });
      else exclude([chosen], "marketplace-product-on-another-item");
    }
  }
  return { matches, exclusions };
}
