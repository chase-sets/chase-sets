import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type AttemptKey = Readonly<{ surface: string; key: string; windowMs: number }>;
export type AttemptCount = Readonly<{ attempts: number; retryAfterSeconds: number }>;

/**
 * The stored key holds a digest of the person or address. That keeps them out of sight, not secret:
 * somebody with the table could find an address or phone number by trying them all.
 */
export function attemptCountKey({ surface, key }: Pick<AttemptKey, "surface" | "key">) {
  return `${surface}:${createHash("sha256").update(key.trim()).digest("hex")}`;
}

// One statement, so attempts made at the same moment are each counted. Keys are taken in order, so
// two requests that share both keys wait for each other instead of deadlocking.
const COUNT_ATTEMPTS_SQL = `
INSERT INTO auth_attempt_counts AS stored (limit_key, attempts, resets_at)
SELECT attempt.limit_key, 1, now() + attempt.window_ms * interval '1 millisecond'
FROM unnest($1::text[], $2::double precision[]) AS attempt (limit_key, window_ms)
ORDER BY attempt.limit_key
ON CONFLICT (limit_key) DO UPDATE SET
  attempts = CASE WHEN stored.resets_at <= now() THEN 1 ELSE stored.attempts + 1 END,
  resets_at = CASE WHEN stored.resets_at <= now() THEN excluded.resets_at ELSE stored.resets_at END
RETURNING limit_key, attempts, greatest(ceil(extract(epoch FROM resets_at - now())), 1)::integer AS retry_after_seconds`;

// Each new window clears a few that ended, more than it adds, so the table needs no sweep of its own.
const DELETE_ENDED_SQL = `
DELETE FROM auth_attempt_counts
WHERE limit_key IN (
  SELECT limit_key FROM auth_attempt_counts
  WHERE resets_at <= now()
  ORDER BY resets_at
  LIMIT 20
  FOR UPDATE SKIP LOCKED
)`;

/** Counts one attempt against each key and answers the counts in the order the keys came in. */
export async function countAttempts(db: PgQueryable, keys: readonly AttemptKey[]): Promise<readonly AttemptCount[]> {
  const limitKeys = keys.map(attemptCountKey);
  const { rows } = await db.query<{ limit_key: string; attempts: number; retry_after_seconds: number }>(
    COUNT_ATTEMPTS_SQL,
    [limitKeys, keys.map((key) => key.windowMs)],
  );
  // The attempt is counted by now. If this fails, the next new window clears the same rows.
  if (rows.some((row) => row.attempts === 1)) await db.query(DELETE_ENDED_SQL).catch(() => undefined);
  return limitKeys.map((limitKey) => {
    const row = rows.find((candidate) => candidate.limit_key === limitKey);
    if (!row) throw new Error("An Auth attempt was not counted.");
    return { attempts: row.attempts, retryAfterSeconds: row.retry_after_seconds };
  });
}

/**
 * Takes back one attempt that was let through. Attempts over the limit were never let through, so
 * they do not stand in the way of the next one.
 */
export async function uncountAttempts(
  db: PgQueryable,
  keys: readonly Readonly<{ surface: string; key: string; max: number }>[],
): Promise<void> {
  await db.query(
    `
UPDATE auth_attempt_counts AS stored
SET attempts = greatest(least(stored.attempts, attempt.max) - 1, 0)::integer
FROM (
  SELECT held.limit_key, taken.max
  FROM auth_attempt_counts AS held
  JOIN unnest($1::text[], $2::double precision[]) AS taken (limit_key, max) ON taken.limit_key = held.limit_key
  ORDER BY held.limit_key
  FOR UPDATE OF held
) AS attempt
WHERE stored.limit_key = attempt.limit_key`,
    [keys.map(attemptCountKey), keys.map((key) => key.max)],
  );
}
