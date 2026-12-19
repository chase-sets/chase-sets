import type { TurnaroundListingStateFact } from "./facts";

function before(left: TurnaroundListingStateFact, right: TurnaroundListingStateFact): number {
  return (
    Date.parse(left.at) - Date.parse(right.at) ||
    left.listingId.localeCompare(right.listingId) ||
    left.streamVersion - right.streamVersion
  );
}

/**
 * When stock recorded at `availableFrom` first became orderable through one of its item's
 * Marketplace listings: `availableFrom` itself when a listing was already active then, otherwise
 * the first later activation. `null` when no listing has been active since, so publication stays
 * unknown rather than borrowing an earlier, since-withdrawn publication.
 */
export function firstPublicationAtOrAfter(
  facts: readonly TurnaroundListingStateFact[],
  availableFrom: string,
): string | null {
  const from = Date.parse(availableFrom);
  if (!Number.isFinite(from)) return null;
  const active = new Set<string>();
  for (const fact of [...facts].sort(before)) {
    const at = Date.parse(fact.at);
    if (!Number.isFinite(at)) continue;
    if (at > from) {
      if (active.size > 0) return availableFrom;
      if (fact.state === "active") return fact.at;
      continue;
    }
    if (fact.state === "active") active.add(fact.listingId);
    else active.delete(fact.listingId);
  }
  return active.size > 0 ? availableFrom : null;
}
