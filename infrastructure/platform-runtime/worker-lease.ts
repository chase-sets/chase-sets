import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type PlatformLease = Readonly<{
  leaseName: string;
  ownerId: string;
  fencingToken: string;
  expiresAt: string;
}>;

export type WorkerLeasePort = Readonly<{
  acquireLease: (
    input: Readonly<{
      leaseName: string;
      ownerId: string;
      ttlMs: number;
      metadata?: Record<string, unknown>;
    }>,
  ) => Promise<PlatformLease | null>;
  renewLease: (lease: PlatformLease, ttlMs: number) => Promise<boolean>;
  releaseLease: (lease: PlatformLease) => Promise<void>;
}>;

type LeaseRow = Readonly<{
  lease_name: string;
  owner_id: string;
  fencing_token: string | number | bigint;
  expires_at: Date | string;
}>;

export function createPostgresWorkerLeasePort(db: PgQueryable): WorkerLeasePort {
  return {
    acquireLease: async (input) => {
      const result = await db.query<LeaseRow>(
        `WITH claimable AS (
           SELECT $1::text AS lease_name
           WHERE NOT EXISTS (
             SELECT 1
             FROM platform_control_leases
             WHERE lease_name = $1
           )
           UNION ALL
           SELECT lease_name
           FROM platform_control_leases
           WHERE lease_name = $1
             AND (
               expires_at <= now()
               OR owner_id = $2
             )
         ),
         next_token AS (
           INSERT INTO platform_control_lease_fencing_tokens (
             lease_name,
             fencing_token,
             updated_at
           )
           SELECT lease_name, 1, now()
           FROM claimable
           ON CONFLICT (lease_name)
           DO UPDATE SET
             fencing_token = platform_control_lease_fencing_tokens.fencing_token + 1,
             updated_at = now()
           RETURNING lease_name, fencing_token
         )
         INSERT INTO platform_control_leases (
           lease_name,
           owner_id,
           fencing_token,
           expires_at,
           metadata,
           acquired_at,
           renewed_at
         )
         SELECT
           $1,
           $2,
           next_token.fencing_token,
           now() + ($3::text || ' milliseconds')::interval,
           $4::jsonb,
           now(),
           now()
         FROM next_token
         ON CONFLICT (lease_name)
         DO UPDATE SET
           owner_id = EXCLUDED.owner_id,
           fencing_token = EXCLUDED.fencing_token,
           expires_at = EXCLUDED.expires_at,
           metadata = EXCLUDED.metadata,
           acquired_at = now(),
           renewed_at = now()
         WHERE platform_control_leases.expires_at <= now()
            OR platform_control_leases.owner_id = EXCLUDED.owner_id
         RETURNING lease_name, owner_id, fencing_token, expires_at`,
        [input.leaseName, input.ownerId, input.ttlMs, JSON.stringify(input.metadata ?? {})],
      );

      return result.rows[0] ? mapLeaseRow(result.rows[0]) : null;
    },
    renewLease: async (lease, ttlMs) => {
      const result = await db.query(
        `UPDATE platform_control_leases
         SET expires_at = now() + ($4::text || ' milliseconds')::interval,
             renewed_at = now()
         WHERE lease_name = $1
           AND owner_id = $2
           AND fencing_token = $3::bigint
           AND expires_at > now()`,
        [lease.leaseName, lease.ownerId, lease.fencingToken, ttlMs],
      );
      return (result.rowCount ?? 0) > 0;
    },
    releaseLease: async (lease) => {
      await db.query(
        `DELETE FROM platform_control_leases
         WHERE lease_name = $1
           AND owner_id = $2
           AND fencing_token = $3::bigint`,
        [lease.leaseName, lease.ownerId, lease.fencingToken],
      );
    },
  };
}

function mapLeaseRow(row: LeaseRow): PlatformLease {
  return {
    leaseName: row.lease_name,
    ownerId: row.owner_id,
    fencingToken: String(row.fencing_token),
    expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
  };
}

type ProjectionGroupLeaseIdentity = Readonly<{ targetContextName: string; projectionName: string }>;

export function createWorkerRunnerLeaseName(runner: Pick<WorkerRunner, "kind" | "name" | "leaseName">): string {
  return runner.leaseName ?? `${runner.kind}:${runner.name}`;
}

export function createProjectionGroupRunnerName(group: ProjectionGroupLeaseIdentity) {
  return `${group.targetContextName}.${group.projectionName}`;
}

export function createProjectionGroupRunnerLeaseName(group: ProjectionGroupLeaseIdentity): string {
  return createWorkerRunnerLeaseName({
    kind: "projection-group",
    name: createProjectionGroupRunnerName(group),
  });
}

export const DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS = 15_000;

export type RunWithRenewedLeaseInput = Readonly<{
  leaseName: string;
  ownerId: string;
  ttlMs: number;
  renewIntervalMs: number;
  /**
   * How long to keep retrying lease acquisition before giving up. The
   * scheduled projection-group runner yields its lease between idle passes,
   * so a short acquisition window lets a queued operation win the lease
   * instead of failing instantly on momentary contention. Defaults to a
   * single attempt.
   */
  acquireTimeoutMs?: number;
  acquireRetryIntervalMs?: number;
  idleInTransactionSessionTimeoutMs?: number;
  statementTimeoutMs?: number;
  /**
   * Upstream abort signal (e.g. the operation execution deadline). When it
   * fires the held lease stops renewing immediately instead of waiting for the
   * next `shouldAbort` poll, so a timed-out operation cannot keep the shared
   * projection-group lease alive against the scheduled runner.
   */
  signal?: AbortSignal;
  shouldAbort?: () => Promise<boolean>;
  abortPollIntervalMs?: number;
  metadata?: Record<string, unknown>;
}>;

/** The lease expired, another owner took it, or the run holding it was told to stop. */
export class WorkerLeaseLostError extends Error {
  constructor(leaseName: string) {
    super(`Lost lease '${leaseName}'.`);
    this.name = "WorkerLeaseLostError";
  }
}

export type LeaseRenewal = Readonly<{
  /** False after `stop`, and once the lease was lost or its confirmed time ran out. */
  isHeld: () => boolean;
  /** Renews at once, or waits for the renewal already sent. It never rejects: a failure reaches `onLost`. */
  renewNow: () => Promise<void>;
  stop: () => void;
}>;

/**
 * Renews a lease or claim until `stop`, and calls `onLost` once if a renewal is refused, fails, or
 * gives no answer before the time last confirmed runs out.
 *
 * The database may extend a lease long before its answer arrives, so each confirmed time counts from
 * before the renewal was sent. An answer that comes too late does not give the lease back.
 */
export function keepLeaseRenewed(
  input: Readonly<{
    ttlMs: number;
    renewIntervalMs: number;
    /** `performance.now()` from before the request that last confirmed the lease. */
    confirmedAtMs: number;
    renew: () => Promise<boolean>;
    onLost: (error?: unknown) => void;
  }>,
): LeaseRenewal {
  let held = true;
  let confirmedUntilMs = 0;
  let renewing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    held = false;
    clearTimeout(timer);
  };
  const lose = (error?: unknown) => {
    if (!held) return;
    stop();
    input.onLost(error);
  };
  // Reads the clock itself, because a busy process runs its timers late.
  const isHeld = () => {
    if (performance.now() >= confirmedUntilMs) lose();
    return held;
  };
  const runAt = (atMs: number, run: () => void) => {
    clearTimeout(timer);
    timer = setTimeout(run, Math.max(0, atMs - performance.now()));
    timer.unref?.();
  };
  const confirm = (sentAtMs: number) => {
    confirmedUntilMs = sentAtMs + input.ttlMs;
    runAt(sentAtMs + input.renewIntervalMs, () => void renewNow());
  };
  const renew = async () => {
    const sentAtMs = performance.now();
    runAt(confirmedUntilMs, () => lose());
    try {
      if (!(await input.renew())) {
        lose();
      } else if (isHeld()) {
        confirm(sentAtMs);
      }
    } catch (error) {
      lose(error);
    } finally {
      renewing = undefined;
    }
  };
  const renewNow = () => (renewing ??= renew());

  confirm(input.confirmedAtMs);
  return { isHeld, renewNow, stop };
}

export async function tryRunWithRenewedLease<T>(
  controlPlane: WorkerLeasePort,
  input: RunWithRenewedLeaseInput,
  work: (context: ProjectionRunContext) => Promise<T>,
): Promise<Readonly<{ acquired: true; result: T }> | Readonly<{ acquired: false }>> {
  const acquired = await acquireLeaseWithinTimeout(controlPlane, input);
  if (!acquired) {
    return { acquired: false };
  }

  const { lease, sentAtMs } = acquired;
  const abortController = new AbortController();
  const renewal = keepLeaseRenewed({
    ttlMs: input.ttlMs,
    renewIntervalMs: input.renewIntervalMs,
    confirmedAtMs: sentAtMs,
    renew: () => controlPlane.renewLease(lease, input.ttlMs),
    onLost: () => abortController.abort(),
  });
  // Chain the held lease off any upstream signal (the operation execution
  // deadline) so an in-flight abort stops lease renewal at once rather than up
  // to one `shouldAbort` poll interval later. Without this a timed-out
  // operation keeps renewing the shared `projection-group:<name>` lease while
  // its leaked work settles, starving the scheduled group runner.
  const abortLease = () => {
    renewal.stop();
    abortController.abort();
  };
  if (input.signal?.aborted) {
    abortLease();
  } else {
    input.signal?.addEventListener("abort", abortLease, { once: true });
  }
  const throwIfLeaseLost = () => {
    if (!renewal.isHeld() || abortController.signal.aborted) {
      throw new WorkerLeaseLostError(lease.leaseName);
    }
  };
  const abortPollTimer =
    input.shouldAbort && input.abortPollIntervalMs && input.abortPollIntervalMs > 0
      ? setInterval(() => {
          void input
            .shouldAbort?.()
            .then((shouldAbort) => {
              if (shouldAbort) abortLease();
            })
            .catch(abortLease);
        }, input.abortPollIntervalMs)
      : null;
  abortPollTimer?.unref?.();

  try {
    const result = await work({
      ownerId: lease.ownerId,
      fencingToken: lease.fencingToken,
      operationId: typeof input.metadata?.operationId === "string" ? (input.metadata.operationId as string) : undefined,
      signal: abortController.signal,
      idleInTransactionSessionTimeoutMs:
        input.idleInTransactionSessionTimeoutMs ?? DEFAULT_PROJECTION_TRANSACTION_IDLE_TIMEOUT_MS,
      statementTimeoutMs: input.statementTimeoutMs,
      throwIfLeaseLost,
    });
    return { acquired: true, result };
  } finally {
    renewal.stop();
    if (abortPollTimer) {
      clearInterval(abortPollTimer);
    }
    input.signal?.removeEventListener("abort", abortLease);
    try {
      await controlPlane.releaseLease(lease);
    } catch (error) {
      // The lease expires by itself, so this must not replace the work's own
      // result or error.
      console.warn("A lease could not be released after its work ended; it stays held until it expires.", {
        type: "worker_lease.release_failed",
        leaseName: lease.leaseName,
        ownerId: lease.ownerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function acquireLeaseWithinTimeout(
  controlPlane: WorkerLeasePort,
  input: RunWithRenewedLeaseInput,
): Promise<Readonly<{ lease: PlatformLease; sentAtMs: number }> | null> {
  const acquireDeadline = Date.now() + Math.max(0, Math.floor(input.acquireTimeoutMs ?? 0));
  const retryIntervalMs = Math.max(50, Math.floor(input.acquireRetryIntervalMs ?? 500));

  for (;;) {
    const sentAtMs = performance.now();
    const lease = await controlPlane.acquireLease({
      leaseName: input.leaseName,
      ownerId: input.ownerId,
      ttlMs: input.ttlMs,
      metadata: input.metadata,
    });
    if (lease) {
      return { lease, sentAtMs };
    }

    const remainingMs = acquireDeadline - Date.now();
    if (remainingMs <= 0) {
      return null;
    }
    if (input.shouldAbort && (await input.shouldAbort())) {
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(retryIntervalMs, remainingMs)));
  }
}
