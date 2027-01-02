import singleEditions from "./yugioh-single-editions.json" with { type: "json" };

/** A TCGplayer printing key (`tcgplayerYugiohPrintingSynonyms`) that names an edition. */
export type YugiohSingleEdition = keyof typeof singleEditions.printedNumbers;

const byEdition = Object.entries(singleEditions.printedNumbers) as readonly [
  YugiohSingleEdition,
  Readonly<Record<string, string>>,
][];

/**
 * The only edition an English Yu-Gi-Oh! card was printed in, by the whole number printed on it: `MRD-EN041`
 * and `MRD-041` are different prints. Null when the list names no edition for it, which is so for a
 * card printed in two editions and for one the list does not know; neither says what a copy of it is.
 *
 * The list is `yugioh-single-editions.json`: by edition and by what stands before a number's last
 * digits, the digits themselves as ranges (`001-233,240`). Digits count with their zeros.
 */
export function yugiohSingleEdition(printedNumber: string): YugiohSingleEdition | null {
  let start = printedNumber.length;
  while (start > 0 && /[0-9]/.test(printedNumber[start - 1]!)) start -= 1;
  const prefix = printedNumber.slice(0, start);
  const digits = printedNumber.slice(start);
  if (!digits) return null;
  const found = byEdition.find(
    ([, prefixes]) =>
      Object.hasOwn(prefixes, prefix) &&
      prefixes[prefix]!.split(",").some((range) => {
        const [from, to = from] = range.split("-") as [string, string?];
        // Of equal length, digits compare as text the way their numbers do.
        return digits.length === from.length && from <= digits && digits <= to;
      }),
  );
  return found ? found[0] : null;
}
