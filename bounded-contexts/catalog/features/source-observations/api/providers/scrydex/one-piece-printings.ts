import type { ScrydexOnePieceCard } from "./adapter";

type ScrydexOnePieceVariant = Readonly<{
  name: string;
  /** The sets this variant was printed in. The first is the set it came out in. */
  printings: readonly string[];
  imageUrls: readonly string[];
}>;

export type ScrydexOnePiecePrinting = Readonly<{
  /** Set on every printing but the ordinary one, which keeps the card's plain key. */
  cardVariantKey?: string;
  cardVariantLabel?: string;
  imageUrls: readonly string[];
}>;

/**
 * The printings a card has in its own set, ordinary one first. A card is often printed more than
 * once under one number (nonfoil, foil, alternate art), and each is its own Catalog Item.
 * Variants that came out in another set are left out, even when they list the card's own set too:
 * a later set reprints cards under their old number. A card with no variant of its own set is one
 * printing without a name.
 */
export function scrydexOnePiecePrintings(
  card: ScrydexOnePieceCard,
  variants: readonly ScrydexOnePieceVariant[],
): readonly ScrydexOnePiecePrinting[] {
  const cardImageUrls = card.imageUrls ?? [];
  const homeSet = new Set([card.expansion?.id, card.expansion?.code].map((key) => key?.toLowerCase()));
  const home = new Map(
    variants
      .filter(({ name, printings: [firstSet] }) => name && firstSet && homeSet.has(firstSet.toLowerCase()))
      .map((variant) => [variant.name, variant]),
  );
  const ordinary = home.get("normal") ?? home.get("foil") ?? [...home.values()][0];
  if (!ordinary) return [{ imageUrls: cardImageUrls }];

  return [
    // The card's own picture shows the ordinary printing, so another printing never borrows it.
    {
      cardVariantLabel: printingLabel(ordinary.name),
      imageUrls: cardImageUrls.length > 0 ? cardImageUrls : ordinary.imageUrls,
    },
    ...[...home.values()]
      .filter((variant) => variant !== ordinary)
      .map(({ name, imageUrls }) => ({
        cardVariantKey: name,
        cardVariantLabel: printingLabel(name),
        imageUrls,
      })),
  ];
}

/** Scrydex's variant name as a buyer reads it: `mangaAltArt` is "Manga Alternate Art". */
function printingLabel(name: string): string {
  if (name === "normal") return "Nonfoil";
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(" ")
    .map((word) => (word.toLowerCase() === "alt" ? "Alternate" : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}
