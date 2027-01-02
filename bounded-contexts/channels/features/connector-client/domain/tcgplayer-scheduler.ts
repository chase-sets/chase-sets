import type { ConnectorRequestOptions } from "./connector-background-contract";
import { changeProviderBudget, openConnectorDatabase } from "../integrations/connector-indexeddb";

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
type RetryState = Cooldown & { failures: number };
type Reservation = { token: string; until: number };
type LaneState = {
  next: number;
  delay: number;
  floor: number;
  minDelay: number;
  maxDelay: number;
  rateLimitCooldownMs: number;
  successes: number;
  cooldown?: Cooldown;
  retry: Record<string, RetryState>;
  inFlight: Reservation[];
};
type SchedulerState = {
  lanes: Partial<Record<TcgplayerHost, LaneState>>;
  legacyTimingMigrated?: boolean;
  /** No market price is read until `due`, because TCGplayer turned a read away. */
  marketStop?: Cooldown;
};
type Job = {
  endpoint: string;
  lane: TcgplayerSchedulerLane;
  work: TcgplayerWork;
  queuedAt: number;
  signal: AbortSignal;
  send(request: TcgplayerSchedulerRequest): Promise<unknown>;
  requestPort?: TcgplayerSchedulerRequest;
  prepare?: () => Promise<void>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
};
type Ports = {
  indexedDB: IDBFactory;
  now(): number;
  serverNow?(): number;
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  request?: TcgplayerSchedulerRequest;
  storeStandIn?: string;
  scopeId?: string;
  laneDefaults?: Partial<Record<TcgplayerHost, Partial<(typeof tcgplayerLaneDefaults)[TcgplayerHost]>>>;
};

const objectStore = "scheduler-state";
const stateKey = "platform";
const maxCooldown = 3_600_000;
/** How long market prices are left alone after TCGplayer turned one read away. Other work only backs off. */
const marketStopMs = 86_400_000;
const maxInFlight = 60_000;
const retryBase = 30_000;
const normalizedResponses = new WeakMap<Response, number | null>();
const successThreshold = 10;
const floorStep = 100;

/** Founder app production http_config, read 2026-12-19. sp-api uses the order-management-api row. */
export const tcgplayerLaneDefaults = Object.freeze({
  mpapi: {
    delay: 10_000,
    floor: 10_000,
    minDelay: 200,
    maxDelay: 10_000,
    rateLimitCooldownMs: 10_000,
    maxConcurrency: 5,
    adaptive: true,
  },
  "mp-search-api": {
    delay: 200,
    floor: 200,
    minDelay: 200,
    maxDelay: 10_000,
    rateLimitCooldownMs: 100_000,
    maxConcurrency: 5,
    adaptive: true,
  },
  "infinite-api": {
    delay: 200,
    floor: 200,
    minDelay: 200,
    maxDelay: 10_000,
    rateLimitCooldownMs: 10_000,
    maxConcurrency: 5,
    adaptive: true,
  },
  mpgateway: {
    delay: 200,
    floor: 200,
    minDelay: 200,
    maxDelay: 10_000,
    rateLimitCooldownMs: 10_000,
    maxConcurrency: 5,
    adaptive: true,
  },
  "order-management-api": {
    delay: 200,
    floor: 200,
    minDelay: 200,
    maxDelay: 10_000,
    rateLimitCooldownMs: 10_000,
    maxConcurrency: 5,
    adaptive: true,
  },
  "messages-api": {
    delay: 200,
    floor: 200,
    minDelay: 200,
    maxDelay: 10_000,
    rateLimitCooldownMs: 10_000,
    maxConcurrency: 5,
    adaptive: true,
  },
  store: {
    delay: 2_000,
    floor: 200,
    minDelay: 2_000,
    maxDelay: 10_000,
    rateLimitCooldownMs: 10_000,
    maxConcurrency: 1,
    adaptive: true,
  },
  "sp-api": {
    delay: 200,
    floor: 200,
    minDelay: 200,
    maxDelay: 10_000,
    rateLimitCooldownMs: 10_000,
    maxConcurrency: 5,
    adaptive: true,
  },
} satisfies Record<
  TcgplayerHost,
  Readonly<{
    delay: number;
    floor: number;
    minDelay: number;
    maxDelay: number;
    rateLimitCooldownMs: number;
    maxConcurrency: number;
    adaptive: boolean;
  }>
>);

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
class TcgplayerSchedulerStateError extends Error {
  constructor() {
    super("tcgplayer-scheduler-state-invalid");
  }
}
function hostFor(endpoint: string): TcgplayerHost {
  if (endpoint in endpointHosts) return endpointHosts[endpoint]!;
  if (/[?:/]/.test(endpoint)) throw new Error("tcgplayer-endpoint-refused");
  if ((tcgplayerHosts as readonly string[]).includes(endpoint)) return endpoint as TcgplayerHost;
  throw new Error("tcgplayer-host-refused");
}
function initial(host: TcgplayerHost): LaneState {
  const d = tcgplayerLaneDefaults[host];
  return {
    next: 0,
    delay: d.delay,
    floor: d.floor,
    minDelay: d.minDelay,
    maxDelay: d.maxDelay,
    rateLimitCooldownMs: d.rateLimitCooldownMs,
    successes: 0,
    retry: {},
    inFlight: [],
  };
}
function heal(cooldown: Cooldown, now: number, longest = maxCooldown): void {
  if (!Number.isSafeInteger(cooldown.due) || (cooldown.setAt !== undefined && !Number.isSafeInteger(cooldown.setAt)))
    throw new TcgplayerSchedulerStateError();
  if (cooldown.setAt !== undefined && cooldown.setAt > now) {
    cooldown.due -= cooldown.setAt - now;
    cooldown.setAt = now;
  }
  cooldown.due = Math.min(cooldown.due, now + longest);
}
function readState(raw: unknown, now: number): SchedulerState {
  if (raw === undefined) return { lanes: {} };
  if (!raw || typeof raw !== "object" || !("lanes" in raw) || !raw.lanes || typeof raw.lanes !== "object")
    throw new TcgplayerSchedulerStateError();
  const state = raw as SchedulerState;
  for (const host of Object.keys(state.lanes) as TcgplayerHost[]) {
    if (!(tcgplayerHosts as readonly string[]).includes(host)) throw new TcgplayerSchedulerStateError();
    const lane = state.lanes[host];
    if (!lane || ![lane.next, lane.delay, lane.floor].every(Number.isSafeInteger))
      throw new TcgplayerSchedulerStateError();
    const d = tcgplayerLaneDefaults[host];
    lane.minDelay ??= d.minDelay;
    lane.maxDelay ??= d.maxDelay;
    lane.rateLimitCooldownMs ??= d.rateLimitCooldownMs;
    lane.retry ??= {};
    lane.inFlight ??= [];
    const hadLapsedReservation = lane.inFlight.some((r) => r.until <= now);
    lane.inFlight = lane.inFlight
      .filter((r) => r.until > now)
      .map((r) => ({ ...r, until: Math.min(r.until, now + maxInFlight) }));
    for (const retry of Object.values(lane.retry)) heal(retry, now);
    if (lane.cooldown) heal(lane.cooldown, now);
    lane.next = Math.min(lane.next, now + maxCooldown);
    if (hadLapsedReservation) lane.next = Math.max(lane.next, now + lane.delay);
  }
  if (state.marketStop) heal(state.marketStop, now, marketStopMs);
  return state;
}
async function changeState<T>(
  indexedDB: IDBFactory,
  change: (raw: unknown, now: number) => { state?: SchedulerState; result: T },
  now: number,
): Promise<T> {
  const db = await openConnectorDatabase(indexedDB);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(objectStore, "readwrite", { durability: "strict" });
      const request = tx.objectStore(objectStore).get(stateKey);
      let result!: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("tcgplayer-scheduler-unavailable"));
      request.onsuccess = () => {
        try {
          const changed = change(request.result, now);
          result = changed.result;
          if (changed.state) tx.objectStore(objectStore).put(changed.state, stateKey);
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
function rank(job: Job, now: number): number {
  if (job.work === "seller") return 0;
  const base = job.lane === "market" ? 1 : 2;
  return base - Math.max(0, now - job.queuedAt) / 6_000;
}
function validOrigin(host: TcgplayerHost, request: Request, storeStandIn?: string): boolean {
  const url = new URL(request.url);
  return (
    url.origin === providerOrigins[host] ||
    // The loopback stand-in also answers the seller identity read that brackets a staged import's reads.
    ((host === "store" || host === "sp-api") &&
      url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      url.origin === storeStandIn)
  );
}
/** TCGplayer answered and turned down this one request, so the next product's read is still fine. */
function aboutThisRequestOnly(status: number): boolean {
  return status === 400 || status === 404;
}
function retryable(status: number): boolean {
  return [401, 403, 429, 502, 503, 504].includes(status);
}
/** The hosts market prices are read from. Card details share the first one. */
const marketHosts: readonly TcgplayerHost[] = ["mp-search-api", "mpapi"];
/** An answer marked as a check that a person is there, whatever its status. */
export const isChallenge = (answer: Response): boolean =>
  answer.headers.has("cf-mitigated") || answer.headers.has("x-amzn-waf-action");
/** TCGplayer's price and seller reads never redirect, so one that does leads to a sign-in or a check page. */
export const isRedirect = (answer: Response): boolean =>
  answer.type === "opaqueredirect" || (answer.status >= 300 && answer.status < 400);
/** Statuses a plain failure may also answer with a page. */
const plainFailures: readonly number[] = [404, 500, 502, 504];
/**
 * TCGplayer refused this browser, asked it to slow down, or showed a page to prove it is a person. One such
 * answer ends market price reads for a day. The seller check goes to a host that other work needs too, and
 * there a refusal may just mean that nobody is signed in, so it counts only when it can't mean that.
 */
function turnsMarketAway(job: Job, host: TcgplayerHost, answer: Response): boolean {
  if (job.lane === "catalog") return false;
  if (!marketHosts.includes(host)) return job.lane === "market" && (isChallenge(answer) || answer.status === 429);
  const page =
    !plainFailures.includes(answer.status) && /^text\/html\b/i.test(answer.headers.get("content-type") ?? "");
  return isChallenge(answer) || page || answer.status === 403 || answer.status === 429;
}
function effectiveFloor(lane: LaneState): number {
  return Math.max(lane.minDelay, lane.floor);
}
function onSuccess(lane: LaneState, endpoint: string): void {
  delete lane.retry[endpoint];
  if (++lane.successes < successThreshold) return;
  lane.floor = Math.max(lane.minDelay, lane.floor - floorStep);
  lane.delay = Math.max(effectiveFloor(lane), lane.delay - floorStep);
  lane.successes = 0;
}
function onRateLimit(lane: LaneState, now: number, retryAfter: number | null): void {
  lane.floor = Math.min(lane.maxDelay, Math.max(lane.floor, lane.delay * 2));
  lane.delay = Math.min(lane.maxDelay, Math.max(effectiveFloor(lane), lane.delay * 2));
  lane.successes = 0;
  const retryAt = retryAfter === null ? 0 : now + Math.min(maxCooldown, retryAfter * 1000);
  const due = Math.max(now + lane.rateLimitCooldownMs, retryAt);
  if (!lane.cooldown || lane.cooldown.due < due) lane.cooldown = { due, setAt: now };
}
function endpointFailure(
  lane: LaneState,
  endpoint: string,
  now: number,
  retryAfter: number | null,
  minimumRetryMs = 0,
): void {
  const previous = lane.retry[endpoint];
  const failures = Math.min(8, (previous?.failures ?? 0) + 1);
  const retryAt = retryAfter === null ? 0 : now + Math.min(maxCooldown, retryAfter * 1000);
  const due =
    retryAfter === null
      ? now + Math.min(maxCooldown, retryBase * 2 ** (failures - 1))
      : now + Math.max(minimumRetryMs, Math.min(maxCooldown, retryAfter * 1000));
  if (!previous || previous.due < due) lane.retry[endpoint] = { due, setAt: now, failures };
}
const legacyOriginHosts: Record<string, TcgplayerHost> = {
  account: "sp-api",
  orders: "order-management-api",
  messages: "messages-api",
  store: "store",
  marketSearch: "mp-search-api",
  marketSales: "mpapi",
};
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function isSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value);
}
function legacyHostsFor(key: string): TcgplayerHost[] {
  if (key in endpointHosts) return [endpointHosts[key]!];
  if (key in legacyOriginHosts) return [legacyOriginHosts[key]!];
  return [];
}
function conservativeMigration(state: SchedulerState, now: number): void {
  const due = now + maxCooldown;
  for (const host of tcgplayerHosts) {
    const lane = (state.lanes[host] ??= initial(host));
    lane.next = Math.max(lane.next, due);
    lane.cooldown = { due, setAt: now };
  }
}
function migrateLegacyTiming(state: SchedulerState, rows: unknown[], now: number): void {
  if (state.legacyTimingMigrated) return;
  let malformed = false;
  for (const raw of rows) {
    if (raw === undefined) continue;
    if (!isRecord(raw)) {
      malformed = true;
      break;
    }
    const retryRows = isRecord(raw.retry) ? raw.retry : undefined;
    if (!isSafeInteger(raw.next) || !retryRows) {
      malformed = true;
      break;
    }
    const all = tcgplayerHosts;
    for (const host of all) {
      const lane = (state.lanes[host] ??= initial(host));
      lane.next = Math.max(lane.next, raw.next);
    }
    for (const [endpoint, retryValue] of Object.entries(retryRows)) {
      const hosts = legacyHostsFor(endpoint);
      const retry = isRecord(retryValue) ? retryValue : undefined;
      if (
        !hosts.length ||
        !retry ||
        !isSafeInteger(retry.due) ||
        !isSafeInteger(retry.failures) ||
        (retry.setAt !== undefined && !isSafeInteger(retry.setAt))
      ) {
        malformed = true;
        break;
      }
      const cooldown: Cooldown = {
        due: retry.due,
        ...(retry.setAt === undefined ? {} : { setAt: retry.setAt }),
      };
      try {
        heal(cooldown, now);
      } catch {
        malformed = true;
        break;
      }
      for (const host of hosts) {
        const lane = (state.lanes[host] ??= initial(host));
        const previous = lane.retry[endpoint];
        if (!previous || previous.due < cooldown.due)
          lane.retry[endpoint] = { ...cooldown, failures: Math.min(8, retry.failures) };
      }
    }
    if (malformed) break;
    if (raw.limited !== undefined) {
      const limitedRows = isRecord(raw.limited) ? raw.limited : undefined;
      if (!limitedRows) {
        malformed = true;
        break;
      }
      for (const [origin, value] of Object.entries(limitedRows)) {
        const hosts = legacyHostsFor(origin);
        if (!hosts.length) {
          malformed = true;
          break;
        }
        const valueRecord = isRecord(value) ? value : undefined;
        const due = typeof value === "number" ? value : valueRecord?.due;
        const setAt = typeof value === "number" ? undefined : valueRecord?.setAt;
        if (!isSafeInteger(due) || (setAt !== undefined && !isSafeInteger(setAt))) {
          malformed = true;
          break;
        }
        const cooldown: Cooldown = { due, ...(setAt === undefined ? {} : { setAt }) };
        try {
          heal(cooldown, now);
        } catch {
          malformed = true;
          break;
        }
        for (const host of hosts) {
          const lane = (state.lanes[host] ??= initial(host));
          if (!lane.cooldown || lane.cooldown.due < cooldown.due) lane.cooldown = cooldown;
        }
      }
    }
    if (raw.inFlight !== undefined) {
      const inFlight = isRecord(raw.inFlight) ? raw.inFlight : undefined;
      if (!inFlight || !isSafeInteger(inFlight.until) || typeof inFlight.token !== "string") {
        malformed = true;
        break;
      }
      const until = Math.min(inFlight.until, now + maxInFlight);
      for (const host of all) {
        const lane = (state.lanes[host] ??= initial(host));
        if (!lane.inFlight.some((reservation) => reservation.token === inFlight.token))
          lane.inFlight.push({ token: inFlight.token, until });
      }
    }
  }
  if (malformed) conservativeMigration(state, now);
  state.legacyTimingMigrated = true;
}
function defaultWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

export function createTcgplayerScheduler(ports: Ports) {
  const queues = new Map<TcgplayerHost, Job[]>();
  const recovering = new Set<TcgplayerHost>();
  const recoveryAttempts = new Map<TcgplayerHost, number>();
  let pumping = false;
  // Set the moment TCGplayer turns a price read away. If storing it fails, it still holds here, and whatever
  // touches the state next stores it.
  let marketStop: Cooldown | undefined;
  function stateWithStop(raw: unknown, now: number): SchedulerState {
    const state = readState(raw, now);
    if (marketStop && (state.marketStop?.due ?? 0) < marketStop.due) state.marketStop = { ...marketStop };
    if (state.marketStop) heal(state.marketStop, now, marketStopMs);
    return state;
  }
  /** Whether a reserved read may still be sent: its place is held, and no price read was turned away meanwhile. */
  const maySend = (state: SchedulerState, job: Job, host: TcgplayerHost, token: string, now: number): boolean =>
    !!state.lanes[host]?.inFlight.some((r) => r.token === token && r.until > now) &&
    !(job.lane === "market" && (state.marketStop?.due ?? 0) > now);
  let rawRequest = ports.request;
  let serverTime = ports.serverNow?.() ?? ports.now();
  const stampedRequest: TcgplayerSchedulerRequest = async (request, options) => {
    if (!rawRequest) throw new Error("tcgplayer-scheduler-unavailable");
    const response = await rawRequest(request, options);
    const stamp = response.headers.get("X-Channel-Server-Time");
    if (stamp && Number.isFinite(Date.parse(stamp))) serverTime = Date.parse(stamp);
    return response;
  };
  let requestPort: TcgplayerSchedulerRequest | undefined = rawRequest ? stampedRequest : undefined;
  let waitPort = ports.wait ?? ((ms: number, signal: AbortSignal) => defaultWait(ms, signal));
  let serverNow = ports.serverNow ?? (() => serverTime);
  const configuredDefaults = (host: TcgplayerHost) => ({
    ...tcgplayerLaneDefaults[host],
    ...(ports.laneDefaults?.[host] ?? {}),
  });
  async function reserve(job: Job, host: TcgplayerHost): Promise<{ token?: string; delay: number; refused: boolean }> {
    return changeState<{ token?: string; delay: number; refused: boolean }>(
      ports.indexedDB,
      (raw, now) => {
        const state = stateWithStop(raw, now);
        if (job.lane === "market" && state.marketStop && state.marketStop.due > now)
          return { state, result: { delay: state.marketStop.due - now, refused: true } };
        const lane = (state.lanes[host] ??= initial(host));
        const defaults = configuredDefaults(host);
        lane.delay = lane.delay === tcgplayerLaneDefaults[host].delay ? defaults.delay : lane.delay;
        lane.floor = lane.floor === tcgplayerLaneDefaults[host].floor ? defaults.floor : lane.floor;
        lane.minDelay = defaults.minDelay;
        lane.maxDelay = defaults.maxDelay;
        lane.rateLimitCooldownMs = defaults.rateLimitCooldownMs;
        const endpoint = lane.retry[job.endpoint];
        const blocked =
          lane.cooldown && lane.cooldown.due > now
            ? lane.cooldown.due - now
            : endpoint && endpoint.due > now
              ? endpoint.due - now
              : 0;
        const spacing = Math.max(0, lane.next - now);
        const capacity = lane.inFlight.length < defaults.maxConcurrency;
        if (blocked > 0) return { state, result: { delay: blocked, refused: true } };
        if (!capacity) return { state, result: { delay: Number.POSITIVE_INFINITY, refused: false } };
        if (spacing > 0 || blocked > 0)
          return { state, result: { delay: Math.max(blocked, spacing, 1), refused: false } };
        const token = crypto.randomUUID();
        lane.inFlight.push({ token, until: now + maxInFlight });
        lane.next = now + lane.delay;
        return { state, result: { token, delay: 0, refused: false } };
      },
      ports.now(),
    );
  }
  async function execute(job: Job, host: TcgplayerHost, token: string): Promise<void> {
    let dispatched: number | undefined;
    let completed = false;
    let response: Response | undefined;
    let value: unknown;
    let granted = true;
    let wrongOrigin = false;
    // Only a request the transport let go says anything about TCGplayer. Preparation, a refused
    // permission or a last check that says no must not hold the endpoint for every later read.
    // A transport must ask `beforeSend` directly before its fetch: that is what marks it as sent.
    let unsent = true;
    let transportFailure = false;
    let reservationExpired = false;
    try {
      await job.prepare?.();
      job.signal.throwIfAborted();
      value = await job.send(async (request, options) => {
        const forwarder = job.requestPort ?? requestPort;
        if (!granted) throw new Error("provider-slot-refused");
        if (!forwarder || !validOrigin(host, request, ports.storeStandIn)) {
          wrongOrigin = true;
          throw new Error("provider-origin-refused");
        }
        granted = false;
        const holds = await changeState(
          ports.indexedDB,
          (raw, now) => {
            const state = stateWithStop(raw, now);
            return { state, result: maySend(state, job, host, token, now) };
          },
          ports.now(),
        );
        if (!holds) {
          reservationExpired = true;
          throw new Error("provider-reservation-expired");
        }
        job.signal.throwIfAborted();
        dispatched = ports.now();
        const result = await forwarder(request, {
          ...options,
          beforeSend: async () => {
            unsent = true;
            const current = await changeState(
              ports.indexedDB,
              (raw, now) => {
                const state = stateWithStop(raw, now);
                return { state, result: maySend(state, job, host, token, now) };
              },
              ports.now(),
            );
            if (!current || job.signal.aborted || (options?.beforeSend && !(await options.beforeSend()))) return false;
            unsent = false;
            dispatched = ports.now();
            return true;
          },
        });
        unsent = false;
        const retry = retryAfterSeconds(result.headers.get("retry-after"), serverNow());
        normalizedResponses.set(result, retry);
        if (turnsMarketAway(job, host, result)) marketStop = { due: ports.now() + marketStopMs, setAt: ports.now() };
        dispatched ??= ports.now();
        return result;
      });
      completed = true;
      if (value instanceof Response) {
        response = value;
        unsent = false;
      }
    } catch (error) {
      transportFailure = !wrongOrigin && !reservationExpired && !job.signal.aborted;
      job.reject(error);
    }
    try {
      await changeState(
        ports.indexedDB,
        (raw, now) => {
          const state = stateWithStop(raw, now);
          const lane = (state.lanes[host] ??= initial(host));
          lane.inFlight = lane.inFlight.filter((r) => r.token !== token);
          if (dispatched !== undefined) lane.next = Math.max(lane.next, dispatched + lane.delay);
          // A redirected price read waits the whole hour at once, also when its answer came after the read's time was
          // up. The seller check only backs off, as orders need it.
          const redirected =
            response !== undefined && isRedirect(response) && job.lane === "market" && job.endpoint !== "session";
          if ((completed || transportFailure) && !wrongOrigin && !unsent && (!job.signal.aborted || redirected)) {
            const status = response?.status ?? 200;
            const retry = redirected
              ? maxCooldown / 1000
              : response
                ? (normalizedResponses.get(response) ?? null)
                : null;
            const failed = !aboutThisRequestOnly(status) && (status < 200 || status >= 300);
            if (transportFailure || failed || retryable(status)) {
              endpointFailure(lane, job.endpoint, now, retry, status === 503 ? 30_000 : 0);
              if (status === 403 || status === 429) onRateLimit(lane, now, retry);
            } else onSuccess(lane, job.endpoint);
          }
          return { state, result: undefined };
        },
        ports.now(),
      );
    } catch (error) {
      if (completed) job.reject(error);
    }
    wake();
    if (completed) job.resolve(value);
  }
  let wakeResolve: (() => void) | undefined;
  const wake = () => {
    wakeResolve?.();
    wakeResolve = undefined;
  };
  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (true) {
        let progressed = false;
        let wakeDelay = Number.POSITIVE_INFINITY;
        for (const [host, queue] of queues) {
          for (const job of [...queue]) {
            if (job.signal.aborted) {
              queue.splice(queue.indexOf(job), 1);
              job.reject(job.signal.reason);
            }
          }
          if (!queue.length) {
            queues.delete(host);
            continue;
          }
          queue.sort((a, b) => rank(a, ports.now()) - rank(b, ports.now()));
          const job = queue[0]!;
          if (recovering.has(host)) continue;
          let reservation: { token?: string; delay: number; refused: boolean };
          try {
            reservation = await reserve(job, host);
            recoveryAttempts.delete(host);
          } catch (error) {
            if (error instanceof TcgplayerSchedulerStateError) {
              queues.delete(host);
              recovering.delete(host);
              recoveryAttempts.delete(host);
              for (const pending of queue) pending.reject(error);
              progressed = true;
              continue;
            }
            if (error instanceof Error && error.message === "tcgplayer-scheduler-unavailable") {
              const attempts = (recoveryAttempts.get(host) ?? 0) + 1;
              recoveryAttempts.set(host, attempts);
              if (attempts >= 3) {
                queues.delete(host);
                recovering.delete(host);
                recoveryAttempts.delete(host);
                for (const pending of queue) pending.reject(error);
                progressed = true;
                continue;
              }
              recovering.add(host);
              void waitPort(100 * 2 ** (attempts - 1), job.signal)
                .catch(() => undefined)
                .finally(() => {
                  recovering.delete(host);
                  wake();
                  void pump();
                });
              continue;
            }
            recoveryAttempts.delete(host);
            queue.shift();
            job.reject(error);
            progressed = true;
            continue;
          }
          wakeDelay = Math.min(wakeDelay, reservation.delay);
          if (reservation.refused) {
            queue.shift();
            job.reject(new TcgplayerCoolingDown());
            progressed = true;
            continue;
          }
          if (!reservation.token) continue;
          queue.shift();
          progressed = true;
          void execute(job, host, reservation.token).then(
            () => pump(),
            () => pump(),
          );
        }
        if (progressed) continue;
        if (!Number.isFinite(wakeDelay) || !queues.size) break;
        const [first] = queues.values();
        const signal = first?.[0]?.signal;
        if (!signal) break;
        try {
          const interrupted = new Promise<void>((resolve) => (wakeResolve = resolve));
          await Promise.race([waitPort(Math.max(1, wakeDelay), signal), interrupted]);
        } catch {
          // Abort processing occurs on the next pass.
        }
      }
    } finally {
      pumping = false;
    }
  }
  return {
    run<T>(
      id: string,
      lane: TcgplayerSchedulerLane,
      endpoint: string,
      signal: AbortSignal,
      send: (request: TcgplayerSchedulerRequest) => Promise<T>,
      prepare?: () => Promise<void>,
      requestPortOverride?: TcgplayerSchedulerRequest,
    ): Promise<T> {
      const host = hostFor(endpoint);
      signal.throwIfAborted();
      return new Promise<T>((resolve, reject) => {
        const job: Job = {
          endpoint,
          lane,
          work: id === "catalog" || lane === "catalog" ? "catalog" : "seller",
          queuedAt: ports.now(),
          signal,
          send,
          requestPort: requestPortOverride,
          prepare,
          resolve: (value) => resolve(value as T),
          reject,
        };
        const queue = queues.get(host) ?? [];
        queue.push(job);
        queues.set(host, queue);
        wake();
        void pump().catch(() => {
          queue.splice(queue.indexOf(job), 1);
          reject(new Error("tcgplayer-scheduler-unavailable"));
        });
      });
    },
    ready(_id: string, endpoints: readonly string[]): Promise<boolean> {
      return changeState(
        ports.indexedDB,
        (raw, now) => {
          const state = stateWithStop(raw, now);
          return {
            state,
            result: endpoints.every((endpoint) => {
              const host = hostFor(endpoint);
              const lane = state.lanes[host] ?? initial(host);
              return (lane.cooldown?.due ?? 0) <= now && (lane.retry[endpoint]?.due ?? 0) <= now;
            }),
          };
        },
        ports.now(),
      );
    },
    /** Whether market prices are left alone for now, because TCGplayer turned a read away. */
    marketStopped(): Promise<boolean> {
      return changeState(
        ports.indexedDB,
        (raw, now) => {
          const state = stateWithStop(raw, now);
          return { state, result: (state.marketStop?.due ?? 0) > now };
        },
        ports.now(),
      );
    },
    async activate(_id: string): Promise<void> {
      const rows = await changeProviderBudget<unknown[]>(
        ports.indexedDB,
        _id,
        (current, others) => ({ result: [current, ...(others ?? [])] }),
        true,
        false,
      );
      const legacyRows = rows.filter((row): row is unknown => row !== undefined);
      if (!legacyRows.length) return;
      await changeState(
        ports.indexedDB,
        (raw, now) => {
          const state = stateWithStop(raw, now);
          migrateLegacyTiming(state, legacyRows, now);
          return { state, result: undefined };
        },
        ports.now(),
      );
    },
    setRequest(request: TcgplayerSchedulerRequest): void {
      rawRequest = request;
      requestPort = stampedRequest;
    },
    setWait(wait: (ms: number, signal: AbortSignal) => Promise<void>): void {
      waitPort = wait;
    },
    setServerNow(now: () => number): void {
      serverNow = now;
    },
    setStoreStandIn(origin: string | undefined): void {
      ports.storeStandIn = origin;
    },
  };
}
export function retryAfterSeconds(header: string | null, serverNow: number): number | null {
  const text = header?.trim() ?? "";
  if (/^\d+$/.test(text)) return Math.min(Number(text), Number.MAX_SAFE_INTEGER);
  const until = Date.parse(text);
  return text && Number.isFinite(until) ? Math.max(0, Math.ceil((until - serverNow) / 1000)) : null;
}
export function schedulerRetryAfterSeconds(response: Response): number | null | undefined {
  return normalizedResponses.has(response) ? normalizedResponses.get(response)! : undefined;
}
