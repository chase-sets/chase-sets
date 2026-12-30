import { Hono } from "hono";

export type HealthProjectionReplaySummary = Readonly<{
  status: "ok" | "degraded";
  totalGroups: number;
  requiredGroups: number;
  initializedGroups: number;
  caughtUpGroups: number;
  behindGroups: number;
  staleGroups: number;
  runningGroups: number;
  errorGroups: number;
  contexts: readonly Readonly<{
    contextName: string;
    totalGroups: number;
    requiredGroups: number;
    initializedGroups: number;
    caughtUpGroups: number;
    behindGroups: number;
    staleGroups: number;
    runningGroups: number;
    errorGroups: number;
  }>[];
}>;

export type HealthProjectionReplayError = Readonly<{
  status: "degraded";
  message: string;
}>;

export type ReadinessCheck = Readonly<{
  name: string;
  check: () => Promise<void>;
}>;

export type ReadinessCheckResult = Readonly<{
  name: string;
  status: "ok" | "degraded";
  message?: string;
}>;

export type ReadinessStatus = Readonly<{
  status: "ok" | "degraded";
  checks: readonly ReadinessCheckResult[];
}>;

// The kubelet probes /health/ready every 10s, but under battery load a single
// probe competes with the projection-status fan-out and auth/actor traffic for
// the small control pool (DATABASE_POOL_MAX=6 on DOKS staging). Sharing one
// dependency evaluation across a short window keeps readiness off the pool's
// hot path: concurrent callers (both /health and /api/health aliases, kubelet
// retries, manual curls) collapse onto one round-trip, and a ≤1s stale window
// cannot meaningfully mask an outage against a 10s probe period. Mirrors the
// coalescing the refresh route already applies.
const READINESS_CHECK_CACHE_TTL_MS = 1_000;

// One projection status reading visits every projection group and takes each
// event store's append fence, so callers share it for longer than a probe.
const PROJECTION_STATUS_CACHE_TTL_MS = 10_000;
// A caller stops waiting after this long. The reading itself goes on, because a
// second one would only queue behind the same database.
const PROJECTION_STATUS_WAIT_MS = 10_000;

// The answer says which check failed. The cause goes to `onCheckFailure`.
const CHECK_FAILURE_MESSAGE = "This check failed. The server log has the cause.";
const PROJECTION_STATUS_FAILURE_MESSAGE = "The projection status could not be read. The server log has the cause.";
const PROJECTION_STATUS_PENDING: HealthStatus = {
  status: "degraded",
  projectionReplayError: { status: "degraded", message: "The projection status is still being read." },
};

export type HealthStatus = Readonly<{
  status: "ok" | "degraded";
  projectionReplay?: HealthProjectionReplaySummary;
  projectionReplayError?: HealthProjectionReplayError;
}>;

export type CheckFailureListener = (check: string, error: unknown) => void;

export function createHealthRoutes(
  options: Readonly<{
    getProjectionReplay?: () => HealthProjectionReplaySummary | Promise<HealthProjectionReplaySummary>;
    readinessChecks?: readonly ReadinessCheck[];
    isDraining?: () => boolean;
    onCheckFailure?: CheckFailureListener;
  }> = {},
): Hono {
  const app = new Hono();
  const evaluateReadinessChecks = shareReading(READINESS_CHECK_CACHE_TTL_MS, () =>
    evaluateChecks(options.readinessChecks ?? [], options.onCheckFailure),
  );
  const readHealthStatus = shareReading(PROJECTION_STATUS_CACHE_TTL_MS, () =>
    resolveHealthStatus(options.getProjectionReplay, options.onCheckFailure),
  );

  app.get("/live", (c) =>
    c.json({
      status: "ok",
    }),
  );

  app.get("/ready", async (c) => {
    const readiness = await resolveReadiness(options, evaluateReadinessChecks);

    return c.json(readiness, readiness.status === "ok" ? 200 : 503);
  });

  app.get("/", async (c) => {
    return c.json(await settleWithin(PROJECTION_STATUS_WAIT_MS, readHealthStatus(), PROJECTION_STATUS_PENDING));
  });

  return app;
}

async function resolveReadiness(
  options: Readonly<{
    isDraining?: () => boolean;
  }>,
  evaluateReadinessChecks: () => Promise<readonly ReadinessCheckResult[]>,
): Promise<ReadinessStatus> {
  // Draining is a cheap local flag and gates graceful shutdown, so it is
  // evaluated fresh on every probe (never cached) — the moment the preStop
  // hook flips it, readiness must fail so the pod leaves the endpoints.
  const processDrainingCheck = options.isDraining?.()
    ? [
        {
          name: "process.draining",
          status: "degraded" as const,
          message: "Process is draining for shutdown.",
        },
      ]
    : [];
  const checks = await evaluateReadinessChecks();
  const allChecks = [...processDrainingCheck, ...checks];
  const status = allChecks.some((check) => check.status === "degraded") ? "degraded" : "ok";

  return {
    status,
    checks: allChecks,
  };
}

// Concurrent callers share the reading in progress, and later callers reuse its
// result until it is `ttlMs` old. `read` reports a failure in its result and
// never rejects, so the kept result is always the most recent completed one.
function shareReading<T>(ttlMs: number, read: () => Promise<T>): () => Promise<T> {
  let cached: Readonly<{ result: T; readAtMs: number }> | undefined;
  let inFlight: Promise<T> | undefined;

  return () => {
    if (cached && Date.now() - cached.readAtMs < ttlMs) {
      return Promise.resolve(cached.result);
    }

    inFlight ??= read()
      .then((result) => {
        cached = { result, readAtMs: Date.now() };
        return result;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
}

async function settleWithin<T>(waitMs: number, reading: Promise<T>, otherwise: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(otherwise), waitMs);
  });
  try {
    return await Promise.race([reading, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function evaluateChecks(
  readinessChecks: readonly ReadinessCheck[],
  onCheckFailure: CheckFailureListener | undefined,
): Promise<readonly ReadinessCheckResult[]> {
  return Promise.all(
    readinessChecks.map(async (check): Promise<ReadinessCheckResult> => {
      try {
        await check.check();
        return {
          name: check.name,
          status: "ok",
        };
      } catch (error) {
        onCheckFailure?.(check.name, error);
        return {
          name: check.name,
          status: "degraded",
          message: CHECK_FAILURE_MESSAGE,
        };
      }
    }),
  );
}

async function resolveHealthStatus(
  getProjectionReplay: (() => HealthProjectionReplaySummary | Promise<HealthProjectionReplaySummary>) | undefined,
  onCheckFailure: CheckFailureListener | undefined,
): Promise<HealthStatus> {
  if (!getProjectionReplay) {
    return { status: "ok" };
  }

  try {
    const projectionReplay = await getProjectionReplay();

    return {
      status: projectionReplay.status,
      projectionReplay,
    };
  } catch (error) {
    onCheckFailure?.("projection.replay", error);
    return {
      status: "degraded",
      projectionReplayError: {
        status: "degraded",
        message: PROJECTION_STATUS_FAILURE_MESSAGE,
      },
    };
  }
}
