import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  publicClientRequestKey,
  rateLimitExceededJsonResponse,
  resolveRateLimitRule,
  type RateLimitRule,
} from "@chase-sets/http/rate-limit";
import { countAttempts, uncountAttempts } from "../read-model/attempt-counts";

type AuthRateLimitDimension = Readonly<{
  surface: string;
  rule: RateLimitRule;
}>;

type AuthRateLimitPairOptions = Readonly<{
  identifier: AuthRateLimitDimension;
  ip: AuthRateLimitDimension;
}>;

type Attempt = AuthRateLimitDimension & Readonly<{ key: string }>;

function configured({ surface, rule }: AuthRateLimitDimension): AuthRateLimitDimension {
  return { surface, rule: resolveRateLimitRule(surface, rule) };
}

function counted(attempts: readonly Attempt[]) {
  return attempts.filter(({ rule }) => !rule.disabled).map((it) => ({ ...it, key: it.key.trim() || "local" }));
}

/** Counts every attempt, then refuses for the first one over its limit. */
async function check(db: PgQueryable, attempts: readonly Attempt[]): Promise<Response | null> {
  const limited = counted(attempts);
  if (limited.length === 0) return null;
  const counts = await countAttempts(
    db,
    limited.map(({ surface, key, rule }) => ({ surface, key, windowMs: rule.windowMs })),
  );
  for (const [index, { surface, key, rule }] of limited.entries()) {
    const { attempts: count, retryAfterSeconds } = counts[index]!;
    if (count > rule.max) {
      return rateLimitExceededJsonResponse(surface, {
        limited: true,
        key,
        count,
        limit: rule.max,
        remaining: 0,
        resetAt: Date.now() + retryAfterSeconds * 1000,
        retryAfterSeconds,
      });
    }
  }
  return null;
}

/** The answer is decided by now. Failing to take the attempt back only leaves it counted. */
async function uncount(db: PgQueryable, attempts: readonly Attempt[]) {
  const limited = counted(attempts);
  if (limited.length === 0) return;
  await uncountAttempts(
    db,
    limited.map(({ surface, key, rule }) => ({ surface, key, max: rule.max })),
  ).catch(() => undefined);
}

/** One limit on one kind of key, counted across every API process. */
export function createAuthRateLimit(surface: string, rule: RateLimitRule) {
  const limit = configured({ surface, rule });
  return {
    check: (db: PgQueryable, key: string) => check(db, [{ ...limit, key }]),
    uncount: (db: PgQueryable, key: string) => uncount(db, [{ ...limit, key }]),
  };
}

/**
 * Keeps identifier and network limits paired so every guarded auth attempt is
 * counted against both dimensions, even when one dimension is already over
 * its limit.
 *
 * A limit on failures checks first, so guesses sent together are each counted
 * before any of them is answered, and then runs the work through `judge`.
 */
export function createAuthRateLimitPair(options: AuthRateLimitPairOptions) {
  const identifier = configured(options.identifier);
  const ip = configured(options.ip);

  function attempts(request: Request, identifierKey: string): readonly Attempt[] {
    return [
      { ...identifier, key: identifierKey },
      { ...ip, key: publicClientRequestKey(request) },
    ];
  }

  return {
    check: (db: PgQueryable, request: Request, identifierKey: string) => check(db, attempts(request, identifierKey)),
    /** Keeps the counted attempt only when `isWrong` says so. An error judged nothing, so it is taken back too. */
    async judge<Outcome>(
      db: PgQueryable,
      request: Request,
      identifierKey: string,
      work: () => Promise<Outcome>,
      isWrong: (outcome: Outcome) => boolean,
    ): Promise<Outcome> {
      let wrong = false;
      try {
        const outcome = await work();
        wrong = isWrong(outcome);
        return outcome;
      } finally {
        if (!wrong) await uncount(db, attempts(request, identifierKey));
      }
    },
  };
}
