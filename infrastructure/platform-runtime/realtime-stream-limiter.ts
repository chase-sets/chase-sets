import { withPgTransaction, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";

export type RealtimeStreamLease = Readonly<{
  activeConnectionCount: number;
  renew?: () => Promise<boolean>;
  /** Aborted once the lease no longer counts: whatever it admitted must end. */
  lost?: AbortSignal;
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
 * The leases are the count. The counters are a stored copy for processes of the previous release,
 * which read them: the number of lease rows, expired ones too, because those processes subtract an
 * expired lease when they delete it.
 *
 * Whatever writes a counter first locks the whole table, in a statement of its own. The next
 * statement then sees every lease, and nothing is held while waiting. Row locks cannot promise
 * that: the previous release takes the global row and an account's row in either order.
 */
const lockCountersSql = `LOCK TABLE platform_realtime_stream_counters IN EXCLUSIVE MODE`;

const storeCountersSql = `INSERT INTO platform_realtime_stream_counters (counter_key, active_count, updated_at)
 SELECT counter.counter_key, COUNT(lease.lease_id)::integer, now()
 FROM unnest($1::text[]) AS counter(counter_key)
 LEFT JOIN platform_realtime_stream_leases AS lease
   ON counter.counter_key IN ('global', 'connection:' || lease.connection_key)
 GROUP BY counter.counter_key
 ON CONFLICT (counter_key) DO UPDATE
 SET active_count = EXCLUDED.active_count, updated_at = EXCLUDED.updated_at`;

export function createPostgresRealtimeStreamLimiter(
  options: Readonly<{
    pool: PostgresRealtimeStreamLimiterPool;
    leaseTtlMs?: number;
    renewIntervalMs?: number;
    cleanupIntervalMs?: number;
    onRenewalError?: (error: unknown) => void;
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

      try {
        // PostgreSQL dates the lease from BEGIN, not from the commit.
        const startedAt = Date.now();
        await client.query("BEGIN");
        await client.query(lockCountersSql);
        await cleanupExpiredRealtimeStreamLeases(client);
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
          [[globalCounterKey, connectionCounterKey]],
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
        await client.query(storeCountersSql, [[globalCounterKey, connectionCounterKey]]);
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
            // The place is free here, whatever becomes of the stored copy.
            const removed = await options.pool.query(
              `DELETE FROM platform_realtime_stream_leases WHERE lease_id = $1`,
              [leaseId],
            );
            if (removed.rowCount === 0) {
              return;
            }
            await withPgTransaction(options.pool, async (transaction) => {
              await transaction.query(lockCountersSql);
              await transaction.query(storeCountersSql, [[globalCounterKey, connectionCounterKey]]);
            });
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

async function cleanupExpiredRealtimeStreamLeases(client: PgPoolClient) {
  // The admission stores the global count itself.
  await client.query(
    `WITH expired AS (
       DELETE FROM platform_realtime_stream_leases
       WHERE expires_at <= now()
       RETURNING connection_key
     )
     UPDATE platform_realtime_stream_counters AS counter
     SET active_count = (
           SELECT COUNT(*)::integer
           FROM platform_realtime_stream_leases AS lease
           WHERE lease.expires_at > now()
             AND counter.counter_key = 'connection:' || lease.connection_key
         ),
         updated_at = now()
     WHERE counter.counter_key IN (SELECT 'connection:' || connection_key FROM expired)`,
  );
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
          await options.client.eval(RELEASE_STREAM_LEASE_SCRIPT, {
            keys: [globalKey, connectionKey, leaseKey],
            arguments: [],
          });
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
    observeLeaseRenewal(renewal, input.onRenewalError);
  }, input.renewIntervalMs);
  renewalTimer.unref?.();
  confirm(input.startedAt);
  return { lost: lost.signal, stop };
}

function observeLeaseRenewal(renewal: Promise<boolean>, onError?: (error: unknown) => void): void {
  void renewal.catch((error: unknown) => {
    try {
      onError?.(error);
    } catch {
      // A background lease-renewal observer must never turn a recoverable
      // coordination outage into an unhandled rejection or process exit.
    }
  });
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
