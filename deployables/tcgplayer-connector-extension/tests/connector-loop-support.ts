import { createHash } from "node:crypto";
import { Socket } from "node:net";
import { resolve } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { build, type Plugin } from "vite";
import { vi } from "vitest";
import { TCGPLAYER_CONNECTOR_REDIRECT_URI } from "@chase-sets/channels";
import { assertConnectorClaim, assertConnectorReport, reserveReadyToShipCanary } from "@chase-sets/channels/server";
import { syntheticLiveExportClaim, type Claim } from "../__tests__/harness/claim";
import { syntheticExportHeader } from "../__tests__/harness/origins";
import { synthetic } from "../e2e/loopback-platform";
import { connectorExecutors } from "../src/executors";
import { connectorViteConfig } from "../vite.config";
import { chromeFixture, credentialKey, profileKey } from "./chrome-test-support";

// The whole connector loop: the built background script, its registered executors, and stand-ins for Chrome,
// the platform and TCGplayer. The code between them is what sellers run. Every value here is synthetic, the
// clock is simulated, and no socket may open.
// Issue: https://github.com/chase-sets/chase-sets/issues/9987

/** A seller cell that must never reach the journal or a report. */
export const privateSentinel = "private-sentinel-title";
export const loopPlatformOrigin = "http://localhost:6182";
const connectionId = "connection_synthetic";
const pairingId = "synthetic-pairing";
const connectionPath = `/channel-connector/oauth/connections/${connectionId}`;
const providerIdentity = { providerKey: "tcgplayer", environment: "sandbox" } as const;
const workAlarm = "connector-work";
const uploadId = 4711;
const sellerKey = "stand-in-seller-key";
const tokens = { code: "synthetic-code", access: synthetic.access, refresh: synthetic.refresh };

/** Refuses to start where a provider credential or session is configured. */
export function assertSyntheticEnvironment(env: Readonly<Record<string, string | undefined>> = process.env) {
  if (
    Object.entries(env).some(
      ([key, value]) => value && /^TCGPLAYER_|PROVIDER.*(?:SESSION|CREDENTIAL)|CONNECTOR.*CONFIG_ROOT/i.test(key),
    )
  )
    throw new Error("connector-loop-environment-refused");
}

type OperationKind = Claim["operations"][number]["operationKind"];
export type LoopKind = OperationKind | "ready-to-ship-canary";

/** The registered executors, read from the registration the artifact is built from, with the work each takes. */
export function registeredExecutors(): readonly Readonly<{ key: string; kinds: readonly LoopKind[] }>[] {
  return connectorExecutors({
    retentionStore: {},
    clock: { now: () => 0 },
    messageAccess: async () => "granted",
  } as unknown as Parameters<typeof connectorExecutors>[0]).map((executor) => ({
    key: executor.key,
    kinds: executor.readyToShipCanary ? ["ready-to-ship-canary"] : executor.accepts.map(([kind]) => kind),
  }));
}

/** The background script exactly as the local build writes it, or the same build with one executor unregistered. */
export async function buildConnectorArtifact(withoutExecutor?: string): Promise<string> {
  assertSyntheticEnvironment();
  const position = registeredExecutors().findIndex(({ key }) => key === withoutExecutor);
  if (withoutExecutor !== undefined && position < 0) throw new Error("connector-loop-executor-unknown");
  vi.stubEnv("VITE_PLATFORM_API_URL", undefined);
  vi.stubEnv("VITE_CONNECTOR_CLIENT_ID", synthetic.clientId);
  vi.stubEnv("NODE_ENV", "production");
  try {
    const config = connectorViteConfig("connector-local");
    let removed = withoutExecutor === undefined;
    const removal: Plugin = {
      name: "connector-loop-executor-removed",
      enforce: "pre",
      transform(source, id) {
        if (withoutExecutor === undefined || !id.replaceAll("\\", "/").endsWith("/src/background.ts")) return null;
        const anchor = "executors: connectorExecutors";
        if (source.split(anchor).length !== 2) throw new Error("connector-loop-anchor-moved");
        removed = true;
        return source.replace(
          anchor,
          `executors: (ports) => connectorExecutors(ports).filter((_, index) => index !== ${position})`,
        );
      },
    };
    const output = await build({
      ...config,
      root: resolve(import.meta.dirname, ".."),
      configFile: false,
      logLevel: "silent",
      mode: "connector-local",
      build: { ...config.build, write: false },
      plugins: [...(config.plugins ?? []), removal],
    });
    const files = (Array.isArray(output) ? output : [output]).flatMap((item) => ("output" in item ? item.output : []));
    const worker = files.find((file) => file.type === "chunk" && file.fileName === "background.js");
    if (!removed || worker?.type !== "chunk") throw new Error("connector-loop-artifact-missing");
    return worker.code;
  } finally {
    vi.unstubAllEnvs();
  }
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item,
  );
const digest = (payload: unknown) => createHash("sha256").update(canonical(payload)).digest("hex");

const { setTimeout, clearTimeout, setInterval, clearInterval } = globalThis;
const realTimers = { setTimeout, clearTimeout, setInterval, clearInterval };
const { digest: hash, importKey, encrypt, decrypt } = crypto.subtle;
const realCiphers = Object.entries({ digest: hash, importKey, encrypt, decrypt });

/**
 * Simulated time. A one-shot timer fires once nothing else is moving, so request spacing, lease and cooldown
 * waits take no real time and still happen in order. Time stops at every timer on the way: the worker gives its
 * database one second to open, and one long jump would end that second while the database is still opening.
 */
function installClock(start: number) {
  const realDelay = realTimers.setTimeout;
  const pending = new Map<unknown, number>();
  const holds = new Set<unknown>();
  const activity = { count: 0, inFlight: 0 };
  const released: (() => void)[] = [];
  vi.useFakeTimers({
    now: start,
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const fake = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    activity.count += 1;
    const handle = fake.setTimeout(() => {
      activity.count += 1;
      pending.delete(handle);
      callback(...args);
    }, ms);
    pending.set(handle, Date.now() + ms);
    return handle;
  }) as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    pending.delete(handle);
    fake.clearTimeout(handle);
  }) as typeof globalThis.clearTimeout;
  // The worker's only interval is its keepalive: it holds one for as long as it is doing work.
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    const handle = fake.setInterval(callback, ms);
    holds.add(handle);
    return handle;
  }) as typeof globalThis.setInterval;
  globalThis.clearInterval = ((handle: ReturnType<typeof setInterval>) => {
    fake.clearInterval(handle);
    if (holds.delete(handle)) for (const listener of released) listener();
  }) as typeof globalThis.clearInterval;
  const clock = {
    activity,
    onReleased: (listener: () => void) => released.push(listener),
    /** Lets `ms` pass, stopping at every timer on the way so that the work it starts can finish. */
    async pass(ms: number) {
      const end = Date.now() + ms;
      await clock.until(() => Date.now() >= end, "pass", end);
    },
    /** Runs until `done`, moving simulated time only while no request and no other work is under way. */
    async until(done: () => boolean, label: string, end = Infinity) {
      let seen = activity.count;
      let rounds = 0;
      let stalled = 0;
      while (!done()) {
        await new Promise((settle) => setImmediate(settle));
        if (activity.inFlight || activity.count !== seen) {
          seen = activity.count;
          rounds = stalled = 0;
          continue;
        }
        if (++rounds < 40) continue;
        rounds = 0;
        await new Promise((settle) => realDelay(settle, 2));
        if (activity.inFlight || activity.count !== seen || done()) continue;
        const due = Math.min(end, ...pending.values());
        if (due < Infinity) await vi.advanceTimersByTimeAsync(Math.max(0, due - Date.now()));
        else if (++stalled > 1500) throw new Error(`connector-loop-stalled: ${label}`);
      }
    },
  };
  return clock;
}
type Clock = ReturnType<typeof installClock>;

type Listing = Readonly<{ sku: string; quantity: number; amountMinor: number; kind: "publish" | "update" | "delist" }>;
type Work = Readonly<{
  kinds: readonly LoopKind[];
  reserve: () => Claim | Promise<Claim>;
  listings?: ReadonlyMap<string, string>;
}>;
let sequence = 0;
const next = (name: string) => `synthetic-${name}-${++sequence}`;
function reservation(name: string, operations: readonly object[]): Claim {
  const now = Date.now();
  return {
    reservationId: next(`${name}-reservation`),
    connectionId,
    providerIdentity,
    claimant: { claimantKind: "connector", claimantId: pairingId },
    reservedAt: new Date(now).toISOString(),
    leaseExpiresAt: new Date(now + 1_800_000).toISOString(),
    operations,
  } as unknown as Claim;
}

/** Work as the platform queues it, one builder for each kind the extension registers. */
export const work = {
  liveExport: (): Work => ({
    kinds: ["tcgplayer-live-export"],
    reserve: () => syntheticLiveExportClaim(Date.now(), { scheduleGeneration: ++sequence, attemptId: next("attempt") }),
  }),
  listings: (listings: readonly Listing[]): Work => {
    const skus = new Map<string, string>();
    const operations = listings.map(({ sku, quantity, amountMinor, kind }) => {
      const channelListingId = next("link");
      skus.set(channelListingId, sku);
      const price = { amountMinor, currency: "USD" };
      const payload =
        kind === "delist"
          ? {
              kind: "delist",
              delist: {
                channelListingId,
                listingRevision: 1,
                lastPublishedPrice: price,
                lastPublishedQuantity: quantity,
                delistReasons: ["listing-not-active"],
              },
            }
          : {
              kind: "draft",
              draft: {
                attributes: [],
                categoryKey: "card",
                channelListingId,
                conditionKey: "near-mint",
                description: "",
                listingRevision: 1,
                price,
                quantity,
                title: "Synthetic card",
              },
            };
      const at = new Date().toISOString();
      return {
        operationId: next("operation"),
        attemptId: next("attempt"),
        claimGeneration: 1,
        connectionId,
        providerIdentity,
        channelListingId,
        listingId: next("listing"),
        operationKind: kind,
        listingRevision: 1,
        desiredStateSequence: 1,
        payload,
        payloadDigest: digest(payload),
        sourceOccurredAt: at,
        enqueuedAt: at,
      };
    });
    return {
      kinds: [...new Set(listings.map(({ kind }) => kind))],
      reserve: () => reservation("listing", operations),
      listings: skus,
    };
  },
  tracking: (externalOrderReference: string): Work => {
    const publicUrl = "https://track.easypost.com/track/v1/trk_1";
    return {
      kinds: ["tcgplayer-tracking-writeback"],
      reserve: () =>
        reservation("tracking", [
          orderOperation("tcgplayer-tracking-writeback", externalOrderReference, {
            kind: "tracking-writeback",
            carrier: "USPS",
            trackingIdentifier: "9400111899223856928491",
            publicUrl,
            shippedMessage: `Track: ${publicUrl}`,
          }),
        ]),
    };
  },
  letter: (externalOrderReference: string): Work => ({
    kinds: ["tcgplayer-ship-without-tracking"],
    reserve: () =>
      reservation("letter", [
        orderOperation("tcgplayer-ship-without-tracking", externalOrderReference, {
          kind: "ship-without-tracking",
          shippedMessage: null,
        }),
      ]),
  }),
  canary: (): Work => ({
    kinds: ["ready-to-ship-canary"],
    reserve: reserveCanary,
  }),
};
/** One sealed Ready to Ship sale, reserved by the server's own reservation code over a synthetic database answer. */
async function reserveCanary(): Promise<Claim> {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const pageClaim = crypto.randomUUID();
  const sale = {
    version: 1,
    kind: "order",
    pullId: `ready-to-ship-canary:${pageClaim}`,
    orderNumber: "SYNTHETIC-CANARY-ORDER",
    soldAt: at,
    cancelled: false,
    lines: [{ productId: "1", skuId: "2", quantity: 1, unitPriceAmount: "1.00" }],
  };
  const handoff = {
    pageClaim,
    target: { connectionId, pairingId },
    sealDigest: "a".repeat(64),
    finishedAt: at,
    expiresAt: new Date(now + 300_000).toISOString(),
    sales: [sale],
  };
  const answers: unknown[][] = [[{ handoff }], [{ page_claim: pageClaim }]];
  const query = async () => {
    const rows = answers.shift();
    if (!rows) throw new Error("connector-loop-canary-query-refused");
    return { rows, rowCount: rows.length };
  };
  const claim = await reserveReadyToShipCanary({ query } as unknown as Parameters<typeof reserveReadyToShipCanary>[0], {
    connectionId,
    claimant: { claimantKind: "connector", claimantId: pairingId },
    grantId: "synthetic-grant",
    providerIdentity,
    reservedAt: at,
    leaseExpiresAt: new Date(now + 1_800_000).toISOString(),
  });
  if (!claim) throw new Error("connector-loop-canary-refused");
  return claim as Claim;
}
function orderOperation(operationKind: OperationKind, externalOrderReference: string, detail: object) {
  const packageId = next("package");
  const recordId = next("record");
  const payload = {
    version: 1,
    connectionId,
    packageId,
    recordId,
    externalOrderReference,
    providerKey: "tcgplayer",
    labelReference: next("label"),
    attemptKey: next("attempt-key"),
    ...detail,
  };
  return {
    operationId: next("operation"),
    attemptId: next("attempt"),
    claimGeneration: 1,
    connectionId,
    providerIdentity,
    subject: { kind: "connection", connectionId },
    operationKind,
    packageId,
    recordId,
    externalOrderReference,
    payload,
    payloadDigest: digest(payload),
    enqueuedAt: new Date().toISOString(),
  };
}

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(value, { status, headers });

type Row = Record<string, string>;
/** One row of a TCGplayer inventory export, with nothing pending. */
const row = (sku: string, title: string, quantity: number, price: string): Row => ({
  ...Object.fromEntries(syntheticExportHeader.map((column) => [column, ""])),
  "TCGplayer Id": sku,
  "Product Line": "Synthetic Line",
  "Set Name": "Synthetic Set",
  "Product Name": `Synthetic Product ${sku}`,
  Title: title,
  Number: "001",
  Rarity: "Common",
  Condition: "Near Mint",
  "TCG Market Price": "2.00",
  "Total Quantity": String(quantity),
  "Add to Quantity": "0",
  "TCG Marketplace Price": price,
});
/** What the platform answers about a listing from the last full export it stored. */
function liveBasis(live: readonly Row[], sku: string) {
  const found = live.find((item) => item["TCGplayer Id"] === sku);
  if (!found) return { state: "missing" };
  const { "Add to Quantity": _delta, "TCG Marketplace Price": price, ...referenceColumns } = found;
  return {
    state: "fresh",
    totalQuantity: Number(found["Total Quantity"]),
    priceAmountMinor: Math.round(Number(price) * 100),
    referenceColumns,
  };
}

const orderUpdates: readonly LoopKind[] = ["tcgplayer-tracking-writeback", "tcgplayer-ship-without-tracking"];
const nothingSent: readonly string[] = ["abandoned", "not-attempted"];
/** The platform's connector endpoints, answering from a queue of work and checking each message with its own codec. */
function standInPlatform(live: () => readonly Row[]) {
  type Queued = { work: Work; claim?: Claim; last?: Claim };
  const queue: Queued[] = [];
  /** One sending window for the whole connection: it reopens ten seconds after the last one was completed. */
  let sending = { nonce: "", reservationId: "", open: false, until: 0 };
  const state = {
    paused: false,
    revoked: false,
    /** While true, a report is lost on its way: the platform never records it. */
    reportsLost: false,
    /** Called when the browser is about to ask to start sending, with the reservation already in its journal. */
    beforeWindow: undefined as (() => void) | undefined,
    claims: 0,
    refusedClaims: 0,
    reportsRefused: 0,
    /** Claims that also offered to read new orders, which the extension does only when nothing is unfinished. */
    orderReadsOffered: 0,
    windowsRefused: 0,
    settled: [] as { kinds: readonly LoopKind[]; outcomes: readonly string[]; body: string }[],
    /** Work reported as never sent, which goes back to waiting under the same operations. */
    returned: [] as { kinds: readonly LoopKind[]; outcomes: readonly string[] }[],
    binds: 0,
    moves: 0,
    ingests: [] as string[],
    revocations: 0,
    access: "",
    refresh: "",
    challenge: "",
  };
  let rotation = 0;
  const issue = () => {
    rotation += 1;
    state.access = `${tokens.access}-${rotation}`;
    state.refresh = `${tokens.refresh}-${rotation}`;
    return json({
      access_token: state.access,
      refresh_token: state.refresh,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "channel-connector:claim channel-connector:report channel-connector:ingest",
      connection_id: connectionId,
    });
  };
  const policy = (query: URLSearchParams, claim: Claim) => ({
    schemaVersion: 1,
    policyKey: "channels.tcgplayer-staged-import-dispatch",
    unit: "seconds",
    applicability: "founder-staged-import-all-provider-requests",
    connectionId,
    pairingId,
    reservationId: claim.reservationId,
    requestNonce: query.get("requestNonce"),
    policy: {
      source: "policy",
      documentId: "synthetic-policy",
      effectiveFrom: "2026-01-01T00:00:00Z",
      effectiveUntil: null,
      resolvedAt: new Date().toISOString(),
      value: { minimumRequestStartIntervalSeconds: 60 },
      revision: "b".repeat(64),
    },
  });
  function changeWindow(
    change: Readonly<{ phase: "begin" | "complete"; nonce: string; reservationId: string; cooldownMs?: number }>,
  ) {
    const { nonce, reservationId } = change;
    const now = Date.now();
    if (change.phase === "complete") {
      if (!sending.open || sending.nonce !== nonce || sending.reservationId !== reservationId || now >= sending.until)
        return false;
      sending = { nonce, reservationId, open: false, until: now + Math.max(10_000, change.cooldownMs ?? 0) };
      return true;
    }
    const lease = Date.parse(
      queue.find(({ claim }) => claim?.reservationId === reservationId)?.claim?.leaseExpiresAt ?? "",
    );
    if (!(lease > now) || now < sending.until || sending.nonce === nonce) return false;
    sending = { nonce, reservationId, open: true, until: lease + 60_000 };
    return true;
  }
  /** Work offered again keeps its operations; only the attempt is new. */
  async function offer({ work: offered, last }: Queued): Promise<Claim> {
    const claim = await offered.reserve();
    if (!last || offered.kinds.includes("ready-to-ship-canary")) return claim;
    return {
      ...claim,
      operations: last.operations.map((operation) => ({
        ...operation,
        attemptId: next("attempt"),
        claimGeneration: operation.claimGeneration + 1,
      })),
    };
  }
  async function answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/channel-connector/oauth/token") {
      const body = (await request.json()) as Record<string, string>;
      const admitted =
        body.client_id === synthetic.clientId &&
        !state.revoked &&
        (body.grant_type === "refresh_token"
          ? body.refresh_token === state.refresh
          : body.grant_type === "authorization_code" &&
            body.code === tokens.code &&
            body.redirect_uri === TCGPLAYER_CONNECTOR_REDIRECT_URI &&
            createHash("sha256").update(String(body.code_verifier)).digest("base64url") === state.challenge);
      return admitted ? issue() : json({ error: "invalid-request" }, 400);
    }
    if (state.revoked || request.headers.get("authorization") !== `Bearer ${state.access}`) {
      if (url.pathname === `${connectionPath}/claim`) state.refusedClaims += 1;
      return json({ error: state.revoked ? "revoked" : "invalid-credential" }, 401);
    }
    const stamped = { "X-Channel-Server-Time": new Date().toISOString() };
    if (url.pathname === "/channel-connector/oauth/tcgplayer-staged-import-dispatch-policy") {
      const queued = queue.find(({ claim }) => claim?.reservationId === url.searchParams.get("reservationId"));
      if (!queued?.claim) return json({ error: "stale-fence" }, 409);
      const dispatch = policy(url.searchParams, queued.claim);
      if (url.searchParams.get("basis") !== "staged-leftovers") return json(dispatch);
      const members = queued.claim.operations.map((operation) => {
        if (!("channelListingId" in operation)) throw new Error("connector-loop-basis-refused");
        const sku = queued.work.listings!.get(operation.channelListingId)!;
        return {
          operationId: operation.operationId,
          attemptId: operation.attemptId,
          claimGeneration: String(operation.claimGeneration),
          payloadDigest: operation.payloadDigest,
          desiredStateSequence: String(operation.desiredStateSequence),
          channelListingId: operation.channelListingId,
          listingRevision: String(operation.listingRevision),
          externalListingId: `tcgplayer:${sku.length + 8}:product:${sku}:9:Near Mint`,
          current: true,
          liveBasis: liveBasis(live(), sku),
          chaseSetsPriceAmountMinor: null,
          stagedLeftovers: [],
        };
      });
      const seller = createHash("sha256")
        .update(JSON.stringify([connectionId, sellerKey]))
        .digest("hex");
      return json({ dispatch, maxRows: 250, members, seller });
    }
    const body: unknown = await request.json();
    if (url.pathname === `${connectionPath}/claim`) {
      const active: Record<string, string> = state.paused ? {} : { "X-Channel-Connection-State": "active" };
      const nothing = { reservation: null, pollWindowSeconds: 60 };
      if (canonical(body) === "{}") return json(nothing, 200, { ...stamped, ...active });
      assertConnectorClaim(body);
      if (body.providerWindow) {
        if (body.providerWindow.phase === "begin") state.beforeWindow?.();
        if (state.paused || !changeWindow(body.providerWindow)) {
          state.windowsRefused += 1;
          return json(nothing, 200, stamped);
        }
        return json(nothing, 200, { ...stamped, "X-Channel-Provider-Window": body.providerWindow.nonce });
      }
      state.claims += 1;
      if (body.history) state.orderReadsOffered += 1;
      const advertised = new Set<LoopKind>([
        ...(body.capabilities ?? []),
        ...(body.readyToShipCanary ? (["ready-to-ship-canary"] as const) : []),
      ]);
      // Like the server, leased work is not offered again until its lease has run out, and an order update
      // whose lease ran out never is: it may have reached the buyer.
      for (const queued of [...queue]) {
        if (!queued.claim || Date.parse(queued.claim.leaseExpiresAt) > Date.now()) continue;
        if (queued.work.kinds.some((kind) => orderUpdates.includes(kind))) queue.splice(queue.indexOf(queued), 1);
        else Object.assign(queued, { last: queued.claim, claim: undefined });
      }
      const offered = state.paused
        ? undefined
        : body.maxOperations === 0
          ? undefined
          : queue.find((queued) => !queued.claim && queued.work.kinds.every((kind) => advertised.has(kind)));
      if (offered) offered.claim = await offer(offered);
      return json({ ...nothing, reservation: offered?.claim ?? null }, 200, { ...stamped, ...active });
    }
    if (url.pathname === `${connectionPath}/ingest`) {
      state.ingests.push(canonical(body));
      return json({}, 202);
    }
    if (url.pathname === `${connectionPath}/report` && body && typeof body === "object") {
      const about = "reservationId" in body ? body.reservationId : undefined;
      const queued = queue.find(({ claim }) => claim?.reservationId === about);
      if (!queued) return json({ error: "stale-fence" }, 409);
      if (state.reportsLost) throw new Error("connector-loop-report-lost");
      // Like the server, a reservation whose lease ran out is recovered there and takes no late report.
      if (Date.parse(queued.claim!.leaseExpiresAt) <= Date.now()) {
        state.reportsRefused += 1;
        return json({ code: "report-refused", reason: "reservation-expired" }, 409);
      }
      if ("stagedRun" in body) state.binds += 1;
      else if ("liveMove" in body) state.moves += 1;
      else {
        assertConnectorReport(body);
        const outcomes = body.outcomes.map(({ outcome }) => outcome.kind);
        queue.splice(queue.indexOf(queued), 1);
        if (outcomes.every((outcome) => nothingSent.includes(outcome))) {
          state.returned.push({ kinds: queued.work.kinds, outcomes });
          queue.push({ work: queued.work, last: queued.claim });
          return json({}, 200, stamped);
        }
        state.settled.push({
          kinds: queued.work.kinds,
          outcomes,
          body: canonical(body),
        });
      }
      return json({}, 200, stamped);
    }
    throw new Error(`connector-loop-platform-route-refused: ${url.pathname}`);
  }
  return {
    state,
    queue,
    async answer(request: Request) {
      const url = new URL(request.url);
      if (url.pathname !== "/channel-connector/oauth/revoke") return answer(request);
      state.revocations += 1;
      state.revoked = true;
      return json({ revoked: true });
    },
    add: (...items: readonly Work[]) => queue.push(...items.map((item) => ({ work: item }))),
  };
}

/** TCGplayer's hosts, answering from memory in the shapes its pages use. */
function standInTcgplayer() {
  const inventory = {
    /** Staged lists only what an upload changed; a moved row leaves it. */
    staged: [] as Row[],
    live: [
      row("101", privateSentinel, 3, "1.15"),
      row("102", "synthetic", 1, "1.00"),
      row("103", "synthetic", 2, "2.00"),
      row("104", "synthetic", 5, "3.00"),
    ],
    /** While true, finalizing an upload is lost on its way: nothing is applied and no answer comes back. */
    dropFinalize: false,
  };
  const state = {
    signedIn: true,
    /** Whether TCGplayer still says which seller is signed in, which a staged import must know before it reads. */
    sellerNamed: true,
    /** Every request in arrival order, by host and path. */
    log: [] as string[],
    orders: new Map<string, { orderStatus: string; trackingNumbers: object[] }>(),
    messages: 0,
  };
  let uploaded: { sku: string; add: number; price: string }[] = [];
  /** An export as TCGplayer sends it: a declared length, and CRLF after every record. */
  function csv(rows: readonly Row[]) {
    const lines = [
      syntheticExportHeader.join(","),
      ...rows.map((item) => syntheticExportHeader.map((column) => item[column]).join(",")),
    ];
    const text = lines.map((line) => `${line}\r\n`).join("");
    return new Response(text, {
      headers: { "Content-Type": "text/csv", "Content-Length": String(Buffer.byteLength(text)) },
    });
  }
  const change = (item: Row, add: number, price: string) => {
    item["Total Quantity"] = String(Number(item["Total Quantity"]) + add);
    item["TCG Marketplace Price"] = price;
  };
  const pages: Record<string, (form: URLSearchParams) => Response> = {
    "GET /Admin/Pricing/DownloadStagedInventoryExportCSV": () => csv(inventory.staged),
    "GET /Admin/Pricing/DownloadMyExportCSV": () => csv(inventory.live),
    "POST /admin/pricing/initializeexportcsv": () => json({ StagedPricingUploadId: uploadId }),
    "POST /admin/pricing/uploadexportcsv": (form) => {
      for (let index = 0; form.has(`data[${index}][ProductConditionId]`); index += 1) {
        const cell = (name: string) => form.get(`data[${index}][${name}]`)!;
        uploaded.push({ sku: cell("ProductConditionId"), add: Number(cell("AddToQuantity")), price: cell("MyPrice") });
      }
      return json({
        Success: true,
        Messages: [],
        StagedPricingUploadId: uploadId,
        SuccessfulProductCount: uploaded.length,
        DecommissionedProductErrors: [],
      });
    },
    "POST /admin/pricing/finalizeexportcsv": () => {
      // One upload id is one upload: nothing carries over to the next.
      const rows = uploaded;
      uploaded = [];
      if (inventory.dropFinalize) throw Object.assign(new Error("connector-loop-dropped"), { code: "ECONNRESET" });
      for (const { sku, add, price } of rows) {
        let staged = inventory.staged.find((item) => item["TCGplayer Id"] === sku);
        if (!staged) {
          staged = { ...inventory.live.find((item) => item["TCGplayer Id"] === sku)! };
          inventory.staged.push(staged);
        }
        change(staged, add, price);
        staged["Add to Quantity"] = String(Number(staged["Add to Quantity"]) + add);
      }
      return json({ success: true });
    },
    "POST /admin/pricing/movetolive": (form) => {
      const moved = form.get("stagedPricingUploadId") === String(uploadId) ? inventory.staged : [];
      if (moved.length) inventory.staged = [];
      for (const staged of moved)
        change(
          inventory.live.find((item) => item["TCGplayer Id"] === staged["TCGplayer Id"])!,
          Number(staged["Add to Quantity"]),
          staged["TCG Marketplace Price"]!,
        );
      return json({
        Success: [],
        Warning: [],
        Error: [],
        Update: moved.map((item) => ({ ProductConditionId: Number(item["TCGplayer Id"]) })),
      });
    },
  };
  async function store(request: Request) {
    if (!state.signedIn)
      return new Response(null, { status: 302, headers: { Location: "https://store.tcgplayer.com/login" } });
    const page = pages[`${request.method} ${new URL(request.url).pathname}`];
    return page ? page(new URLSearchParams(await request.text())) : json({}, 404);
  }
  async function orders(request: Request) {
    if (!state.signedIn) return json({}, 401);
    const [, reference = "", action] = /^\/orders\/([^/]+)(?:\/(.+))?$/.exec(new URL(request.url).pathname) ?? [];
    const order = state.orders.get(reference);
    if (!order) return json({}, 404);
    if (action === undefined) return json(order);
    const sent = await request.text();
    order.trackingNumbers.push(
      action === "ship-no-tracking"
        ? { carrier: "Unknown", status: "No Tracking Number" }
        : (JSON.parse(sent) as object),
    );
    order.orderStatus = "Shipped - In Transit";
    return new Response(null, { status: 200 });
  }
  const hosts: Record<string, (request: Request) => Promise<Response>> = {
    "https://store.tcgplayer.com": store,
    "https://sp-api.tcgplayer.com": async () =>
      state.signedIn && state.sellerNamed ? json({ seller: { sellerKey } }) : json({}, 401),
    "https://order-management-api.tcgplayer.com": orders,
    "https://messages-api.tcgplayer.com": async () => {
      state.messages += 1;
      return json({});
    },
  };
  return {
    inventory,
    state,
    answer(request: Request) {
      const url = new URL(request.url);
      const host = hosts[url.origin];
      if (!host) throw new Error(`connector-loop-host-refused: ${url.origin}`);
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new Error("connector-loop-credential-sent-to-tcgplayer");
      state.log.push(`${request.method} ${url.host}${url.pathname}`);
      return host(request);
    },
  };
}

let loads = 0;
/** Loads one artifact into simulated Chrome, paired with the stand-in platform. */
export async function startConnectorLoop(artifact: string) {
  assertSyntheticEnvironment();
  const clock: Clock = installClock(Date.parse("2026-12-23T12:00:00.000Z"));
  const tcgplayer = standInTcgplayer();
  const platform = standInPlatform(() => tcgplayer.inventory.live);
  const errors: unknown[] = [];
  // Nothing here may open a socket, whatever it is for.
  const connect = vi.spyOn(Socket.prototype, "connect").mockImplementation(() => {
    throw new Error("connector-loop-socket-refused");
  });
  // Web Crypto works on its own threads, so the clock has to be told that it is busy.
  const ciphers = realCiphers.map(([name, cipher]) => {
    const run = cipher as (...input: unknown[]) => Promise<unknown>;
    return vi.spyOn(crypto.subtle, name as "digest").mockImplementation(async (...input: unknown[]) => {
      clock.activity.inFlight += 1;
      try {
        return (await run.apply(crypto.subtle, input)) as ArrayBuffer;
      } finally {
        clock.activity.inFlight -= 1;
        clock.activity.count += 1;
      }
    });
  });
  const fixture = chromeFixture();
  const indexedDB = new IDBFactory();
  Object.assign(fixture.chrome, { permissions: { contains: async () => true } });
  Object.assign(fixture.chrome.runtime, { getPlatformInfo: async () => ({}), getURL: (path: string) => path });
  fixture.chrome.identity.launchWebAuthFlow.mockImplementation(async ({ url }) => {
    const query = new URL(url).searchParams;
    platform.state.challenge = query.get("code_challenge") ?? "";
    return `${TCGPLAYER_CONNECTOR_REDIRECT_URI}?${new URLSearchParams({ code: tokens.code, state: query.get("state")! })}`;
  });
  vi.stubGlobal("chrome", fixture.chrome);
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("reportError", (error: unknown) => errors.push(error));
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    clock.activity.inFlight += 1;
    clock.activity.count += 1;
    try {
      request.signal.throwIfAborted();
      const url = new URL(request.url);
      let response: Response;
      try {
        response = await (url.origin === loopPlatformOrigin ? platform.answer(request) : tcgplayer.answer(request));
      } catch (error) {
        // Only a dropped connection is TCGplayer's; every other failure is this test's own refusal.
        if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") errors.push(error);
        throw new TypeError("fetch failed", { cause: error });
      }
      if (response.status >= 300 && response.status < 400 && request.redirect !== "manual")
        throw new TypeError("fetch failed");
      Object.defineProperty(response, "url", { value: request.url });
      return response;
    } finally {
      clock.activity.inFlight -= 1;
      clock.activity.count += 1;
    }
  });
  let titles = 0;
  let releasedAt: number | undefined;
  fixture.chrome.action.setTitle.mockImplementation(async () => {
    titles += 1;
  });
  clock.onReleased(() => {
    releasedAt = titles;
  });

  type Worker = {
    background: { boot(): Promise<{ state: string }>; status(): Promise<{ state: string }> };
    boot: Promise<unknown>;
  };
  let worker: Worker;
  async function settle<T>(promise: Promise<T>, label: string): Promise<T> {
    let done = false;
    const watched = promise.finally(() => {
      done = true;
    });
    watched.catch(() => {});
    await clock.until(() => done, label);
    return watched;
  }
  /** Starts the service worker: Chrome runs the script again over the same storage. */
  async function load() {
    for (const event of [
      fixture.chrome.runtime.onInstalled,
      fixture.chrome.runtime.onStartup,
      fixture.chrome.runtime.onMessageExternal,
      fixture.chrome.action.onClicked,
      fixture.chrome.alarms.onAlarm,
    ])
      event.listeners.length = 0;
    const source = Buffer.from(`${artifact}\n//# connector-loop-${++loads}`).toString("base64");
    worker = (await import(/* @vite-ignore */ `data:text/javascript;base64,${source}`)) as Worker;
    await settle(worker.boot, "boot");
  }
  const loop = {
    platform,
    tcgplayer,
    errors,
    alarms: fixture.alarmRows,
    status: () => settle(worker.background.status(), "status"),
    restart: load,
    /** Boots the running worker again, for a pass that no alarm starts. */
    boot: () => settle(worker.background.boot(), "boot"),
    /** The seller's click on the toolbar button, which pairs an unpaired extension. */
    async pair() {
      void fixture.click();
      await clock.until(
        () => (fixture.local.rows[profileKey] as { state?: string } | undefined)?.state === "paired-idle",
        "pair",
      );
      await loop.status();
    },
    /** One minute passes and Chrome fires the work alarm, if one is still set. */
    async wake(ms = 60_000): Promise<boolean> {
      await clock.pass(ms);
      if (!fixture.alarmRows.has(workAlarm)) return false;
      releasedAt = undefined;
      void fixture.alarm(workAlarm);
      await clock.until(() => releasedAt !== undefined && titles > releasedAt, "wake");
      await loop.status();
      return true;
    },
    /** Wakes until the queue is empty, or until four wakes in a row settle nothing. */
    async drain() {
      for (let idle = 0; platform.queue.length && idle < 4; ) {
        const before = platform.state.settled.length;
        if (!(await loop.wake())) return;
        idle = platform.state.settled.length === before ? idle + 1 : 0;
      }
    },
    /** Every record the extension keeps, as text: both storage areas and every IndexedDB store. */
    async retained() {
      const stores: Record<string, unknown> = {};
      for (const { name } of await indexedDB.databases()) {
        const db = await new Promise<IDBDatabase>((done, reject) => {
          const opening = indexedDB.open(name!);
          opening.onsuccess = () => done(opening.result);
          opening.onerror = () => reject(opening.error);
        });
        for (const store of db.objectStoreNames)
          stores[store] = await new Promise((done, reject) => {
            const reading = db.transaction(store).objectStore(store).getAll();
            reading.onsuccess = () => done(reading.result);
            reading.onerror = () => reject(reading.error);
          });
        db.close();
      }
      return {
        stores,
        credential: fixture.local.rows[credentialKey],
        text: JSON.stringify([fixture.local.rows, fixture.session.rows, stores]),
      };
    },
    async stop() {
      vi.useRealTimers();
      Object.assign(globalThis, realTimers);
      connect.mockRestore();
      for (const cipher of ciphers) cipher.mockRestore();
      vi.unstubAllGlobals();
    },
  };
  await load();
  return loop;
}
export type ConnectorLoop = Awaited<ReturnType<typeof startConnectorLoop>>;

/** The work of one ordinary day: a full export, a listing batch, two shipped orders and one new sale. */
export function queueOneOfEverything(loop: ConnectorLoop) {
  loop.tcgplayer.state.orders.set("SYNTHETIC-TRACKED", { orderStatus: "Ready to Ship", trackingNumbers: [] });
  loop.tcgplayer.state.orders.set("SYNTHETIC-LETTER", { orderStatus: "Ready to Ship", trackingNumbers: [] });
  loop.platform.add(
    work.liveExport(),
    work.listings([
      { sku: "101", quantity: 1, amountMinor: 100, kind: "publish" },
      { sku: "102", quantity: 4, amountMinor: 100, kind: "update" },
      { sku: "103", quantity: 2, amountMinor: 200, kind: "delist" },
    ]),
    work.tracking("SYNTHETIC-TRACKED"),
    work.letter("SYNTHETIC-LETTER"),
    work.canary(),
  );
}

const successes: readonly string[] = ["live-export-complete", "applied", "canary-posted"];
/** The kinds of work that were reported done, not merely reported. */
export function settledKinds(loop: ConnectorLoop): readonly LoopKind[] {
  return [
    ...new Set(
      loop.platform.state.settled
        .filter(({ outcomes }) => outcomes.every((outcome) => successes.includes(outcome)))
        .flatMap(({ kinds }) => kinds),
    ),
  ].sort();
}
