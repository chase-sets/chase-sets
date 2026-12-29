// Issue: https://github.com/chase-sets/chase-sets/issues/14412
/**
 * Whether one part of a TCGplayer answer (its sales, its listings or its history) contradicts itself or cannot say how
 * much it saw. Such a part never sets a price: the newest good one does, while it is fresh.
 */
export function contradictsItself(coverage: string | null | undefined): boolean {
  return coverage === "inconsistent" || coverage === "unknown";
}

/** The same rule in SQL, after the name of a coverage column. */
export const setsPriceSql = "NOT IN ('inconsistent','unknown')";
