import prints from "./scrydex-print-pictures.json" with { type: "json" };

/**
 * A file at Scrydex; `null` where the card's one picture at TCGdex already shows this print; or the file of the print
 * that looks most like it, where nobody has a picture of this one.
 */
type ListedPicture = string | null | Readonly<{ like: string }>;
type ListedPrints = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, ListedPicture>>>>>>;

const scrydexPictures = "https://images.scrydex.com/pokemon/";
/**
 * The prints by their set at TCGdex, their number and their variant's key. Each file was fetched before it was
 * listed: most cards have one picture at Scrydex too, and a file it lacks is answered with a card's back.
 */
const listed = new Map(Object.entries<ListedPrints[string]>(prints));

export type PrintPicture = Readonly<{
  /** The address of the file, or null for the card's own picture. */
  url: string | null;
  isOfThisPrint: boolean;
}>;

/** What is listed for one print of an English card, or null where its card's one picture has to do. */
export function printPicture(
  print: Readonly<{ setId: string; number: string; variantKey: string; languageCode: string }>,
): PrintPicture | null {
  if (print.languageCode.toLowerCase() !== "en") return null;
  const picture = listed.get(print.setId)?.[print.number]?.[print.variantKey];
  if (picture === undefined) return null;
  if (picture === null) return { url: null, isOfThisPrint: true };
  const file = typeof picture === "string" ? picture : picture.like;
  return { url: `${scrydexPictures}${file}/large`, isOfThisPrint: typeof picture === "string" };
}

/** Whether the address is one of a print's own picture, which `printPicture` worked out. */
export function isPrintPicture(imageBaseUrl: string | null | undefined): boolean {
  return imageBaseUrl?.startsWith(scrydexPictures) === true;
}

/** What Scrydex answers, as if all were well, for a file it does not have: the back of a card. */
export const scrydexCardBack = "d977d02a927053e6c5b697d30fbadcf97bbe191992ae058bc1bfe10954169633";
