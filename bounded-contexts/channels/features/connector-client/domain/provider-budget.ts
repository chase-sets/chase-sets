import { changeProviderBudget } from "../integrations/connector-indexeddb";

const priority = { orders: 0, readback: 0, history: 1, skus: 1, market: 2 };
type Lane = keyof typeof priority;
type Endpoint = "session" | "search" | "detail" | "export" | "publication" | "product" | "listings" | "sales";
const interval = 10_000;
type Timing = {
  next: number;
  served: Partial<Record<Lane, number>>;
  retry: Partial<Record<Endpoint, { failures: number; due: number }>>;
};
type Job = {
  lane: Lane;
  endpoint: Endpoint;
  signal: AbortSignal;
  send(): Promise<unknown>;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
};
type Ports = {
  indexedDB: IDBFactory;
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
};

function timing(raw: unknown): Timing {
  if (raw === undefined) return { next: 0, served: {}, retry: {} };
  const state = raw as Timing;
  if (
    !Number.isSafeInteger(state.next) ||
    !state.served ||
    !state.retry ||
    !Object.values(state.served).every(Number.isSafeInteger) ||
    !Object.values(state.retry).every(
      ({ due, failures }) => Number.isSafeInteger(due) && Number.isSafeInteger(failures),
    )
  )
    throw new Error("provider-budget-unavailable");
  return state;
}

function retryAfter(response: unknown, now: number) {
  if (!(response instanceof Response)) return 0;
  const header = response.headers.get("retry-after");
  if (!header) return 0;
  const until = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return Number.isSafeInteger(until) ? until : 0;
}

// The server retains due work and leases. Never replay a request from storage:
// the only durable browser state is a connection's timing and fairness cursor.
export function createProviderBudget(ports: Ports) {
  const queues = new Map<string, Job[]>();
  const change = <T>(id: string, fn: (state: Timing, now: number) => { next?: Timing; result: T }) =>
    changeProviderBudget(ports.indexedDB, id, (raw) => fn(timing(raw), ports.now()));

  async function dispatch(id: string, jobs: Job[]) {
    while (jobs.length) {
      const { job, delay, refused } = await change(id, (state, now) => {
        const ready = jobs.filter((j) => !j.signal.aborted && (state.retry[j.endpoint]?.due ?? 0) <= now);
        const job =
          ready.sort(
            (a, b) =>
              priority[a.lane] - priority[b.lane] || (state.served[a.lane] ?? -1) - (state.served[b.lane] ?? -1),
          )[0] ?? jobs[0]!;
        const delay = Math.max(0, state.next - now);
        const refused = !ready.length || delay > interval;
        const result = { job, delay, refused };
        if (refused || delay) return { result };
        state.next = now + interval;
        state.served[job.lane] = now;
        return { result, next: state };
      });
      try {
        job.signal.throwIfAborted();
        if (refused) throw new Error("provider-cooling-down");
        if (delay) {
          const before = ports.now();
          await ports.wait(delay, job.signal);
          if (ports.now() <= before) throw new Error("provider-clock-stalled");
          // Reconsider urgency and re-read the debit after a concurrent worker or restart.
          continue;
        }
        let value: unknown;
        let failed = true;
        try {
          value = await job.send();
          failed = value instanceof Response && !value.ok && value.status !== 404;
        } finally {
          await change(id, (state, now) => {
            const previous = state.retry[job.endpoint];
            if (failed) {
              const failures = Math.min(8, (previous?.failures ?? 0) + 1);
              const delay = Math.min(3_600_000, 30_000 * 2 ** (failures - 1));
              state.retry[job.endpoint] = {
                failures,
                due: Math.max(previous?.due ?? 0, now + delay, retryAfter(value, now)),
              };
            } else if (previous && previous.due <= now) {
              delete state.retry[job.endpoint];
            } else return { result: undefined };
            return { result: undefined, next: state };
          });
        }
        job.resolve(value);
      } catch (error) {
        job.reject(error);
      }
      jobs.splice(jobs.indexOf(job), 1);
    }
    queues.delete(id);
  }
  return {
    run<T>(id: string, lane: Lane, endpoint: Endpoint, signal: AbortSignal, send: () => Promise<T>) {
      return new Promise<T>((resolve, reject) => {
        const job: Job = { lane, endpoint, signal, send, resolve: (result) => resolve(result as T), reject };
        const current = queues.get(id);
        if (current) return void current.push(job);
        const jobs = [job];
        queues.set(id, jobs);
        void dispatch(id, jobs).catch((error) => {
          queues.delete(id);
          for (const pending of jobs) pending.reject(error);
        });
      });
    },
    ready: (id: string, endpoints: readonly Endpoint[]) =>
      change(id, (state, now) => ({ result: endpoints.every((endpoint) => (state.retry[endpoint]?.due ?? 0) <= now) })),
  };
}
