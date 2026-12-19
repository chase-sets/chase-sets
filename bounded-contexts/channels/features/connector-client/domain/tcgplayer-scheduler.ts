import type { ConnectorRequestOptions } from "./connector-background-contract";

/** Logical TCGplayer hosts. No URL, cookie, header or request payload is persisted. */
export const tcgplayerHosts = [
  "mp-search-api",
  "mpapi",
  "infinite-api",
  "mpgateway",
  "order-management-api",
  "messages-api",
  "store",
  "sp-api",
] as const;
export type TcgplayerHost = (typeof tcgplayerHosts)[number];
export type TcgplayerWork = "seller" | "catalog";
export type TcgplayerSchedulerLane = "orders" | "readback" | "history" | "skus" | "market" | "catalog";

export type TcgplayerSchedulerRequest = (request: Request, options?: ConnectorRequestOptions) => Promise<Response>;
export type TcgplayerProviderRequest = TcgplayerSchedulerRequest;

type Cooldown = { due: number; setAt?: number };
type Reservation = { token: string; until: number };
type LaneState = {
  next: number;
  delay: number;
  floor: number;
  successes: number;
  cooldown?: Cooldown;
  inFlight: Reservation[];
};
type SchedulerState = { lanes: Partial<Record<TcgplayerHost, LaneState>> };
type Job = {
  endpoint: string;
  lane: TcgplayerSchedulerLane;
  signal: AbortSignal;
  send(request: TcgplayerSchedulerRequest): Promise<unknown>;
  prepare?: () => Promise<void>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
};
type Ports = {
  indexedDB: IDBFactory;
  now(): number;
  serverNow?(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
  request?: TcgplayerSchedulerRequest;
  storeStandIn?: string;
  /** Defaults to one extension-wide lane set. A caller may supply a stable profile id for tests. */
  scopeId?: string;
};

const database = "tcgplayer-extension-scheduler";
const store = "state";
const stateKey = "platform";
const maxCooldown = 3_600_000;
const maxInFlight = 60_000;
const poll = 1_000;
const normalizedResponses = new WeakMap<Response, number | null>();
/** Initial values combine the founder app's AIMD model with Catalog production's
 * 200 ms / floor 200 / concurrency 2 / 30 s max source-observation lanes. */
export const tcgplayerLaneDefaults: Readonly<
  Record<TcgplayerHost, Readonly<{ delay: number; floor: number; maxConcurrency: number; adaptive: boolean }>>
> = Object.freeze(
  Object.fromEntries(
    tcgplayerHosts.map((host) => [
      host,
      host === "store"
        ? { delay: 2_000, floor: 2_000, maxConcurrency: 1, adaptive: false }
        : { delay: 200, floor: 200, maxConcurrency: 2, adaptive: true },
    ]),
  ) as Record<TcgplayerHost, Readonly<{ delay: number; floor: number; maxConcurrency: number; adaptive: boolean }>>,
);
const successThreshold = 10;
const floorStep = 100;

const providerOrigins: Record<TcgplayerHost, string> = {
  "mp-search-api": "https://mp-search-api.tcgplayer.com",
  mpapi: "https://mpapi.tcgplayer.com",
  "infinite-api": "https://infinite-api.tcgplayer.com",
  mpgateway: "https://mpgateway.tcgplayer.com",
  "order-management-api": "https://order-management-api.tcgplayer.com",
  "messages-api": "https://messages-api.tcgplayer.com",
  store: "https://store.tcgplayer.com",
  "sp-api": "https://sp-api.tcgplayer.com",
};

const endpointHosts: Record<string, TcgplayerHost> = {
  session: "sp-api",
  search: "order-management-api",
  detail: "order-management-api",
  message: "messages-api",
  export: "store",
  publication: "store",
  product: "mp-search-api",
  listings: "mp-search-api",
  sales: "mpapi",
};

export class TcgplayerCoolingDown extends Error {
  constructor() {
    super("tcgplayer-cooling-down");
  }
}

function hostFor(endpoint: string): TcgplayerHost {
  if (endpoint in endpointHosts) return endpointHosts[endpoint]!;
  const host = endpoint.endsWith(".tcgplayer.com") ? endpoint.slice(0, -".tcgplayer.com".length) : endpoint;
  if ((tcgplayerHosts as readonly string[]).includes(host)) return host as TcgplayerHost;
  throw new Error("tcgplayer-host-refused");
}

function initial(host: TcgplayerHost): LaneState {
  const defaults = tcgplayerLaneDefaults[host];
  return {
    next: 0,
    delay: defaults.delay,
    floor: defaults.floor,
    successes: 0,
    inFlight: [],
  };
}

function heal(cooldown: Cooldown, now: number): void {
  if (!Number.isSafeInteger(cooldown.due) || (cooldown.setAt !== undefined && !Number.isSafeInteger(cooldown.setAt)))
    throw new Error("tcgplayer-scheduler-unavailable");
  if (cooldown.setAt !== undefined && cooldown.setAt > now) {
    cooldown.due -= cooldown.setAt - now;
    cooldown.setAt = now;
  }
  cooldown.due = Math.min(cooldown.due, now + maxCooldown);
}

function readState(raw: unknown, now: number): SchedulerState {
  if (raw === undefined) return { lanes: {} };
  if (!raw || typeof raw !== "object" || !("lanes" in raw) || !raw.lanes || typeof raw.lanes !== "object")
    throw new Error("tcgplayer-scheduler-unavailable");
  const state = raw as SchedulerState;
  for (const host of Object.keys(state.lanes) as TcgplayerHost[]) {
    if (!(tcgplayerHosts as readonly string[]).includes(host)) throw new Error("tcgplayer-scheduler-unavailable");
    const lane = state.lanes[host];
    if (
      !lane ||
      !Number.isSafeInteger(lane.next) ||
      !Number.isSafeInteger(lane.delay) ||
      !Number.isSafeInteger(lane.floor)
    )
      throw new Error("tcgplayer-scheduler-unavailable");
    lane.inFlight ??= [];
    if (
      !Array.isArray(lane.inFlight) ||
      !lane.inFlight.every((r) => typeof r.token === "string" && Number.isSafeInteger(r.until))
    )
      throw new Error("tcgplayer-scheduler-unavailable");
    lane.inFlight = lane.inFlight
      .filter((r) => r.until > now)
      .map((r) => ({ ...r, until: Math.min(r.until, now + maxInFlight) }));
    if (lane.cooldown) heal(lane.cooldown, now);
    if (lane.next > now + maxInFlight) lane.next = now + maxInFlight;
  }
  return state;
}

async function changeState<T>(
  indexedDB: IDBFactory,
  change: (raw: unknown, now: number) => { state?: SchedulerState; result: T },
  now: number,
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(database, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(store);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, "readwrite", { durability: "strict" });
      const request = tx.objectStore(store).get(stateKey);
      let result!: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("tcgplayer-scheduler-unavailable"));
      request.onsuccess = () => {
        try {
          const changed = change(request.result, now);
          result = changed.result;
          if (changed.state) tx.objectStore(store).put(changed.state, stateKey);
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
    });
  } finally {
    db.close();
  }
}

function priority(lane: TcgplayerSchedulerLane): number {
  return lane === "catalog" ? 2 : lane === "market" ? 1 : 0;
}

function validOrigin(host: TcgplayerHost, request: Request, storeStandIn?: string): boolean {
  const url = new URL(request.url);
  return (
    url.origin === providerOrigins[host] ||
    (host === "store" && url.protocol === "http:" && url.hostname === "127.0.0.1" && url.origin === storeStandIn)
  );
}

function concurrency(host: TcgplayerHost): number {
  return tcgplayerLaneDefaults[host].maxConcurrency;
}

function adaptiveRateLimit(lane: LaneState, now: number, retryAfter: number | null): void {
  const raisedFloor = Math.min(30_000, Math.max(lane.floor, lane.delay + floorStep));
  lane.floor = raisedFloor;
  lane.delay = Math.min(30_000, raisedFloor * 2);
  lane.successes = 0;
  const retryAt = retryAfter === null ? 0 : now + Math.min(maxCooldown, retryAfter * 1000);
  const due = Math.max(now + 10_000, retryAt);
  lane.cooldown = { due, setAt: now };
}

function rateLimit(lane: LaneState, host: TcgplayerHost, now: number, retryAfter: number | null): void {
  if (host === "store") {
    const retryAt = retryAfter === null ? 0 : now + Math.min(maxCooldown, retryAfter * 1000);
    lane.cooldown = { due: Math.max(now + 10_000, retryAt), setAt: now };
    return;
  }
  adaptiveRateLimit(lane, now, retryAfter);
}

function successful(lane: LaneState): void {
  if (lane.delay <= lane.floor) return;
  lane.successes += 1;
  if (lane.successes >= successThreshold) {
    lane.delay = Math.max(lane.floor, lane.delay - floorStep);
    lane.successes = 0;
  }
}

export function createTcgplayerScheduler(ports: Ports) {
  const queues: Job[] = [];
  const waiting = new Set<Job>();
  let pumping = false;
  const serverNow = ports.serverNow ?? ports.now;
  const endpointReady = (lane: LaneState, now: number) => (lane.cooldown?.due ?? 0) <= now;

  async function reserve(_job: Job, host: TcgplayerHost): Promise<{ token?: string; delay: number }> {
    const token = crypto.randomUUID();
    return changeState(
      ports.indexedDB,
      (raw, now) => {
        const state = readState(raw, now);
        const lane = (state.lanes[host] ??= initial(host));
        const ready = endpointReady(lane, now);
        const delay = Math.max(0, lane.next - now, ...lane.inFlight.map((r) => Math.min(r.until - now, poll)));
        if (!ready || lane.inFlight.length >= concurrency(host) || delay > 0)
          return {
            state,
            result: { delay: Math.max(delay, ready ? 0 : (lane.cooldown?.due ?? now) - now) } as {
              token?: string;
              delay: number;
            },
          };
        lane.inFlight.push({ token, until: now + maxInFlight });
        lane.next = now + lane.delay;
        return { state, result: { token, delay: 0 } as { token?: string; delay: number } };
      },
      ports.now(),
    );
  }

  async function execute(job: Job, host: TcgplayerHost, token: string): Promise<void> {
    let sentAt: number | undefined;
    let value: unknown;
    let response: Response | undefined;
    let wrongOrigin = false;
    let unsent = false;
    let failed = false;
    let completed = false;
    try {
      await job.prepare?.();
      job.signal.throwIfAborted();
      value = await job.send(async (request, options) => {
        if (!ports.request || !validOrigin(host, request, ports.storeStandIn)) {
          wrongOrigin = true;
          throw new Error("provider-origin-refused");
        }
        const holds = await changeState(
          ports.indexedDB,
          (raw, now) => {
            const state = readState(raw, now);
            const lane = state.lanes[host];
            return { state, result: !!lane?.inFlight.some((entry) => entry.token === token && entry.until > now) };
          },
          ports.now(),
        );
        if (!holds) throw new Error("provider-reservation-expired");
        job.signal.throwIfAborted();
        sentAt = ports.now();
        const result = await ports.request!(request, {
          ...options,
          beforeSend: async () => {
            unsent = true;
            const current = await changeState(
              ports.indexedDB,
              (raw, now) => {
                const state = readState(raw, now);
                const lane = state.lanes[host];
                return { state, result: !!lane?.inFlight.some((entry) => entry.token === token && entry.until > now) };
              },
              ports.now(),
            );
            if (!current || job.signal.aborted || (options?.beforeSend && !(await options.beforeSend()))) return false;
            unsent = false;
            sentAt = ports.now();
            return true;
          },
        });
        const retry = retryAfterSeconds(result.headers.get("retry-after"), serverNow());
        normalizedResponses.set(result, retry);
        return result;
      });
      completed = true;
      // Domain tests and the staged diagnostic may provide a synthetic Response directly instead
      // of invoking the forwarding callback. Treat that as an admitted attempt for cooldown
      // accounting, while guard/transport exceptions still leave sentAt unset.
      if (sentAt === undefined && value instanceof Response) sentAt = ports.now();
      if (value instanceof Response) {
        response = value;
        failed = response.status === 403 || response.status === 429;
      }
    } catch (error) {
      job.reject(error);
    }
    await changeState(
      ports.indexedDB,
      (raw, now) => {
        const state = readState(raw, now);
        const lane = (state.lanes[host] ??= initial(host));
        lane.inFlight = lane.inFlight.filter((entry) => entry.token !== token);
        if (sentAt !== undefined) lane.next = Math.max(lane.next, sentAt + lane.delay);
        if (!wrongOrigin && !unsent && !job.signal.aborted && sentAt !== undefined && completed) {
          if (failed) rateLimit(lane, host, now, response ? (normalizedResponses.get(response) ?? null) : null);
          else successful(lane);
        }
        return { state, result: undefined };
      },
      ports.now(),
    );
    if (completed) job.resolve(value);
  }

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (queues.length) {
        const pending = queues.filter((job) => !job.signal.aborted);
        for (const job of queues.filter((entry) => entry.signal.aborted)) {
          queues.splice(queues.indexOf(job), 1);
          job.reject(job.signal.reason);
        }
        if (!pending.length) continue;
        const runnable = pending.filter((job) => !waiting.has(job));
        if (!runnable.length) break;
        runnable.sort((a, b) => priority(a.lane) - priority(b.lane));
        const job = runnable[0]!;
        const host = hostFor(job.endpoint);
        const reservation = await reserve(job, host);
        if (!reservation.token) {
          waiting.add(job);
          void ports
            .wait(Math.max(1, reservation.delay), job.signal)
            .catch((error) => {
              const index = queues.indexOf(job);
              if (index >= 0) queues.splice(index, 1);
              job.reject(error);
            })
            .finally(() => {
              waiting.delete(job);
              void pump();
            });
          continue;
        }
        queues.splice(queues.indexOf(job), 1);
        void execute(job, host, reservation.token).finally(() => void pump());
      }
    } finally {
      pumping = false;
    }
  }

  return {
    run<T>(
      _id: string,
      lane: TcgplayerSchedulerLane,
      endpoint: string,
      signal: AbortSignal,
      send: (request: TcgplayerSchedulerRequest) => Promise<T>,
      prepare?: () => Promise<void>,
    ): Promise<T> {
      hostFor(endpoint);
      signal.throwIfAborted();
      return new Promise<T>((resolve, reject) => {
        queues.push({ endpoint, lane, signal, send, prepare, resolve: (value) => resolve(value as T), reject });
        void pump();
      });
    },
    ready(_id: string, endpoints: readonly string[]): Promise<boolean> {
      return changeState(
        ports.indexedDB,
        (raw, now) => {
          const state = readState(raw, now);
          const result = endpoints.every((endpoint) =>
            endpointReady(state.lanes[hostFor(endpoint)] ?? initial(hostFor(endpoint)), now),
          );
          return { state, result };
        },
        ports.now(),
      );
    },
    activate(_id: string): Promise<void> {
      return Promise.resolve();
    },
  };
}

export function retryAfterSeconds(header: string | null, serverNow: number): number | null {
  const text = header?.trim() ?? "";
  if (/^\d+$/.test(text)) return Math.min(Number(text), Number.MAX_SAFE_INTEGER);
  const until = Date.parse(text);
  return text && Number.isFinite(until) ? Math.max(0, Math.ceil((until - serverNow) / 1000)) : null;
}

/** Retry-After recorded for a response by the scheduler, if it reached the provider. */
export function schedulerRetryAfterSeconds(response: Response): number | null | undefined {
  return normalizedResponses.has(response) ? normalizedResponses.get(response)! : undefined;
}
