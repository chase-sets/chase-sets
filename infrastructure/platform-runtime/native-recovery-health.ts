/**
 * How one native recovery ended. `blocked`: everything is replayed, but a blocked stream
 * keeps the rebuild from completing until an operator retries it.
 */
export type NativeRecoveryOutcome = "recovered" | "contended" | "blocked" | "failed";

export type NativeProjectionRecoveryHealthState = Readonly<{
  host: string;
  status: "healthy" | "recovering" | "degraded";
  recoveryAttempts: number;
  passFailures: number;
  lastOutcome?: NativeRecoveryOutcome | "pass_unconfirmed";
  lastChangedAt: string;
}>;

type MutableState = {
  status: NativeProjectionRecoveryHealthState["status"];
  recoveryAttempts: number;
  passFailures: number;
  lastOutcome?: NativeProjectionRecoveryHealthState["lastOutcome"];
  lastChangedAt: number;
};

const now = () => Date.now();

/**
 * Keeps native-host recovery visible without introducing a TypeScript fallback.
 * The state is deliberately small and redacted: operators need the host and
 * bounded counters, not arbitrary database or exception text in a status API.
 */
export function createNativeProjectionRecoveryHealth(options: Readonly<{ now?: () => number }> = {}) {
  const clock = options.now ?? now;
  const states = new Map<string, MutableState>();

  const stateFor = (host: string): MutableState => {
    const existing = states.get(host);
    if (existing) return existing;
    const created: MutableState = {
      status: "healthy",
      recoveryAttempts: 0,
      passFailures: 0,
      lastChangedAt: clock(),
    };
    states.set(host, created);
    return created;
  };

  const recordRecovery = (host: string, outcome: NativeRecoveryOutcome) => {
    const state = stateFor(host);
    state.recoveryAttempts = Math.min(Number.MAX_SAFE_INTEGER, state.recoveryAttempts + 1);
    state.lastOutcome = outcome;
    state.lastChangedAt = clock();
    if (outcome === "recovered") state.status = "healthy";
    else if (outcome === "failed" || outcome === "blocked") state.status = "degraded";
    else state.status = "recovering";
  };

  const recordPassFailure = (host: string) => {
    const state = stateFor(host);
    state.passFailures = Math.min(Number.MAX_SAFE_INTEGER, state.passFailures + 1);
    state.lastOutcome = "pass_unconfirmed";
    state.lastChangedAt = clock();
    state.status = "degraded";
  };

  const snapshot = (): Readonly<{
    status: "healthy" | "recovering" | "degraded";
    hosts: readonly NativeProjectionRecoveryHealthState[];
  }> => {
    const hosts = [...states.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([host, state]) => ({
        host,
        status: state.status,
        recoveryAttempts: state.recoveryAttempts,
        passFailures: state.passFailures,
        ...(state.lastOutcome ? { lastOutcome: state.lastOutcome } : {}),
        lastChangedAt: new Date(state.lastChangedAt).toISOString(),
      }));
    const status = hosts.some((host) => host.status === "degraded")
      ? "degraded"
      : hosts.some((host) => host.status === "recovering")
        ? "recovering"
        : "healthy";
    return { status, hosts };
  };

  return { recordRecovery, recordPassFailure, snapshot };
}
