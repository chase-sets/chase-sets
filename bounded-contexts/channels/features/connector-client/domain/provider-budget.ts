import { changeProviderBudget } from "../integrations/connector-indexeddb";
import type { ConnectorRequestOptions } from "./connector-background-contract";

const priority = { orders: 0, readback: 0, history: 1, skus: 1, market: 2 };
type Lane = keyof typeof priority;
// Store only logical origin groups, never URLs or request data.
const origins = {
  session: "account",
  search: "orders",
  detail: "orders",
  message: "messages",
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
  messages: "https://messages-api.tcgplayer.com",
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

/** `options` reach the transport unchanged, so a caller's `beforeSend` still runs directly before fetch. */
export type ProviderRequest = (req: Request, options?: ConnectorRequestOptions) => Promise<Response>;
const interval = 10_000;
const maxCooldown = 3_600_000;
/** How long a request may stay in flight before it may no longer be sent (its permission check). */
const maxInFlight = 60_000;
const inFlightPoll = 1_000;
export class ProviderCoolingDown extends Error {}
type Cooldown = { due: number; setAt?: number };
type Timing = {
  next: number;
  served: Partial<Record<Lane, number>>;
  retry: Partial<Record<Endpoint, Cooldown & { failures: number }>>;
  limited?: Partial<Record<Origin, Cooldown>>;
  /**
   * The request handed to the transport: until when it may still be sent, and whose it is. Every
   * worker holds its next slot until the request is spaced, so a restart while one is outstanding
   * cannot send early, and only the worker holding `token` may send or release it.
   */
  inFlight?: InFlight;
};
type InFlight = { until: number; token: string };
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
  /**
   * The platform's time now, as best the connector knows it: an HTTP-date Retry-After is read
   * against it, so a browser clock that runs ahead cannot shorten a throttle. Defaults to `now`.
   */
  serverNow?(): number;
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
    (state.inFlight !== undefined &&
      (typeof state.inFlight !== "object" ||
        state.inFlight === null ||
        !Number.isSafeInteger(state.inFlight.until) ||
        typeof state.inFlight.token !== "string")) ||
    !Object.values(state.served).every(Number.isSafeInteger) ||
    !Object.values(state.retry).every(({ failures }) => Number.isSafeInteger(failures))
  )
    throw new Error("provider-budget-unavailable");
  if (state.inFlight !== undefined) {
    // A rollback must not wedge it either: shorten it, but keep whose it is. Once it lapses, its
    // request may have left at the end, and its holder may no longer send.
    state.inFlight.until = Math.min(state.inFlight.until, now + maxInFlight);
    if (state.inFlight.until <= now) {
      state.next = Math.max(state.next, state.inFlight.until + interval);
      delete state.inFlight;
    }
  }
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

/**
 * A Retry-After header as whole seconds from `serverNow`: delta seconds as given, an HTTP date read
 * against the platform's clock (never below zero). Null when it is missing or unreadable.
 */
export function retryAfterSeconds(header: string | null, serverNow: number): number | null {
  const text = header?.trim() ?? "";
  if (/^\d+$/.test(text)) return Math.min(Number(text), Number.MAX_SAFE_INTEGER);
  const until = Date.parse(text);
  return text && Number.isFinite(until) ? Math.max(0, Math.ceil((until - serverNow) / 1000)) : null;
}
// Each throttle's Retry-After, read once right after its response, so a reader reports the delta the budget kept.
const normalized = new WeakMap<Response, number | null>();
/** The Retry-After seconds the budget recorded for this response, or undefined if it never saw it. */
export function budgetedRetryAfterSeconds(response: Response): number | null | undefined {
  return normalized.has(response) ? normalized.get(response)! : undefined;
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
      type Slot = { job: Job; delay: number; refused: boolean; until: number | undefined };
      const token = crypto.randomUUID();
      const { job, delay, refused, until } = await change<Slot>(id, (state, now) => {
        const ready = jobs.filter((j) => !j.signal.aborted && available(state, j.endpoint, now));
        const job =
          ready.sort(
            (a, b) => rank(a, now) - rank(b, now) || (state.served[a.lane] ?? -1) - (state.served[b.lane] ?? -1),
          )[0] ?? jobs[0]!;
        // While another worker's request is in flight, wait at least for the spacing, then look
        // again each second: the request usually settles long before its reservation lapses.
        const delay = Math.max(
          0,
          state.next - now,
          state.inFlight === undefined ? 0 : Math.min(state.inFlight.until - now, inFlightPoll),
        );
        const refused = !ready.length;
        if (refused || delay) return { result: { job, delay, refused, until: undefined } };
        state.next = now + interval;
        state.served[job.lane] = now;
        // Reserve the request with its slot, before any guard runs, so no other worker (one
        // restarted meanwhile) can take a slot until this one is sent, given up or lapsed.
        state.inFlight = { until: now + maxInFlight, token };
        return { result: { job, delay, refused, until: state.inFlight.until }, next: state };
      });
      // Whether the stored reservation is still this worker's: a rollback may have healed it
      // away, or another worker may hold the slot now. Its deadline alone proves nothing.
      const holds = () => change(id, (state) => ({ result: state.inFlight?.token === token }));
      // A reservation this worker still holds; released at once when no request will follow.
      let reserved = until !== undefined;
      const release = async () => {
        const mine = reserved;
        reserved = false;
        if (mine)
          await change(id, (state) => {
            if (state.inFlight?.token === token) delete state.inFlight;
            return { result: undefined, next: state };
          });
      };
      try {
        if (until === undefined) {
          job.signal.throwIfAborted();
          if (refused) throw new ProviderCoolingDown("provider-cooling-down");
          const before = ports.now();
          await ports.wait(delay, job.signal);
          if (ports.now() <= before) throw new Error("provider-clock-stalled");
          // Reconsider urgency and re-read the debit after a concurrent worker or restart.
          continue;
        }
        try {
          job.signal.throwIfAborted();
          await job.prepare?.();
          // The send checks cancellation, lapse and ownership again, last in the transport's beforeSend.
          job.signal.throwIfAborted();
          if (ports.now() >= until) throw new Error("provider-reservation-expired");
        } catch (error) {
          await release();
          throw error;
        }
        let value: unknown;
        let failed = true;
        let granted = true;
        // When the request actually left: the transport asks `beforeSend` last, directly before fetch.
        let dispatched: number | undefined;
        // Read against the platform's clock right after the response, before anything else can wait.
        const normalize = (response: Response) => {
          if (!normalized.has(response))
            normalized.set(
              response,
              retryAfterSeconds(response.headers.get("retry-after"), (ports.serverNow ?? ports.now)()),
            );
          return response;
        };
        let wrongOrigin = false;
        // The send was refused here, before fetch (lapsed, superseded or the caller's own last check):
        // nothing reached the provider, so it is no provider failure and starts no cooldown.
        let unsent = false;
        try {
          value = await job.send(async (req, options) => {
            if (!granted || !ports.request) throw new Error("provider-slot-refused");
            granted = false;
            job.signal.throwIfAborted();
            if (!matchesOrigin(job.endpoint, req, ports.storeStandIn)) {
              wrongOrigin = true;
              throw new Error("provider-origin-refused");
            }
            if (ports.now() >= until || !(await holds())) throw new Error("provider-reservation-expired");
            job.signal.throwIfAborted();
            dispatched = ports.now();
            // Cancelled, past its reservation, or no longer holding it (other workers may send then): never send.
            const sendable = () => !job.signal.aborted && ports.now() < until;
            return normalize(
              await ports.request(req, {
                ...options,
                beforeSend: async () => {
                  unsent = true;
                  if (!sendable() || !(await holds()) || !sendable()) return false;
                  // The caller's own check comes last, directly before fetch.
                  if (options?.beforeSend && !(await options.beforeSend())) return false;
                  unsent = false;
                  dispatched = ports.now();
                  return true;
                },
              }),
            );
          });
          if (value instanceof Response) normalize(value);
          failed = value instanceof Response && !value.ok && value.status !== 404;
        } finally {
          granted = false;
          reserved = false;
          await change(id, (state, now) => {
            // The slot was debited when it was granted, but the guard and the transport's own checks
            // (permission) can delay the fetch: space the next slot from when it was actually sent.
            const mine = state.inFlight?.token === token;
            const spaced = mine || (dispatched !== undefined && state.next < dispatched + interval);
            if (mine) delete state.inFlight;
            if (dispatched !== undefined) state.next = Math.max(state.next, dispatched + interval);
            const previous = state.retry[job.endpoint];
            if (wrongOrigin || unsent || (failed && job.signal.aborted))
              return { result: undefined, ...(spaced ? { next: state } : {}) };
            if (failed) {
              const failures = Math.min(8, (previous?.failures ?? 0) + 1);
              const delay = Math.min(maxCooldown, 30_000 * 2 ** (failures - 1));
              const seconds = value instanceof Response ? (normalized.get(value) ?? null) : null;
              const retryAt = seconds === null ? 0 : now + Math.min(maxCooldown, seconds * 1000);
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
            } else return { result: undefined, ...(spaced ? { next: state } : {}) };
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
            if (old.inFlight && (!next.inFlight || next.inFlight.until < old.inFlight.until))
              next.inFlight = old.inFlight;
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
