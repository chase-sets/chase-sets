/**
 * A page's limit or offset as the caller wrote it, or null when it isn't a whole number. A whole number that is
 * out of range is fine: each read holds it within its own range.
 */
export function pageNumber(written: string | undefined, usual: number): number | null {
  const number = written === undefined ? usual : Number(written);
  return Number.isSafeInteger(number) ? number : null;
}
