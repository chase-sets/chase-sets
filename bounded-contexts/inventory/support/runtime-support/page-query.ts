/**
 * A page number as the caller wrote it, or null when it does not name a whole one. The read holds a number
 * that is out of range within `least` and `most`, so one is refused only when what it is held to is not whole.
 */
export function pageNumber(
  written: string | undefined,
  usual: number,
  least: number,
  most = Number.POSITIVE_INFINITY,
): number | null {
  const number = written === undefined ? usual : Number(written);
  return Number.isSafeInteger(Math.min(Math.max(number, least), most)) ? number : null;
}
