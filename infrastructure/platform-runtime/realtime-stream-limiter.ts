import type { PgPoolClient, PgTransactionalPool } from "@chase-sets/event-core-postgres";

export type RealtimeStreamLease = Readonly<{
  activeConnectionCount: number;
  renew?: () => Promise<boolean>;
  /** Aborted once the lease no longer counts: whatever it admitted must end. */
  lost?: AbortSignal;
  /** The limiters here report a release that failed to `onReleaseError` and do not reject. */
  release: () => void | Promise<void>;
}>;

export type RealtimeStreamLimitRequest = Readonly<{
  connectionKey: string;
  maxActiveStreams: number;
  maxActiveStreamsPerConnectionKey: number;
}>;

export type RealtimeStreamLimiter = Readonly<{
  acquire: (request: RealtimeStreamLimitRequest) => Promise<RealtimeStreamLease | null>;
  activeConnectionCount?: () => number;
}>;

export type PostgresRealtimeStreamLimiterPool = Pick<PgTransactionalPool, "connect" | "query">;

export type RedisRealtimeStreamLimiterClient = Readonly<{
  eval: (
    script: string,
    options: Readonly<{
      keys: readonly string[];
      arguments: readonly string[];
    }>,
  ) => Promise<number | string>;
}>;

export function createInMemoryRealtimeStreamLimiter(): RealtimeStreamLimiter {
  let activeStreamCount = 0;
  const activeStreamsByConnectionKey = new Map<string, number>();

  return {
    activeConnectionCount: () => activeStreamCount,
    acquire: async (request) => {
      const activeForConnectionKey = activeStreamsByConnectionKey.get(request.connectionKey) ?? 0;
      if (
        activeStreamCount >= request.maxActiveStreams ||
        activeForConnectionKey >= request.maxActiveStreamsPerConnectionKey
      ) {
        return null;
      }

      activeStreamCount += 1;
      activeStreamsByConnectionKey.set(request.connectionKey, activeForConnectionKey + 1);
      let released = false;
      return {
        activeConnectionCount: activeStreamCount,
        release: () => {
          if (released) {
            return;
          }

          released = true;
          activeStreamCount = Math.max(0, activeStreamCount - 1);
          const nextActiveForConnectionKey = Math.max(
            0,
            (activeStreamsByConnectionKey.get(request.connectionKey) ?? 1) - 1,
          );
          if (nextActiveForConnectionKey === 0) {
            activeStreamsByConnectionKey.delete(request.connectionKey);
          } else {
            activeStreamsByConnectionKey.set(request.connectionKey, nextActiveForConnectionKey);
          }
        },
      };
    },
  };
}

/**
 * The leases are the count. The counters are a stored copy that only processes of the previous release
 * read, during a rollout or after a rollback, so a small error that the next open corrects is accepted:
 *
 * - An open that counts between a release's delete and its decrement leaves the copy one too low.
 * - The previous release takes its counter rows in no fixed order, so it can deadlock with a release here,
 *   as two of its own can. The lease is already deleted then, and only the decrement is lost.
 *
 * Everything here takes counter rows in the order of their keys. An open takes them before it counts, in
 * a statement of its own, so the next statement sees every lease committed before the lock. Its rows
 * are its own two and those of every account whose expired leases it deletes. That set stays the same
 * through the open, because a lease is dated far beyond any wait for these locks.
 *
 * A renewal takes no counter row. One that starts just before its lease expires and commits just after an
 * open has counted keeps a stream that open did not count, so a limit can be passed by one until a stream
 * closes. Waiting for the lease rows here instead could deadlock with the previous release, which takes
 * leases before counters.
 */
const lockCountersSql = `INSERT INTO platform_realtime_stream_counters (counter_key, active_count, updated_at)
 SELECT key.counter_key, 0, now()
 FROM (
   SELECT unnest($1::text[])
   UNION
   SELECT 'connection:' || connection_key FROM platform_realtime_stream_leases WHERE expires_at <= now()
 ) AS key(counter_key)
 ORDER BY key.counter_key
 ON CONFLICT (counter_key) DO UPDATE SET updated_at = EXCLUDED.updated_at`;

const storeCountersSql = `UPDATE platform_realtime_stream_counters AS counter
 SET active_count = (
       SELECT COUNT(*)::integer
       FROM platform_realtime_stream_leases AS lease
       WHERE lease.expires_at > now()
         AND counter.counter_key IN ('global', 'connection:' || lease.connection_key)
     ),
     updated_at = now()
 WHERE counter.counter_key IN (
   SELECT unnest($1::text[])
   UNION
   SELECT 'connection:' || connection_key FROM platform_realtime_stream_leases WHERE expires_at <= now()
 )`;

// Skips a lease that another process is deleting, so nothing waits for one while it holds counters.
const deleteExpiredLeasesSql = `DELETE FROM platform_realtime_stream_leases
 WHERE lease_id IN (
   SELECT lease_id FROM platform_realtime_stream_leases WHERE expires_at <= now() FOR UPDATE SKIP LOCKED
 )`;

const decrementCountersSql = `UPDATE platform_realtime_stream_counters
 SET active_count = GREATEST(0, active_count - 1), updated_at = now()
 WHERE counter_key IN (
   SELECT counter_key
   FROM platform_realtime_stream_counters
   WHERE counter_key = ANY($1::text[])
   ORDER BY counter_key
   FOR UPDATE
 )`;

export function createPostgresRealtimeStreamLimiter(
  options: Readonly<{
    pool: PostgresRealtimeStreamLimiterPool;
    leaseTtlMs?: number;
    renewIntervalMs?: number;
    cleanupIntervalMs?: number;
    onRenewalError?: (error: unknown) => void;
    onReleaseError?: (error: unknown) => void;
  }>,
): RealtimeStreamLimiter {
  const leaseTtlMs = options.leaseTtlMs ?? 30_000;
  const renewIntervalMs = options.renewIntervalMs ?? 10_000;
  void options.cleanupIntervalMs;

  return {
    activeConnectionCount: () => 0,
    acquire: async (request) => {
      const leaseId = `${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
      const client: PgPoolClient = await options.pool.connect();
      const globalCounterKey = "global";
      const connectionCounterKey = realtimeStreamConnectionCounterKey(request.connectionKey);
      const counterKeys = [globalCounterKey, connectionCounterKey];

      try {
        // PostgreSQL dates the lease from BEGIN, not from the commit.
        const startedAt = Date.now();
        await client.query("BEGIN");
        await client.query(lockCountersSql, [counterKeys]);
        const countResult = await client.query<{
          counter_key: string;
          active_count: string | number;
        }>(
          `SELECT counter.counter_key, COUNT(lease.lease_id)::integer AS active_count
           FROM unnest($1::text[]) AS counter(counter_key)
           LEFT JOIN platform_realtime_stream_leases AS lease
             ON lease.expires_at > now()
            AND counter.counter_key IN ('global', 'connection:' || lease.connection_key)
           GROUP BY counter.counter_key
           ORDER BY counter.counter_key`,
          [counterKeys],
        );
        const counts = new Map(countResult.rows.map((row) => [row.counter_key, Number(row.active_count)]));
        const activeCount = counts.get(globalCounterKey) ?? 0;
        const connectionCount = counts.get(connectionCounterKey) ?? 0;

        if (activeCount >= request.maxActiveStreams || connectionCount >= request.maxActiveStreamsPerConnectionKey) {
          await client.query("ROLLBACK");
          return null;
        }

        await client.query(
          `INSERT INTO platform_realtime_stream_leases (
             lease_id,
             connection_key,
             expires_at,
             acquired_at
           ) VALUES (
             $1,
             $2,
             now() + ($3::text || ' milliseconds')::interval,
             now()
          )`,
          [leaseId, request.connectionKey, leaseTtlMs],
        );
        await client.query(storeCountersSql, [counterKeys]);
        await client.query(deleteExpiredLeasesSql);
        await client.query("COMMIT");

        let released = false;
        const renew = async () => {
          if (released) {
            return false;
          }

          const result = await options.pool.query(
            `UPDATE platform_realtime_stream_leases
             SET expires_at = now() + ($2::text || ' milliseconds')::interval
             WHERE lease_id = $1
               AND expires_at > now()`,
            [leaseId, leaseTtlMs],
          );
          return (result.rowCount ?? 0) > 0;
        };
        const kept = keepLease({
          renew,
          startedAt,
          leaseTtlMs,
          renewIntervalMs,
          onRenewalError: options.onRenewalError,
        });

        return {
          activeConnectionCount: activeCount + 1,
          renew,
          lost: kept.lost,
          release: async () => {
            if (released) {
              return;
            }

            released = true;
            kept.stop();
            try {
              const removed = await options.pool.query(
                `DELETE FROM platform_realtime_stream_leases WHERE lease_id = $1`,
                [leaseId],
              );
              // The place is free here, whatever becomes of the stored copy.
              if (removed.rowCount !== 0) {
                await options.pool.query(decrementCountersSql, [counterKeys]);
              }
            } catch (error) {
              reportLeaseError(error, options.onReleaseError);
            }
          },
        };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

function realtimeStreamConnectionCounterKey(connectionKey: string): string {
  return `connection:${connectionKey}`;
}

export function createRedisRealtimeStreamLimiter(
  options: Readonly<{
    client: RedisRealtimeStreamLimiterClient;
    namespace?: string;
    leaseTtlSeconds?: number;
    renewIntervalMs?: number;
    onRenewalError?: (error: unknown) => void;
    onReleaseError?: (error: unknown) => void;
  }>,
): RealtimeStreamLimiter {
  const namespace = options.namespace ?? "chase_sets:realtime:streams";
  const leaseTtlSeconds = options.leaseTtlSeconds ?? 60;
  const renewIntervalMs = options.renewIntervalMs ?? Math.max(1_000, Math.floor(leaseTtlSeconds * 500));

  return {
    acquire: async (request) => {
      const leaseId = `${Date.now().toString(36)}:${Math.random().toString(36).slice(2)}`;
      const globalKey = `${namespace}:active`;
      const connectionKey = `${namespace}:connection:${request.connectionKey}`;
      const leaseKey = `${namespace}:lease:${leaseId}`;
      const startedAt = Date.now();
      const result = Number(
        await options.client.eval(ACQUIRE_STREAM_LEASE_SCRIPT, {
          keys: [globalKey, connectionKey, leaseKey],
          arguments: [
            String(request.maxActiveStreams),
            String(request.maxActiveStreamsPerConnectionKey),
            String(leaseTtlSeconds),
          ],
        }),
      );
      if (result < 0) {
        return null;
      }

      let released = false;
      const renew = async () => {
        if (released) {
          return false;
        }

        const renewed = Number(
          await options.client.eval(RENEW_STREAM_LEASE_SCRIPT, {
            keys: [globalKey, connectionKey, leaseKey],
            arguments: [String(leaseTtlSeconds)],
          }),
        );
        return renewed > 0;
      };
      const kept = keepLease({
        renew,
        startedAt,
        leaseTtlMs: leaseTtlSeconds * 1_000,
        renewIntervalMs,
        onRenewalError: options.onRenewalError,
      });
      return {
        activeConnectionCount: result,
        renew,
        lost: kept.lost,
        release: async () => {
          if (released) {
            return;
          }

          released = true;
          kept.stop();
          try {
            await options.client.eval(RELEASE_STREAM_LEASE_SCRIPT, {
              keys: [globalKey, connectionKey, leaseKey],
              arguments: [],
            });
          } catch (error) {
            reportLeaseError(error, options.onReleaseError);
          }
        },
      };
    },
  };
}

/**
 * Renews a lease until it is stopped or lost: a renewal found no lease, or none succeeded before
 * the last confirmed expiry. A failed renewal is tried again within that time, as in the native keeper.
 */
function keepLease(
  input: Readonly<{
    renew: () => Promise<boolean>;
    startedAt: number;
    leaseTtlMs: number;
    renewIntervalMs: number;
    onRenewalError?: (error: unknown) => void;
  }>,
): Readonly<{ lost: AbortSignal; stop: () => void }> {
  const lost = new AbortController();
  let stopped = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    clearInterval(renewalTimer);
    clearTimeout(expiryTimer);
  };
  const lose = () => {
    if (!stopped) {
      stop();
      lost.abort();
    }
  };
  let lastStartedAt = input.startedAt;
  const confirm = (startedAt: number) => {
    lastStartedAt = Math.max(lastStartedAt, startedAt);
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(lose, Math.max(0, lastStartedAt + input.leaseTtlMs - Date.now()));
    expiryTimer.unref?.();
  };
  const renewalTimer = setInterval(() => {
    const startedAt = Date.now();
    const renewal = input.renew().then((renewed) => {
      if (stopped) {
        return renewed;
      }
      if (renewed) {
        confirm(startedAt);
      } else {
        lose();
      }
      return renewed;
    });
    void renewal.catch((error: unknown) => reportLeaseError(error, input.onRenewalError));
  }, input.renewIntervalMs);
  renewalTimer.unref?.();
  confirm(input.startedAt);
  return { lost: lost.signal, stop };
}

function reportLeaseError(error: unknown, onError?: (error: unknown) => void): void {
  try {
    onError?.(error);
  } catch {
    // An observer must never turn a recoverable coordination outage into an
    // unhandled rejection or process exit, or keep a stream from ending.
  }
}

const ACQUIRE_STREAM_LEASE_SCRIPT = `
local global = tonumber(redis.call("GET", KEYS[1]) or "0")
local connection = tonumber(redis.call("GET", KEYS[2]) or "0")
local max_global = tonumber(ARGV[1])
local max_connection = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
if global >= max_global or connection >= max_connection then
  return -1
end
global = redis.call("INCR", KEYS[1])
redis.call("EXPIRE", KEYS[1], ttl)
redis.call("INCR", KEYS[2])
redis.call("EXPIRE", KEYS[2], ttl)
redis.call("SET", KEYS[3], "1", "EX", ttl)
return global
`;

const RENEW_STREAM_LEASE_SCRIPT = `
if redis.call("GET", KEYS[3]) then
  local ttl = tonumber(ARGV[1])
  redis.call("EXPIRE", KEYS[1], ttl)
  redis.call("EXPIRE", KEYS[2], ttl)
  redis.call("EXPIRE", KEYS[3], ttl)
  return 1
end
return 0
`;

const RELEASE_STREAM_LEASE_SCRIPT = `
if redis.call("GET", KEYS[3]) then
  redis.call("DEL", KEYS[3])
  if tonumber(redis.call("GET", KEYS[1]) or "0") > 0 then redis.call("DECR", KEYS[1]) end
  if tonumber(redis.call("GET", KEYS[2]) or "0") > 0 then redis.call("DECR", KEYS[2]) end
end
return 1
`;
