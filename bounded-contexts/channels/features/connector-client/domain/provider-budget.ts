import { changeProviderBudget } from "../integrations/connector-indexeddb";

const priority = { orders: 0, readback: 0, history: 1, skus: 1, market: 2 };
type Lane = keyof typeof priority;
// Store only logical origin groups, never URLs or request data.
const origins = {
  session: "account",
  search: "orders",
  detail: "orders",
  export: "store",
  publication: "store",
  product: "marketSearch",
  listings: "marketSearch",
  sales: "marketSales",
} as const;
type Endpoint = keyof typeof origins;
type Origin = (typeof origins)[Endpoint];
const providerOrigins: Record<Origin, string> = {
  account: "https://sp-api.tcgplayer.com",
  orders: "https://order-management-api.tcgplayer.com",
  store: "https://store.tcgplayer.com",
  marketSearch: "https://mp-search-api.tcgplayer.com",
  marketSales: "https://mpapi.tcgplayer.com",
};

function matchesOrigin(endpoint: Endpoint, request: Request, storeStandIn?: string) {
  const url = new URL(request.url);
  const group = origins[endpoint];
  // Only the explicitly registered loopback portal can stand in for the store.
  return (
    (url.protocol === "https:" && url.origin === providerOrigins[group]) ||
    (group === "store" && url.protocol === "http:" && url.hostname === "127.0.0.1" && url.origin === storeStandIn)
  );
}

export type ProviderRequest = (req: Request) => Promise<Response>;
const interval = 10_000;
const maxCooldown = 3_600_000;
export class ProviderCoolingDown extends Error {}
type Cooldown = { due: number; setAt?: number };
type Timing = {
  next: number;
  served: Partial<Record<Lane, number>>;
  retry: Partial<Record<Endpoint, Cooldown & { failures: number }>>;
  limited?: Partial<Record<Origin, Cooldown>>;
};
type Job = {
  lane: Lane;
  endpoint: Endpoint;
  signal: AbortSignal;
  queuedAt: number;
  prepare?: () => Promise<void>;
  send(request: ProviderRequest): Promise<unknown>;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
};
type Ports = {
  indexedDB: IDBFactory;
  storeStandIn?: string;
  request?: ProviderRequest;
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
};

function heal(cooldown: Cooldown, now: number) {
  if (!Number.isSafeInteger(cooldown.due) || (cooldown.setAt !== undefined && !Number.isSafeInteger(cooldown.setAt)))
    throw new Error("provider-budget-unavailable");
  // Replay at most the original wait, not the distance the wall clock moved.
  if (cooldown.setAt !== undefined && cooldown.setAt > now) {
    cooldown.due -= cooldown.setAt - now;
    cooldown.setAt = now;
  }
  cooldown.due = Math.min(cooldown.due, now + maxCooldown);
}

function timing(raw: unknown, now: number): Timing {
  if (raw === undefined) return { next: 0, served: {}, retry: {} };
  const state = raw as Timing;
  if (
    !Number.isSafeInteger(state.next) ||
    !state.served ||
    !state.retry ||
    !Object.values(state.served).every(Number.isSafeInteger) ||
    !Object.values(state.retry).every(({ failures }) => Number.isSafeInteger(failures))
  )
    throw new Error("provider-budget-unavailable");
  // A clock rollback must not wedge the scheduler. Still wait one interval.
  if (state.next > now + interval) state.next = now + interval;
  for (const retry of Object.values(state.retry)) heal(retry, now);
  if (state.limited)
    for (const origin of Object.keys(state.limited) as Origin[]) {
      // Earlier extension versions stored only the absolute origin deadline.
      const old: number | Cooldown = state.limited[origin]!;
      const cooldown = typeof old === "number" ? { due: old } : old;
      heal(cooldown, now);
      state.limited[origin] = cooldown;
    }
  for (const lane of Object.keys(state.served) as Lane[]) if (state.served[lane]! > now) delete state.served[lane];
  return state;
}

function available(state: Timing, endpoint: Endpoint, now: number) {
  return Math.max(state.retry[endpoint]?.due ?? 0, state.limited?.[origins[endpoint]]?.due ?? 0) <= now;
}

function rank(job: Job, now: number) {
  // After six slots let market compete with history/SKUs, never with urgent reads.
  return job.lane === "market" && now - job.queuedAt >= 6 * interval ? 1 : priority[job.lane];
}

function retryAfter(response: unknown, now: number) {
  if (!(response instanceof Response)) return 0;
  const header = response.headers.get("retry-after");
  if (!header) return 0;
  const until = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return Number.isNaN(until) ? 0 : Math.min(now + maxCooldown, until);
}

// The server retains due work and leases. Never replay a request from storage:
// the only durable browser state is a connection's timing and fairness cursor.
export function createProviderBudget(ports: Ports) {
  const queues = new Map<string, Job[]>();
  const change = <T>(id: string, fn: (state: Timing, now: number) => { next?: Timing; result: T }) =>
    changeProviderBudget(ports.indexedDB, id, (raw) => {
      const now = ports.now();
      const state = timing(raw, now);
      const result = fn(state, now);
      // Persist a corrected deadline even when a job still has to wait.
      return raw === undefined ? result : { next: state, ...result };
    });

  async function dispatch(id: string, jobs: Job[]) {
    while (jobs.length) {
      const { job, delay, refused } = await change(id, (state, now) => {
        const ready = jobs.filter((j) => !j.signal.aborted && available(state, j.endpoint, now));
        const job =
          ready.sort(
            (a, b) => rank(a, now) - rank(b, now) || (state.served[a.lane] ?? -1) - (state.served[b.lane] ?? -1),
          )[0] ?? jobs[0]!;
        const delay = Math.max(0, state.next - now);
        const refused = !ready.length;
        const result = { job, delay, refused };
        if (refused || delay) return { result };
        state.next = now + interval;
        state.served[job.lane] = now;
        return { result, next: state };
      });
      try {
        job.signal.throwIfAborted();
        if (refused) throw new ProviderCoolingDown("provider-cooling-down");
        if (delay) {
          const before = ports.now();
          await ports.wait(delay, job.signal);
          if (ports.now() <= before) throw new Error("provider-clock-stalled");
          // Reconsider urgency and re-read the debit after a concurrent worker or restart.
          continue;
        }
        await job.prepare?.();
        job.signal.throwIfAborted();
        let value: unknown;
        let failed = true;
        let granted = true;
        let wrongOrigin = false;
        try {
          value = await job.send(async (req) => {
            if (!granted || !ports.request) throw new Error("provider-slot-refused");
            granted = false;
            job.signal.throwIfAborted();
            if (!matchesOrigin(job.endpoint, req, ports.storeStandIn)) {
              wrongOrigin = true;
              throw new Error("provider-origin-refused");
            }
            return ports.request(req);
          });
          failed = value instanceof Response && !value.ok && value.status !== 404;
        } finally {
          granted = false;
          await change(id, (state, now) => {
            const previous = state.retry[job.endpoint];
            if (wrongOrigin || (failed && job.signal.aborted)) return { result: undefined };
            if (failed) {
              const failures = Math.min(8, (previous?.failures ?? 0) + 1);
              const delay = Math.min(maxCooldown, 30_000 * 2 ** (failures - 1));
              const retryAt = retryAfter(value, now);
              const due = Math.max(now + delay, retryAt);
              const cooldown = previous && previous.due > due ? previous : { due, setAt: now };
              state.retry[job.endpoint] = { ...cooldown, failures };
              if ((value instanceof Response && value.status === 429) || retryAt > now) {
                const origin = origins[job.endpoint];
                state.limited ??= {};
                if ((state.limited[origin]?.due ?? 0) < cooldown.due)
                  state.limited[origin] = { due: cooldown.due, setAt: cooldown.setAt };
              }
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
    // The extension has one paired profile. Transfer its outstanding debit and
    // cooldowns under the same transaction that removes the old pairing's rows.
    activate: (id: string) =>
      changeProviderBudget(
        ports.indexedDB,
        id,
        (raw, previous) => {
          if (!previous?.length) return { result: undefined };
          const now = ports.now();
          const next = timing(raw, now);
          for (const row of previous) {
            const old = timing(row, now);
            next.next = Math.max(next.next, old.next);
            if (old.limited) {
              next.limited ??= {};
              for (const origin of Object.keys(old.limited) as Origin[])
                if ((next.limited[origin]?.due ?? 0) < old.limited[origin]!.due)
                  next.limited[origin] = old.limited[origin];
            }
            for (const lane of Object.keys(old.served) as Lane[])
              next.served[lane] = Math.max(next.served[lane] ?? 0, old.served[lane]!);
            for (const endpoint of Object.keys(old.retry) as Endpoint[])
              if ((next.retry[endpoint]?.due ?? 0) < old.retry[endpoint]!.due)
                next.retry[endpoint] = old.retry[endpoint];
          }
          return { next, result: undefined };
        },
        true,
      ),
    // Only the actual network send belongs in send. Local guards, lease checks
    // and intent writes run in the slot but outside provider failure accounting.
    run<T>(
      id: string,
      lane: Lane,
      endpoint: Endpoint,
      signal: AbortSignal,
      send: (request: ProviderRequest) => Promise<T>,
      prepare?: () => Promise<void>,
    ) {
      return new Promise<T>((resolve, reject) => {
        signal.throwIfAborted();
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        const done = () => signal.removeEventListener("abort", abort);
        const job: Job = {
          lane,
          endpoint,
          signal,
          send,
          prepare,
          queuedAt: ports.now(),
          resolve: (result) => {
            done();
            resolve(result as T);
          },
          reject: (error) => {
            done();
            reject(error);
          },
        };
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
      change(id, (state, now) => ({ result: endpoints.every((endpoint) => available(state, endpoint, now)) })),
  };
}
