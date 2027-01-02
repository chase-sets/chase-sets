/** A keyset position in the due scan; `step` orders the advances made within one lap. */
export type DueScanPosition = Readonly<{ lap: number; step: number; after: string | null }>;

export type DueScanCursor = Readonly<{
  current: () => DueScanPosition;
  /** Advances from `from` past `after`; `null` means the scan was exhausted and wraps to the start. */
  advance: (from: DueScanPosition, after: string | null) => void;
}>;

/**
 * The producer runtime's due-scan continuation. Each tick resumes after the last connection examined
 * by the previous one, so a stable inadmissible prefix cannot starve later connections. An advance
 * computed from a superseded position is dropped, so a late concurrent tick never moves it backwards.
 * A restart begins a new scan; the schedule lock and CAS, not this cursor, keep every mint unique.
 */
export function createDueScanCursor(): DueScanCursor {
  let position: DueScanPosition = { lap: 0, step: 0, after: null };
  return {
    current: () => position,
    advance: (from, after) => {
      const next =
        after === null ? { lap: from.lap + 1, step: 0, after } : { lap: from.lap, step: from.step + 1, after };
      if (next.lap > position.lap || (next.lap === position.lap && next.step > position.step)) position = next;
    },
  };
}

/**
 * A persisted schedule admits a mint only once both its stored due fence and its last scheduled
 * boundary plus the effective interval have passed, so raising the interval never mints early and
 * lowering it never pulls the already-promised fence forward.
 */
export function isScheduleDue(
  schedule: Readonly<{ nextDueAt: string; lastScheduledAt: string }>,
  at: string,
  intervalMs: number,
): boolean {
  const instant = Date.parse(at);
  return Date.parse(schedule.nextDueAt) <= instant && Date.parse(schedule.lastScheduledAt) + intervalMs <= instant;
}

/** The latest boundary at or before `at` on the effective cadence grid; a missed boundary never schedules a backlog. */
export function advanceScheduledBoundary(lastScheduledAt: string, at: string, intervalMs: number): string {
  const start = Date.parse(lastScheduledAt);
  const elapsed = Math.max(0, Date.parse(at) - start);
  return new Date(start + Math.floor(elapsed / intervalMs) * intervalMs).toISOString();
}
