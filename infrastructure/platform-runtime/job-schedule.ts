import type { JobReply, SchedulePort } from "./projection-socket";
import { parseJobReply, PROJECTION_HOST_UNAVAILABLE } from "./projection-socket";
import type { WorkerRunnerLoop, WorkerRuntimeObserver } from "./worker";

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
// The host says at least every 30 s, or as soon as it can read again which jobs are due, that it still looks at them.
const SILENT_LIMIT_MS = 120_000;
const SILENT_CHECK_MS = 30_000;

type JobRunner = Readonly<{ name: string; kind: "job" }>;

/**
 * The native host's own schedule of the jobs that take turns with its groups, in the place of a
 * runner loop: while one connection is open the host reads which of them are due, takes their
 * leases, runs them and keeps their status rows, and tells over it what they did. That goes to
 * the same functions a runner loop would have called, so logs and alerts read as they did.
 *
 * Nothing else in this worker asks for these jobs, whether the connection is open or not: one
 * that ends is opened again after a while. Leases keep them apart from another worker's.
 */
export function createNativeJobSchedule(
  input: Readonly<{
    workerId: string;
    port: Pick<SchedulePort, "runJobs">;
    /** What the host must attest to be asked. */
    fingerprint: string;
    jobs: readonly string[];
    pollIntervalMs: number;
    leaseTtlMs: number;
    leaseRenewIntervalMs: number;
    observer?: Pick<WorkerRuntimeObserver, "leaseRenewFailed" | "runnerCompleted" | "runnerFailed">;
    /** What a pass did, for the worker's own line of it. */
    onRan: (job: string, reply: Extract<JobReply, { kind: "ran" }>, runMs: number) => void;
    onError: (error: Error, runner: JobRunner) => void;
    /** Whether the host can read which jobs are due, whenever that changes. */
    onDue?: (readable: boolean) => void;
    /** As for the groups' schedule; `job` is one the host does not have. */
    onConnection?: (state: "started" | "lost" | "refused", job?: string) => void;
    /** Monotonic milliseconds; defaults to performance.now(). */
    now?: () => number;
  }>,
): WorkerRunnerLoop {
  const clock = input.now ?? (() => performance.now());
  const stopped = new AbortController();
  const jobs: ReadonlySet<string> = new Set(input.jobs);
  /** Those the host is running, or waits to run. */
  const active = new Set<string>();
  let connection: ReturnType<SchedulePort["runJobs"]> | undefined;
  let running: Promise<void> | undefined;
  let failures = 0;
  let heardAt = clock();

  // Telemetry must not stop the schedule.
  function tell(report: () => void) {
    try {
      report();
    } catch {
      // Whoever reports deals with its own failures.
    }
  }

  function lease(job: string, token: unknown) {
    return {
      workerId: input.workerId,
      runnerName: job,
      runnerKind: "job" as const,
      leaseName: `native-job:${job}`,
      ...(typeof token === "string" ? { ownerId: input.workerId, fencingToken: token } : {}),
    };
  }

  function fail(job: string, message: string, token?: unknown) {
    const error = new Error(message);
    if (typeof token === "string") tell(() => input.observer?.runnerFailed?.({ ...lease(job, token), error }));
    tell(() => input.onError(error, { name: job, kind: "job" }));
  }

  /** Throws on whatever this build does not know, which ends the connection. */
  function take(line: string) {
    const event = JSON.parse(line) as Record<string, unknown>;
    if (event.event === "looked") return;
    if (event.event === "due" && typeof event.read === "boolean") {
      const { read } = event;
      return tell(() => input.onDue?.(read));
    }
    const job = String(event.job);
    if (!jobs.has(job)) throw new Error("Unknown scheduled job.");
    switch (event.event) {
      case "began":
        active.add(job);
        return;
      case "ended": {
        active.delete(job);
        let reply: JobReply;
        try {
          reply = parseJobReply(String(event.reply) + "\n");
        } catch {
          // As where this worker asks for the job: only that one has failed.
          return fail(job, PROJECTION_HOST_UNAVAILABLE, event.token);
        }
        if (reply.kind === "ran") tell(() => input.onRan(job, reply, Number(event.runMs)));
        return tell(() =>
          input.observer?.runnerCompleted?.({
            ...lease(job, event.token),
            processed: reply.kind === "ran" ? reply.ran : 0,
          }),
        );
      }
      case "failed":
        active.delete(job);
        return fail(job, String(event.message), event.token);
      case "lost":
        return tell(() => input.observer?.leaseRenewFailed?.(lease(job, event.token)));
      default:
        throw new Error("Unknown job schedule event.");
    }
  }

  /** One connection, from its opening to its end; what the host answered when it did not start. */
  async function connect(): Promise<string | undefined> {
    let started = false;
    let answer = "";
    heardAt = clock();
    const { pollIntervalMs: pollMs, leaseTtlMs, leaseRenewIntervalMs: leaseRenewMs } = input;
    const opened = input.port.runJobs(
      input.fingerprint,
      [
        ...input.jobs.map((job) => JSON.stringify({ job })),
        JSON.stringify({ start: { pollMs, leaseTtlMs, leaseRenewMs } }),
      ],
      (line) => {
        heardAt = clock();
        if (started) {
          try {
            take(line);
          } catch {
            opened.kill();
          }
        } else if (line === "started") {
          started = true;
          failures = 0;
          tell(() => input.onConnection?.("started"));
        } else {
          answer = line;
          opened.kill();
        }
      },
    );
    connection = opened;
    const silent = setInterval(() => {
      if (clock() - heardAt > SILENT_LIMIT_MS) opened.kill();
    }, SILENT_CHECK_MS);
    silent.unref?.();
    try {
      if (stopped.signal.aborted) opened.stop();
      await opened.ended;
    } finally {
      clearInterval(silent);
      connection = undefined;
    }
    return started ? undefined : answer;
  }

  async function schedule() {
    while (!stopped.signal.aborted) {
      let answer: string | undefined = "";
      try {
        answer = await connect();
      } catch {
        // As a connection that could not be opened.
      }
      const cut = [...active];
      active.clear();
      if (stopped.signal.aborted) return;
      // The host still ends the schedule of a connection that was lost.
      if (answer === "busy") {
        await pause(RECONNECT_MIN_MS, stopped.signal);
        continue;
      }
      const [refused, job] = answer?.split(" ", 2) ?? [];
      if (answer === undefined) tell(() => input.onConnection?.("lost"));
      else if (refused === "refused") tell(() => input.onConnection?.("refused", job));
      for (const name of cut) fail(name, PROJECTION_HOST_UNAVAILABLE);
      await pause(Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(6, failures++)), stopped.signal);
    }
  }

  return Object.freeze({
    start: () => {
      if (jobs.size > 0 && !stopped.signal.aborted) running ??= schedule();
    },
    // The host looks every second by itself, and wakes are for groups.
    nudge: () => {},
    requestProjectionWakeLeaseHandoff: () => {},
    completeProjectionWakeLeaseHandoff: () => {},
    /** No job begins any more; those under way end first. */
    stop: async () => {
      stopped.abort();
      connection?.stop();
      await running;
    },
    status: () => ({
      workerId: input.workerId,
      activeRunnerCount: active.size,
      activeReservedSlotCount: 0,
      reservedRunnerSlots: 0,
      leaseMissCount: 0,
      stopped: stopped.signal.aborted,
    }),
  });
}

function pause(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}
