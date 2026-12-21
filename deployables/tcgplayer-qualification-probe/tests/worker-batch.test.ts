import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { stagedImportQualifiedReadPath } from "../src/channels";
import { tcgplayerStagedImportCandidateClassification } from "../src/channels";
import { decodeCaptureReceipt, qualificationFromCapture, type CaptureReceipt } from "../src/capture";

// These tests drive the built worker and its bundled product runtime against a loopback fake portal.
// Only chrome.* is stubbed. fetch is the real one, so every socket that is not loopback is refused below.

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
const FLOOR_MS = 60_000;
const CONFIRMATION = "RUN ONE BATCH";
const READ_ONLY_CONFIRMATION = "RUN READ ONLY";
const READ_ONLY_LATCH_KEY = "qualificationProbeReadOnly";
const identityHost = "https://sp-api.tcgplayer.com";
const identityPath = "/account/auth-detail?api-version=1.0";
const OPTIONS_PORT = "qualification-probe-options";
const LATCH_KEY = "qualificationProbeBatch";
const storeOrigin = "https://store.tcgplayer.com";
const paths = {
  initialize: "/admin/pricing/initializeexportcsv",
  upload: "/admin/pricing/uploadexportcsv",
  finalize: "/admin/pricing/finalizeexportcsv",
} as const;
type MutationHop = keyof typeof paths;
type Hop = "priorRead" | MutationHop | "finalRead";
const mutationHops = ["initialize", "upload", "finalize"] as const;
const hops: readonly Hop[] = ["priorRead", ...mutationHops, "finalRead"];
const classification = tcgplayerStagedImportCandidateClassification;

type Row = Readonly<Record<string, string>>;
const header = [
  "TCGplayer Id",
  "Product Line",
  "Set Name",
  "Product Name",
  "Title",
  "Number",
  "Rarity",
  "Condition",
  "TCG Market Price",
  "TCG Direct Low",
  "TCG Low Price With Shipping",
  "TCG Low Price",
  "Total Quantity",
  "Add to Quantity",
  "TCG Marketplace Price",
  "Photo URL",
];
const row = (id: string, name: string, quantity: string, price: string): Row => ({
  "TCGplayer Id": id,
  "Product Line": "Harness Line Quartz",
  "Set Name": `Harness Set ${name}`,
  "Product Name": `Harness Card ${name}`,
  Title: "",
  Number: `H-${id.slice(-3)}`,
  Rarity: "Harness Mythic",
  Condition: "Harness Near Mint Foil",
  "TCG Market Price": "7.7700",
  "TCG Direct Low": "",
  "TCG Low Price With Shipping": "6.6600",
  "TCG Low Price": "5.5500",
  "Total Quantity": quantity,
  "Add to Quantity": "0",
  "TCG Marketplace Price": price,
  "Photo URL": "",
});
const marked = ["8527463", "8527473"];
// The founder's baseline. The decoy is eligible and listed first: the two preferred rows are still the marked ones.
const baselineRows = [
  row("7000001", "Decoy", "9", "3.3300"),
  row("8527463", "Onyx", "4", "0.2000"),
  row("8527473", "Jasper", "6", "1.4900"),
  row("7000002", "Single", "1", "0.9900"),
];
const change = (rows: readonly Row[], id: string, columns: Row) =>
  rows.map((item) => (item["TCGplayer Id"] === id ? { ...item, ...columns } : item));
/** What the page-origin canary uploaded: both marked rows at quantity -1 and price +$0.01. */
const canaryRows: readonly Row[] = [
  { ...baselineRows[1]!, "Add to Quantity": "-1", "TCG Marketplace Price": "0.21" },
  { ...baselineRows[2]!, "Add to Quantity": "-1", "TCG Marketplace Price": "1.50" },
];
/** What Staged shows once that canary is in: the total includes the pending delta. */
const afterCanaryRows = change(
  change(baselineRows, "8527463", {
    "Total Quantity": "3",
    "Add to Quantity": "-1",
    "TCG Marketplace Price": "0.2100",
  }),
  "8527473",
  { "Total Quantity": "5", "Add to Quantity": "-1", "TCG Marketplace Price": "1.5000" },
);
/** The read-derived compensation: each marked row as R0 shows it, returned to the baseline. */
const compensationRows: readonly Row[] = [
  { ...afterCanaryRows[1]!, "Add to Quantity": "1", "TCG Marketplace Price": "0.20" },
  { ...afterCanaryRows[2]!, "Add to Quantity": "1", "TCG Marketplace Price": "1.49" },
];
const csv = (columns: readonly string[], rows: readonly Row[]) =>
  `${[columns.join(","), ...rows.map((item) => columns.map((column) => item[column] ?? "").join(","))].join("\r\n")}\r\n`;
const baselineCsv = csv(header, baselineRows);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const pageContinuation = "page-upload-77";
const canaryFileName = "canary-harness.csv";
/** Anything a seller row, an issued identifier or a file name would leave behind. */
const privateValues =
  /Harness|8527463|8527473|7000001|stg_QX7|founder-|page-upload|canary-harness|seller-key|TCGplayer__My|bearer-harness/;

type Reply = (res: ServerResponse, req: IncomingMessage) => void;
const json =
  (body: unknown, status = 200, contentType = "application/json; charset=utf-8"): Reply =>
  (res) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(text) });
    res.end(text);
  };
const text =
  (body: string, contentType: string): Reply =>
  (res) => {
    res.writeHead(200, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  };
/** The seller identity answer: a seller key, or no seller at all. */
const identityAnswer = (sellerKey: string | null, status = 200): Reply =>
  json(sellerKey === null ? { seller: null } : { seller: { sellerKey, displayName: "Harness Shop" } }, status);
const staged = (rows: readonly Row[], columns: readonly string[] = header) =>
  text(csv(columns, rows), "text/csv; charset=utf-8");
const redirect =
  (status: number, location: string): Reply =>
  (res) => {
    res.writeHead(status, { Location: location, "Content-Length": 0 });
    res.end();
  };
/** The request arrived whole, then the connection dies before any response byte. */
const lost: Reply = (_res, req) => {
  req.socket.destroy();
};
/** The request arrived whole and no response byte ever follows; the connection stays open. */
const hung: Reply = () => {};
/** The response starts and then stalls: headers and half a body, with the connection left open. */
const stalled =
  (contentType: string): Reply =>
  (res) => {
    res.writeHead(200, { "Content-Type": contentType, "Content-Length": 4096 });
    res.write(contentType === "application/json" ? '{"success":' : "TCGplayer Id,");
  };
/** Headers and half an acknowledgement arrive, then the connection resets. */
const resetMidBody: Reply = (res, req) => {
  res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 4096 });
  res.write('{"success":');
  setTimeout(() => req.socket.destroy(), 10);
};

type Seen = Readonly<{
  hop: Hop | "identity" | "other";
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  startedMono: number;
}>;
type Deadline = { ms: number; armed: boolean; fired: boolean; fire: () => void };
type Repeat = { ms: number; active: boolean; fire: () => unknown };
type ClockState = {
  mono: number;
  sleeps: number[];
  wakeEarlyOnceMs: number;
  duringSleep: null | (() => unknown);
  /** Every per-request deadline the worker armed, in order. */
  deadlines: Deadline[];
  /** Every repeating call the worker started, in order. */
  repeats: Repeat[];
  /** The time limit of the request in flight runs out. */
  expire: () => void;
};
const wallBase = Date.UTC(2026, 11, 20, 15, 0, 0);
const firstStart = 250_000;
const iso = (mono: number) => new Date(wallBase + mono).toISOString();
function fakeClock() {
  const state: ClockState = {
    mono: firstStart,
    sleeps: [],
    wakeEarlyOnceMs: 0,
    duringSleep: null,
    deadlines: [],
    repeats: [],
    expire: () => {
      const armed = state.deadlines.filter((deadline) => deadline.armed);
      if (armed.length !== 1) throw new Error(`expected one armed deadline, found ${armed.length}`);
      state.mono += armed[0]!.ms;
      armed[0]!.fired = true;
      armed[0]!.fire();
    },
  };
  const clock = {
    timer: (ms: number, fire: () => void) => {
      const deadline: Deadline = { ms, armed: true, fired: false, fire };
      state.deadlines.push(deadline);
      return () => {
        deadline.armed = false;
      };
    },
    repeat: (ms: number, fire: () => unknown) => {
      const repeat: Repeat = { ms, active: true, fire };
      state.repeats.push(repeat);
      return () => {
        repeat.active = false;
      };
    },
    wall: () => wallBase + state.mono,
    monotonic: () => state.mono,
    sleep: async (ms: number) => {
      state.sleeps.push(ms);
      state.mono += ms - Math.min(ms, state.wakeEarlyOnceMs);
      state.wakeEarlyOnceMs = 0;
      await state.duringSleep?.();
    },
  };
  return { state, clock };
}

type Continuation = Readonly<{ field: string; value: string | number }>;
type Storage = { data: Record<string, unknown>; failGet: boolean; failSet: boolean; failGetKeys?: readonly string[] };
type Options = Readonly<{
  header?: readonly string[];
  continuation?: Continuation;
  replies?: Partial<Record<Hop, Reply>>;
  latency?: Partial<Record<Hop, number>>;
  /** Runs while the hop's request is in flight, before the portal answers it. */
  during?: Partial<Record<Hop, () => unknown>>;
  /** What the page was answered, as the debugger saw it. null means the answer could not be read. */
  pageAcks?: Partial<Record<MutationHop, unknown>>;
  storage?: Storage;
  tabs?: readonly unknown[];
  /** The identity answers, one per identity read in order; the last one repeats. */
  identity?: readonly Reply[];
  /** Runs while an identity read is in flight, with its 1-based index. */
  duringIdentity?: (index: number) => unknown;
}>;
const defaultLatency: Readonly<Record<Hop, number>> = {
  priorRead: 1210,
  initialize: 340,
  upload: 2750,
  finalize: 480,
  finalRead: 1530,
};
const defaultContinuation: Continuation = { field: "StagedPricingUploadId", value: "stg_QX7-harness_42" };

async function startPortal(time: ClockState, options: Options) {
  const columns = options.header ?? header;
  const continuation = options.continuation ?? defaultContinuation;
  const latency = { ...defaultLatency, ...options.latency };
  const priorCsv = csv(columns, afterCanaryRows);
  const finalCsv = csv(columns, baselineRows);
  const replies: Record<Hop, Reply> = {
    priorRead: text(priorCsv, "text/csv; charset=utf-8"),
    initialize: json({ [continuation.field]: continuation.value }),
    upload: json({ Success: true, Messages: [] }),
    finalize: json({ success: true }),
    finalRead: text(finalCsv, "text/csv; charset=utf-8"),
    ...options.replies,
  };
  const seen: Seen[] = [];
  const identity = options.identity ?? [identityAnswer("seller-key-harness-A")];
  let identityReads = 0;
  const hopFor = (method: string, path: string): Hop | "identity" | "other" => {
    if (method === "GET" && path === identityPath) return "identity";
    if (method === "GET" && path === stagedImportQualifiedReadPath)
      return seen.some((item) => item.hop === "finalize") ? "finalRead" : "priorRead";
    if (method === "POST") return mutationHops.find((hop) => paths[hop] === path) ?? "other";
    return "other";
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => void answer());
    async function answer() {
      const method = req.method ?? "";
      const path = req.url ?? "";
      const hop = hopFor(method, path);
      seen.push({
        hop,
        method,
        path,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        startedMono: time.mono,
      });
      if (hop === "other") return text("followed", "text/plain")(res, req);
      if (hop === "identity") {
        time.mono += 150;
        identityReads += 1;
        await options.duringIdentity?.(identityReads);
        return identity[Math.min(identityReads, identity.length) - 1]!(res, req);
      }
      // The portal's processing time is the only thing that moves the worker clock during a hop.
      time.mono += latency[hop];
      await options.during?.[hop]?.();
      replies[hop](res, req);
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    seen,
    priorCsv,
    finalCsv,
    hops: () => seen.map((item) => item.hop),
    of: (hop: Hop | "identity") => seen.filter((item) => item.hop === hop),
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

type Listener = (...args: unknown[]) => unknown;
/** A worker or batch reply as these assertions read it; the worker sends plain JSON. */
type WorkerReply = Readonly<{
  state: string;
  batch: string;
  stop: unknown;
  receipt: CaptureReceipt;
  [field: string]: unknown;
}>;
function chromeStub(storage: Storage, tabs: readonly unknown[]) {
  const listeners = {
    message: [] as Listener[],
    event: [] as Listener[],
    detach: [] as Listener[],
    connect: [] as Listener[],
    action: [] as Listener[],
  };
  const touched = new Set<string>();
  const pageBodies = new Map<string, string>();
  let optionsPagesOpened = 0;
  let platformInfoCalls = 0;
  let attachCalls = 0;
  const apis: Record<string, unknown> = {
    debugger: {
      onEvent: { addListener: (listener: Listener) => listeners.event.push(listener) },
      onDetach: { addListener: (listener: Listener) => listeners.detach.push(listener) },
      attach: async () => {
        attachCalls += 1;
      },
      detach: async () => {},
      sendCommand: async (_target: unknown, method: string, params: { requestId: string }) => {
        if (method !== "Network.getResponseBody") return {};
        const body = pageBodies.get(params.requestId);
        if (body === undefined) throw new Error("No resource with given identifier found");
        return { body, base64Encoded: false };
      },
    },
    tabs: { query: async () => tabs },
    action: { onClicked: { addListener: (listener: Listener) => listeners.action.push(listener) } },
    storage: {
      local: {
        get: async (key: string) => {
          if (storage.failGet || storage.failGetKeys?.includes(key)) throw new Error("storage read failed for Harness");
          return key in storage.data ? { [key]: structuredClone(storage.data[key]) } : {};
        },
        set: async (items: Record<string, unknown>) => {
          if (storage.failSet) throw new Error("storage write failed for Harness");
          Object.assign(storage.data, structuredClone(items));
        },
      },
    },
    runtime: {
      onMessage: { addListener: (listener: Listener) => listeners.message.push(listener) },
      onConnect: { addListener: (listener: Listener) => listeners.connect.push(listener) },
      openOptionsPage: () => {
        optionsPagesOpened += 1;
      },
      getPlatformInfo: async () => {
        platformInfoCalls += 1;
        return { os: "win", arch: "x86-64" };
      },
    },
  };
  // Any chrome API beyond these namespaces throws, so the worker cannot quietly reach another one.
  const chrome = new Proxy(apis, {
    get(target, key) {
      if (typeof key !== "string" || !(key in target)) throw new Error(`unstubbed-chrome-api:${String(key)}`);
      touched.add(key);
      return target[key];
    },
  });
  return {
    chrome,
    listeners,
    touched,
    pageBodies,
    optionsPagesOpened: () => optionsPagesOpened,
    platformInfoCalls: () => platformInfoCalls,
    attachCalls: () => attachCalls,
  };
}

const globals = globalThis as unknown as Record<string, unknown>;
let scratch = "";
let buildDir = "";
let instances = 0;
type Product = typeof import("../src/product-runtime");
let product: Product;
async function workerCopy() {
  const dir = join(scratch, `worker-${++instances}`);
  await mkdir(dir);
  for (const file of ["worker.js", "product-runtime.js"]) await cp(join(buildDir, file), join(dir, file));
  return pathToFileURL(join(dir, "worker.js")).href;
}

type CanaryOptions = Readonly<{
  rows?: readonly Row[];
  only?: readonly MutationHop[];
  acks?: Partial<Record<MutationHop, unknown>>;
  contentType?: string;
  edit?: (hop: MutationHop, form: URLSearchParams) => unknown;
}>;
async function loadWorker(
  origin: string,
  clock: ReturnType<typeof fakeClock>["clock"],
  storage: Storage,
  options: Options,
) {
  const stub = chromeStub(storage, options.tabs ?? [{ id: 7, url: `${storeOrigin}/admin/pricing` }]);
  globals.chrome = stub.chrome;
  globals.__qualificationProbeHarness = { origin, clock };
  try {
    await import(/* @vite-ignore */ await workerCopy());
  } finally {
    delete globals.__qualificationProbeHarness;
  }
  const send = (type: string) =>
    new Promise<WorkerReply>((done, fail) => {
      const kept = stub.listeners.message[0]!({ type }, {}, done);
      if (kept !== true) fail(new Error("message-channel-not-kept-open"));
    });
  /** The options page's long-lived port, as the worker sees it. */
  const connect = (name = OPTIONS_PORT) => {
    const toWorker: Listener[] = [];
    const onClose: Listener[] = [];
    const other: unknown[] = [];
    const results: WorkerReply[] = [];
    const waiting: ((value: WorkerReply) => void)[] = [];
    let open = true;
    const port = {
      name,
      onMessage: { addListener: (listener: Listener) => toWorker.push(listener) },
      onDisconnect: { addListener: (listener: Listener) => onClose.push(listener) },
      postMessage: (message: { type?: string; result: WorkerReply }) => {
        if (!open) throw new Error("Attempting to use a disconnected port object");
        if (message?.type !== "batch-result" && message?.type !== "read-only-result") return void other.push(message);
        const next = waiting.shift();
        if (next) next(message.result);
        else results.push(message.result);
      },
      disconnect: () => {
        open = false;
      },
    };
    stub.listeners.connect[0]!(port);
    return {
      isOpen: () => open,
      other,
      send: (message: unknown) => toWorker.forEach((listener) => listener(message, port)),
      result: () =>
        new Promise<WorkerReply>((done) => {
          const next = results.shift();
          if (next) done(next);
          else waiting.push(done);
        }),
      close: () => {
        open = false;
        onClose.forEach((listener) => listener(port));
      },
    };
  };
  /** The options page's Run control: the typed phrase and the private baseline over an open port. */
  const runBatch = (overrides: Record<string, unknown> = {}, port = connect()) => {
    port.send({ type: "run-batch", confirmation: CONFIRMATION, baseline: baselineCsv, ...overrides });
    return port.result();
  };
  /** The options page's read-only control: its own phrase and a fresh page export over an open port. */
  const runReadOnly = (overrides: Record<string, unknown> = {}, port = connect()) => {
    port.send({ type: "run-read-only", confirmation: READ_ONLY_CONFIRMATION, baseline: baselineCsv, ...overrides });
    return port.result();
  };
  let imports = 0;
  const event = (method: string, params: unknown) => stub.listeners.event[0]!({ tabId: 7 }, method, params);
  /** The founder's own page import of the canary, seen through the debugger with its three answers. */
  const pageOriginCanary = (canary: CanaryOptions = {}) => {
    const bodies = product.buildTcgplayerStagedImportEnvelope({
      classification: product.founderClassification,
      composedRows: canary.rows ?? canaryRows,
      continuation: { stagedPricingUploadId: pageContinuation, batchFileName: canaryFileName },
    });
    const acks: Record<MutationHop, unknown> = {
      initialize: { [(options.continuation ?? defaultContinuation).field]: pageContinuation },
      upload: { Success: true, Messages: [] },
      finalize: { success: true },
      ...options.pageAcks,
      ...canary.acks,
    };
    imports += 1;
    for (const hop of canary.only ?? mutationHops) {
      const form = new URLSearchParams(bodies[hop]);
      canary.edit?.(hop, form);
      const requestId = `page-${imports}-${hop}`;
      event("Network.requestWillBeSent", {
        requestId,
        timestamp: 1,
        request: {
          url: `${storeOrigin}${paths[hop]}`,
          headers: { "Content-Type": canary.contentType ?? "application/x-www-form-urlencoded; charset=UTF-8" },
          postData: form.toString(),
        },
      });
      if (acks[hop] !== null) stub.pageBodies.set(requestId, JSON.stringify(acks[hop]));
      event("Network.responseReceived", { requestId, response: { status: 200, mimeType: "application/json" } });
      event("Network.loadingFinished", { requestId, timestamp: 2, encodedDataLength: 64 });
    }
  };
  return {
    send,
    connect,
    runBatch,
    runReadOnly,
    pageOriginCanary,
    detach: () => stub.listeners.detach[0]!({ tabId: 7 }, "target_closed"),
    clickAction: () => stub.listeners.action[0]!({}),
    optionsPagesOpened: stub.optionsPagesOpened,
    platformInfoCalls: stub.platformInfoCalls,
    attachCalls: stub.attachCalls,
    touched: stub.touched,
  };
}

const closers: (() => Promise<void>)[] = [];
async function scenario(options: Options = {}) {
  const time = fakeClock();
  const portal = await startPortal(time.state, options);
  closers.push(portal.close);
  const storage = options.storage ?? { data: {}, failGet: false, failSet: false };
  const load = () => loadWorker(portal.origin, time.clock, storage, options);
  return { time: time.state, portal, storage, worker: await load(), reload: load };
}
/** Attached, with the page-origin canary already observed: the state the batch is armed in. */
async function armed(options: Options = {}) {
  const s = await scenario(options);
  expect(await s.worker.send("start")).toEqual({ state: "capturing", tabId: 7 });
  s.worker.pageOriginCanary();
  return s;
}
const settle = () => new Promise((done) => setTimeout(done, 40));
type Scenario = Awaited<ReturnType<typeof scenario>>;
type Stop = Readonly<{
  reason: string;
  lastHop: Hop | null;
  outcome: "refused" | "outcome-unknown";
  mutationSent: "yes" | "no";
}>;
/**
 * The batch stopped with this closed record, sent exactly these hops and recorded the answered ones. The
 * latch holds in this worker and in a fresh one on the same extension storage, and nothing is sent again.
 */
async function expectLatchedStop(
  s: Scenario,
  result: unknown,
  stop: Stop,
  sent: readonly Hop[],
  recorded: readonly Hop[] = sent,
) {
  const record = { state: "stopped", ...stop, stop: "latched" };
  expect(result).toEqual(record);
  expect(s.portal.hops()).toEqual(sent);
  expect(s.time.repeats.every((repeat) => !repeat.active)).toBe(true);
  expect(await s.worker.runBatch()).toEqual(record);
  expect(await s.worker.send("status")).toMatchObject({ batch: "stopped", stop: record });
  const receipt = (await s.worker.send("receipt")).receipt;
  expect(receipt.hops.map((hop: { hop: Hop }) => hop.hop)).toEqual(recorded);
  expect(s.storage.data).toEqual({ [LATCH_KEY]: { state: "stopped", record } });
  const fresh = await s.reload();
  await fresh.send("start");
  fresh.pageOriginCanary();
  expect(await fresh.runBatch()).toEqual(record);
  await settle();
  expect(s.portal.hops()).toEqual(sent);
  expect(JSON.stringify([result, receipt, s.storage.data])).not.toMatch(privateValues);
}
/**
 * A stop before any mutation was sent: the closed record says retryable, and neither this worker nor a fresh
 * one on the same extension storage is latched. The batch is idle and may be run again.
 */
async function expectRetryableStop(
  s: Scenario,
  result: unknown,
  stop: Stop,
  sent: readonly Hop[],
  recorded: readonly Hop[] = sent,
) {
  expect(stop).toMatchObject({ outcome: "refused", mutationSent: "no" });
  const record = { state: "stopped", ...stop, stop: "retryable" };
  expect(result).toEqual(record);
  expect(s.portal.hops()).toEqual(sent);
  expect(s.time.repeats.every((repeat) => !repeat.active)).toBe(true);
  expect(await s.worker.send("status")).toMatchObject({ batch: "idle", stop: record });
  const receipt = (await s.worker.send("receipt")).receipt;
  expect(receipt.hops.map((hop: { hop: Hop }) => hop.hop)).toEqual(recorded);
  expect(s.storage.data).toEqual({ [LATCH_KEY]: { state: "stopped", record } });
  const fresh = await s.reload();
  expect(await fresh.send("status")).toMatchObject({ batch: "idle", stop: record });
  await settle();
  expect(s.portal.hops()).toEqual(sent);
  expect(JSON.stringify([result, receipt, s.storage.data])).not.toMatch(privateValues);
}
/** A stop at the prior read is retryable; a stop at any later hop latches exactly as before. */
const expectStop = (s: Scenario, result: unknown, stop: Stop, sent: readonly Hop[], recorded: readonly Hop[] = sent) =>
  stop.lastHop === "priorRead"
    ? expectRetryableStop(s, result, stop, sent, recorded)
    : expectLatchedStop(s, result, stop, sent, recorded);
/** A refusal before any worker request: nothing was sent, nothing latched and nothing was stored. */
async function expectUnsentRefusal(s: Scenario, result: unknown, refusal: Record<string, unknown>) {
  expect(result).toEqual({ state: "stopped", ...refusal });
  await settle();
  expect(s.portal.seen).toEqual([]);
  expect(s.storage.data).toEqual({});
  expect(s.time.repeats).toEqual([]);
  expect(await s.worker.send("status")).toMatchObject({ batch: "idle", hops: 0 });
  expect(JSON.stringify(result)).not.toMatch(privateValues);
}
const through = (hop: Hop) => hops.slice(0, hops.indexOf(hop) + 1);
const before = (hop: Hop) => hops.slice(0, hops.indexOf(hop));
const afterMutation = (hop: Hop): Pick<Stop, "outcome" | "mutationSent"> =>
  hop === "priorRead"
    ? { outcome: "refused", mutationSent: "no" }
    : { outcome: "outcome-unknown", mutationSent: "yes" };
function leaves(value: unknown, out: unknown[] = []): unknown[] {
  if (value !== null && typeof value === "object") for (const item of Object.values(value)) leaves(item, out);
  else out.push(value);
  return out;
}

const realConnect = net.Socket.prototype.connect;
beforeAll(async () => {
  const loopback = new Set(["127.0.0.1", "localhost", "::1"]);
  net.Socket.prototype.connect = function guarded(this: net.Socket, ...args: unknown[]) {
    const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = first && typeof first === "object" ? (first as { path?: unknown; host?: string }) : null;
    const host =
      typeof first === "number"
        ? typeof args[1] === "string"
          ? args[1]
          : "localhost"
        : options && typeof options.path !== "string"
          ? (options.host ?? "localhost")
          : "localhost";
    if (!loopback.has(host)) throw new Error("non-loopback-socket-refused");
    return (realConnect as Listener).apply(this, args) as net.Socket;
  } as typeof net.Socket.prototype.connect;
  scratch = await mkdtemp(join(tmpdir(), "probe-worker-"));
  buildDir = join(scratch, "build");
  await run(process.execPath, ["build.mjs", buildDir], { cwd: packageRoot });
  product = await import(/* @vite-ignore */ pathToFileURL(join(buildDir, "product-runtime.js")).href);
}, 120_000);
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  delete globals.chrome;
});
afterAll(async () => {
  net.Socket.prototype.connect = realConnect;
  if (scratch.startsWith(tmpdir())) await rm(scratch, { recursive: true, force: true });
});

describe("worker-origin run-batch against a loopback portal", () => {
  it("refuses every socket that is not loopback while these tests run", async () => {
    for (const url of ["http://192.0.2.1:8080/", "https://192.0.2.1/"]) {
      const error = await fetch(url).then(
        () => null,
        (cause: unknown) => cause,
      );
      expect(String((error as { cause?: unknown } | null)?.cause)).toContain("non-loopback-socket-refused");
    }
  });

  it("ships a module service worker that imports the product runtime statically and admits only loopback harnesses", async () => {
    const source = await readFile(join(buildDir, "worker.js"), "utf8");
    const manifest = JSON.parse(await readFile(join(buildDir, "manifest.json"), "utf8"));
    expect(manifest.background).toEqual({ service_worker: "worker.js", type: "module" });
    // An extension service worker cannot call import(); the bundle has to be a static import.
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).toMatch(/^import \* as product from "\.\/product-runtime\.js";$/m);
    const stub = chromeStub({ data: {}, failGet: false, failSet: false }, []);
    globals.chrome = stub.chrome;
    globals.__qualificationProbeHarness = { origin: "http://192.0.2.1:8080", clock: fakeClock().clock };
    try {
      await expect(import(/* @vite-ignore */ await workerCopy())).rejects.toThrow("harness-origin-refused");
    } finally {
      delete globals.__qualificationProbeHarness;
    }
    expect(stub.listeners.message).toHaveLength(0);
  });

  it("ships an options page that opens in a tab, with the latch permission and the worker's own phrase and port", async () => {
    const manifest = JSON.parse(await readFile(join(buildDir, "manifest.json"), "utf8"));
    expect(manifest.permissions).toEqual(["debugger", "tabs", "storage"]);
    expect(manifest.host_permissions).toEqual([`${storeOrigin}/*`, `${identityHost}/*`]);
    // A popup closes when it loses focus and would drop the port mid-batch, so the action opens the options tab.
    expect(manifest.action).toEqual({ default_title: "Qualification probe" });
    expect(manifest.options_page).toBe("options.html");
    const worker = await readFile(join(buildDir, "worker.js"), "utf8");
    const page = await readFile(join(buildDir, "options.js"), "utf8");
    const html = (await readFile(join(buildDir, "options.html"), "utf8")).replace(/\s+/g, " ");
    for (const literal of [`"${CONFIRMATION}"`, `"${READ_ONLY_CONFIRMATION}"`, `"${OPTIONS_PORT}"`]) {
      expect(worker).toContain(literal);
      expect(page).toContain(literal);
    }
    expect(html).toContain(`Type ${CONFIRMATION} to confirm`);
    expect(html).toContain(`Type ${READ_ONLY_CONFIRMATION} to confirm`);
    expect(html).toContain("It never writes, so any stop can be run again from this page");
    // The identity read is the seller connector's own, on the one identity host the manifest grants.
    expect(worker).toContain(`const IDENTITY_HOST = "${identityHost}";`);
    expect(worker).toContain(`const IDENTITY_PATH = "${identityPath}";`);
    // The page says which stops may be run again, as the worker's stop records do.
    expect(html).toContain("A Staged read may take up to three minutes.");
    expect(html).toContain(
      "A stop at or before the first Staged read has sent nothing and can be run again from this page; any later stop is final",
    );
    // The Run control stays disabled until a baseline is chosen and the exact phrase is typed.
    expect(page.replace(/\s+/g, " ")).toContain(
      "run.disabled = !(port && baseline.files?.length === 1 && confirmation.value === CONFIRMATION);",
    );
    const s = await scenario();
    s.worker.clickAction();
    expect(s.worker.optionsPagesOpened()).toBe(1);
  });

  it("starts every worker request, mutations included, at least the 60 s floor after the previous start", async () => {
    const s = await armed();
    const result = await s.worker.runBatch();
    expect(result.state).toBe("batch-complete");
    expect(s.portal.hops()).toEqual(hops);
    const starts = s.portal.seen.map((item) => item.startedMono);
    expect(starts).toEqual([0, 1, 2, 3, 4].map((index) => firstStart + index * FLOOR_MS));
    for (const hop of ["upload", "finalize"] as const) {
      const previous = s.portal.of(mutationHops[mutationHops.indexOf(hop) - 1]!)[0]!;
      expect(s.portal.of(hop)[0]!.startedMono - previous.startedMono).toBeGreaterThanOrEqual(FLOOR_MS);
    }
    // Every request ran under its own time limit, a read's or an acknowledgement's, and none ran out.
    expect(s.time.deadlines).toEqual(
      [180_000, 20_000, 20_000, 20_000, 180_000].map((ms) => ({
        ms,
        armed: false,
        fired: false,
        fire: expect.any(Function),
      })),
    );
    // Each wait is the floor less the time the previous hop already took.
    expect(s.time.sleeps).toEqual(
      (["priorRead", "initialize", "upload", "finalize"] as const).map((hop) => FLOOR_MS - defaultLatency[hop]),
    );
  });

  it("keeps the floor when a timer wakes early and adds no wait after a hop that outlasts it", async () => {
    const s = await armed({ latency: { upload: 75_000 } });
    s.time.wakeEarlyOnceMs = 7;
    const result = await s.worker.runBatch();
    expect(result.state).toBe("batch-complete");
    const starts = s.portal.seen.map((item) => item.startedMono);
    const gaps = starts.slice(1).map((start, index) => start - starts[index]!);
    expect(gaps).toEqual([FLOOR_MS, FLOOR_MS, 75_000, FLOOR_MS]);
    // The early wake is topped up by a second 7 ms wait; the slow upload needs no wait at all.
    expect(s.time.sleeps).toEqual([FLOOR_MS - 1210, 7, FLOOR_MS - 340, FLOOR_MS - 480]);
  });

  it.each([
    ["priorRead", 302],
    ["initialize", 307],
    ["upload", 308],
    ["finalize", 303],
    ["finalRead", 301],
  ] as const)("refuses a redirect from %s (%i), never follows it and sends nothing after it", async (hop, status) => {
    const s = await armed({ replies: { [hop]: redirect(status, "/followed") } });
    const result = await s.worker.runBatch();
    await expectStop(
      s,
      result,
      { reason: `${hop}-transport-failed`, lastHop: hop, ...afterMutation(hop) },
      through(hop),
      before(hop),
    );
    expect(s.portal.seen.some((item) => item.path === "/followed")).toBe(false);
  });

  it.each([
    ["priorRead", 304, "readback-refused"],
    ["upload", 300, "upload-refused"],
    ["finalRead", 305, "final-read-refused"],
  ] as const)("refuses a %s answer of %i, which fetch does not treat as a redirect", async (hop, status, reason) => {
    const bare: Reply = (res) => {
      res.writeHead(status, { "Content-Length": 0 });
      res.end();
    };
    const s = await armed({ replies: { [hop]: bare } });
    const result = await s.worker.runBatch();
    await expectStop(s, result, { reason, lastHop: hop, ...afterMutation(hop) }, through(hop));
  });

  it.each([
    ["initialize", "a body that is not JSON", text("<html>Harness sign-in</html>", "text/html"), "ack-json-refused"],
    ["initialize", "a JSON array", json([{ StagedPricingUploadId: "stg_QX7" }]), "ack-top-level-refused"],
    ["initialize", "no continuation", json({ Success: true }), "continuation-not-unique"],
    ["initialize", "two continuations", json({ StagedPricingUploadId: "a1", Other: "b2" }), "continuation-not-unique"],
    ["initialize", "an open value", json({ StagedPricingUploadId: "a1", Detail: { code: 1 } }), "ack-shape-refused"],
    ["initialize", "a 500 status", json({ StagedPricingUploadId: "a1" }, 500), "initialize-refused"],
    ["upload", "a body that is not JSON", text("Harness upload failed", "text/plain"), "ack-json-refused"],
    [
      "upload",
      "free text under an unreserved key",
      json({ Success: true, Messages: [], Note: "Harness note" }),
      "ack-string-refused",
    ],
    // The upload may return the staged upload identifier, but only the one initialize issued.
    [
      "upload",
      "an identifier other than the one initialize issued",
      json({ Success: true, Messages: [], StagedPricingUploadId: 4821907, SuccessfulProductCount: 2 }),
      "ack-echo-refused",
    ],
    ["upload", "a 202 status", json({ Success: true, Messages: [] }, 202), "upload-refused"],
    ["finalize", "a JSON string", json('"ok"'), "ack-top-level-refused"],
    ["finalize", "a nested detail", json({ success: true, detail: {} }), "ack-shape-refused"],
    ["finalize", "a negative count", json({ success: true, count: -1 }), "ack-shape-refused"],
    ["finalize", "a 500 status", json({ success: true }, 500), "finalize-refused"],
  ] as const)("latches STOP when %s acknowledges with %s", async (hop, _label, reply, reason) => {
    const s = await armed({ replies: { [hop]: reply } });
    const result = await s.worker.runBatch();
    await expectLatchedStop(
      s,
      result,
      { reason, lastHop: hop, outcome: "outcome-unknown", mutationSent: "yes" },
      through(hop),
    );
    expect(s.portal.of(hop)).toHaveLength(1);
  });

  it.each([
    [
      "initialize",
      "a false success flag beside an identifier",
      { StagedPricingUploadId: "a1", Success: false },
      "success",
    ],
    // Without the explicit check this text would have been taken for the continuation.
    ["initialize", "a message in place of an identifier", { Messages: "Harness refused" }, "messages"],
    ["upload", "a false success flag and no messages", { Success: false, Messages: [] }, "success"],
    ["upload", "a listed message under a true success flag", { Success: true, Messages: ["Harness row"] }, "messages"],
    ["upload", "a message string", { Success: true, Messages: "Harness refused" }, "messages"],
    ["upload", "a null success flag", { Success: null, Messages: [] }, "success"],
    ["finalize", "a success flag written as text", { success: "true" }, "success"],
    ["finalize", "a listed error", { success: true, errors: ["Harness finalize refused"] }, "messages"],
    ["finalize", "an error string", { success: true, Error: "Harness finalize refused" }, "messages"],
  ] as const)("latches STOP when %s reports failure with %s, even with status 200", async (hop, _label, body, kind) => {
    // The page's answers were not captured here, so only the explicit check can refuse these.
    const s = await armed({
      replies: { [hop]: json(body) },
      pageAcks: { initialize: null, upload: null, finalize: null },
    });
    const result = await s.worker.runBatch();
    await expectLatchedStop(
      s,
      result,
      { reason: `ack-${kind}-refused`, lastHop: hop, outcome: "outcome-unknown", mutationSent: "yes" },
      through(hop),
    );
  });

  it.each([
    [
      "initialize",
      "a success flag the page never saw",
      { replies: { initialize: json({ StagedPricingUploadId: "a1", Success: true }) } },
    ],
    [
      "upload",
      "a member the page's answer lacked",
      { replies: { upload: json({ Success: true, Messages: [], Warning: null }) } },
    ],
    [
      "upload",
      "fewer members than the page's answer",
      { pageAcks: { upload: { Success: true, Messages: [], Warning: null } } },
    ],
    ["finalize", "a count the page never saw", { replies: { finalize: json({ success: true, count: 2 }) } }],
    [
      "finalize",
      "another literal under the same key",
      {
        replies: { finalize: json({ success: true, done: false }) },
        pageAcks: { finalize: { success: true, done: true } },
      },
    ],
    [
      "finalize",
      "an empty list where the page saw an empty string",
      {
        replies: { finalize: json({ success: true, detail: [] }) },
        pageAcks: { finalize: { success: true, detail: "" } },
      },
    ],
  ] as const)("latches STOP when the worker's %s answer has %s", async (hop, _label, options) => {
    const s = await armed(options as Options);
    const result = await s.worker.runBatch();
    await expectLatchedStop(
      s,
      result,
      { reason: "ack-page-shape-mismatch", lastHop: hop, outcome: "outcome-unknown", mutationSent: "yes" },
      through(hop),
    );
    // The refused answer's closed shape is still recorded: it is what the worker observed.
    const recorded = (await s.worker.send("receipt")).receipt.hops.at(-1);
    expect(recorded?.shape?.kind).toBe("top-level");
  });

  it("accepts an upload that returns the issued identifier and a count when the page was answered the same way", async () => {
    const answer = (identifier: string | number, count: number) => ({
      Success: true,
      Messages: [],
      StagedPricingUploadId: identifier,
      SuccessfulProductCount: count,
    });
    const s = await armed({
      replies: { upload: json(answer(String(defaultContinuation.value), 2)) },
      // Counts are compared by class, so the page's own count need not equal the worker's.
      pageAcks: { upload: answer(pageContinuation, 5) },
    });
    const result = await s.worker.runBatch();
    expect(result).toMatchObject({
      state: "batch-complete",
      restored: "yes",
      pageAcknowledgements: { initialize: "matched", upload: "matched", finalize: "matched" },
    });
    const fields = [
      { key: "Success", value: { kind: "literal", value: true } },
      { key: "Messages", value: { kind: "empty-array" } },
      { key: "StagedPricingUploadId", value: { kind: "opaque-id" } },
      { key: "SuccessfulProductCount", value: { kind: "non-negative-integer" } },
    ];
    expect(result.receipt.hops[2].shape).toEqual({ kind: "top-level", fields });
    expect(decodeCaptureReceipt(result.receipt)).toEqual(result.receipt);
    expect(qualificationFromCapture(result.receipt, "2026-12-20T16:00:00.000Z").acknowledgement.upload.fields).toEqual(
      fields,
    );
    expect(JSON.stringify(result)).not.toMatch(privateValues);
  });

  it("runs on the explicit checks alone when the page's answers could not be read, and says so", async () => {
    const s = await armed({ pageAcks: { initialize: null, upload: null, finalize: null } });
    const result = await s.worker.runBatch();
    expect(result).toMatchObject({
      state: "batch-complete",
      pageAcknowledgements: { initialize: "not-captured", upload: "not-captured", finalize: "not-captured" },
    });
    expect(s.portal.hops()).toEqual(hops);
  });

  it.each([
    ["initialize", "is lost", lost],
    ["upload", "is lost", lost],
    ["upload", "resets mid-body", resetMidBody],
    ["finalize", "is lost", lost],
    ["finalize", "resets mid-body", resetMidBody],
  ] as const)(
    "reports outcome-unknown with mutationSent=yes when the %s response %s, and never retries",
    async (hop, _label, reply) => {
      const s = await armed({ replies: { [hop]: reply } });
      const result = await s.worker.runBatch();
      await expectLatchedStop(
        s,
        result,
        { reason: `${hop}-transport-failed`, lastHop: hop, outcome: "outcome-unknown", mutationSent: "yes" },
        through(hop),
        before(hop),
      );
      expect(s.portal.of(hop)).toHaveLength(1);
    },
  );

  it.each([
    [{ field: "StagedPricingUploadId", value: "stg_QX7-harness_42" }, "url-safe-token"],
    [{ field: "uploadReference", value: "3f2c9a51-7d4e-4b0a-9c1d-5e6f7a8b9c0d" }, "uuid"],
    [{ field: "BatchId", value: "4821907" }, "positive-integer"],
    [{ field: "StagedPricingUploadId", value: 4821907 }, "positive-integer"],
  ] as const)(
    "records R0's header, the initialize continuation %j as %s, the keys it sent and worker-clock timings",
    async (continuation, type) => {
      const columns = [...header, "Staged Extra Column"];
      const s = await armed({ header: columns, continuation });
      const result = await s.worker.runBatch({ baseline: csv(columns, baselineRows) });
      expect(result.state).toBe("batch-complete");
      const receipt = result.receipt;
      expect((await s.worker.send("receipt")).receipt).toEqual(receipt);

      expect(receipt.readbackHeader).toEqual(columns);
      expect(receipt.continuation).toEqual({ field: continuation.field, type });
      // The continuation the portal issued is what upload and finalize carry.
      for (const hop of ["upload", "finalize"] as const)
        expect(new URLSearchParams(s.portal.of(hop)[0]!.body).get("stagedPricingUploadId")).toBe(
          String(continuation.value),
        );

      expect(receipt.capturedAt).toBe(iso(firstStart));
      // The worker read nothing that names the portal's build, and says so instead of naming one.
      expect(receipt.providerBuild).toBeNull();
      expect(receipt.hops.map((hop: { hop: Hop }) => hop.hop)).toEqual(hops);
      for (const [index, hop] of hops.entries()) {
        const start = firstStart + index * FLOOR_MS;
        expect(receipt.hops[index]).toMatchObject({
          // Key names only: what the worker sent, never a value.
          fields: hop.endsWith("Read") ? [] : classification[hop as MutationHop].map((field) => field.key),
          durationMs: defaultLatency[hop],
          startedAt: iso(start),
          completedAt: iso(start + defaultLatency[hop]),
          status: 200,
          contentType: hop.endsWith("Read") ? "text/csv" : "application/json",
        });
      }
      expect(receipt.readbackDigest).toEqual({
        priorRead: sha256(s.portal.priorCsv),
        finalRead: sha256(s.portal.finalCsv),
      });
      expect(receipt.hops[0].byteSize).toBe(Buffer.byteLength(s.portal.priorCsv));
      expect(receipt.hops[1].shape).toEqual({
        kind: "top-level",
        fields: [{ key: continuation.field, value: { kind: "continuation" } }],
      });

      // The closed decoder and the qualification converter both accept what the batch recorded.
      expect(decodeCaptureReceipt(receipt)).toEqual(receipt);
      const qualification = qualificationFromCapture(receipt, "2026-12-20T16:00:00.000Z");
      expect(qualification.continuation).toEqual({ kind: "json-field", field: continuation.field, type });
      expect(qualification.providerBuild).toBe("unobserved");
      // With no stated time the qualification carries the worker's own capture time.
      expect(qualificationFromCapture(receipt).recordedAt).toBe(iso(firstStart));
      expect(qualification.readbackHeader).toEqual(columns);
      expect(qualification.hops).toEqual(
        Object.fromEntries(hops.map((hop) => [hop, { maximumDurationMs: defaultLatency[hop] }])),
      );
    },
  );

  it("records a hop faster than the clock can measure as one millisecond, which the converter accepts", async () => {
    const s = await armed({ latency: { initialize: 0, finalRead: 0.2 } });
    const result = await s.worker.runBatch();
    expect(result.state).toBe("batch-complete");
    expect(result.receipt.hops.map((hop: { durationMs: number }) => hop.durationMs)).toEqual([1210, 1, 2750, 480, 1]);
    const qualification = qualificationFromCapture(result.receipt, "2026-12-20T16:00:00.000Z");
    expect(qualification.hops.initialize).toEqual({ maximumDurationMs: 1 });
  });

  it("refuses before any mutation when the product parser reads R0's header differently", async () => {
    const quoted = csv(header, afterCanaryRows).replace("Set Name", '"Set Name"');
    const s = await armed({ replies: { priorRead: text(quoted, "text/csv") } });
    const result = await s.worker.runBatch();
    await expectRetryableStop(
      s,
      result,
      { reason: "staged-import-readback-header-changed", lastHop: "priorRead", outcome: "refused", mutationSent: "no" },
      ["priorRead"],
    );
  });

  it.each([
    ["initialize", "a continuation no admitted type covers", json({ StagedPricingUploadId: "stg QX7.42" })],
    ["upload", "a key spelled twice", json('{"Success":true,"Messages":[],"Success":true}')],
    ["finalize", "a closed JSON body served as text/plain", json({ success: true }, 200, "text/plain")],
  ] as const)(
    "latches STOP when the product matcher refuses %s with %s that fits the derived shape",
    async (hop, _label, reply) => {
      const s = await armed({ replies: { [hop]: reply } });
      const result = await s.worker.runBatch();
      await expectLatchedStop(
        s,
        result,
        { reason: "product-acknowledgement-refused", lastHop: hop, outcome: "outcome-unknown", mutationSent: "yes" },
        through(hop),
      );
    },
  );

  it("sends only form-urlencoded bodies built by the bundled product envelope builder and records no values", async () => {
    const s = await armed();
    const result = await s.worker.runBatch();
    expect(result.state).toBe("batch-complete");
    expect(s.portal.hops()).toEqual(hops);

    for (const read of [...s.portal.of("priorRead"), ...s.portal.of("finalRead")]) {
      expect(read).toMatchObject({ method: "GET", path: stagedImportQualifiedReadPath, body: "" });
      expect(read.headers["content-type"]).toBeUndefined();
    }
    const filename = `founder-${wallBase + firstStart + defaultLatency.priorRead}.csv`;
    const expected = product.buildTcgplayerStagedImportEnvelope({
      classification: product.founderClassification,
      composedRows: compensationRows,
      continuation: { stagedPricingUploadId: String(defaultContinuation.value), batchFileName: filename },
    });
    for (const hop of mutationHops) {
      const [request, ...extra] = s.portal.of(hop);
      expect(extra).toEqual([]);
      expect(request).toMatchObject({ method: "POST", path: paths[hop] });
      expect(request!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(Number(request!.headers["content-length"])).toBe(Buffer.byteLength(request!.body));
      // Byte for byte what the bundled builder composes from the two marked rows as R0 showed them.
      expect(request!.body).toBe(expected[hop]);
      const keys = [...new URLSearchParams(request!.body).keys()];
      expect([...new Set(keys.map((key) => key.replace(/\[\d+\]/g, "[n]")))]).toEqual(
        classification[hop].map((field) => field.key),
      );
      expect(keys.every((key) => !/\[\d+\]/.test(key) || /^data\[[01]\]\[\w+\]$/.test(key))).toBe(true);
    }
    for (const request of s.portal.seen)
      for (const name of ["cookie", "authorization"]) expect(request.headers[name]).toBeUndefined();
    expect([...s.worker.touched].sort()).toEqual(["action", "debugger", "runtime", "storage", "tabs"]);

    // The receipt holds field keys, shapes, sizes, digests and timings: no cell, continuation or file name.
    const receipt = result.receipt;
    expect(receipt.pageOrigin.forms).toEqual(
      mutationHops.map((hop) => ({ hop, fields: classification[hop].map((field) => field.key) })),
    );
    expect(decodeCaptureReceipt(receipt)).toEqual(receipt);
    const cells = new Set(
      [...baselineRows, ...afterCanaryRows, ...canaryRows, ...compensationRows]
        .flatMap((item) => Object.values(item))
        .filter(Boolean)
        .concat(String(defaultContinuation.value), filename, pageContinuation, canaryFileName),
    );
    // Numbers in a result are only statuses, sizes, durations and the schema version.
    for (const leaf of leaves(result)) if (typeof leaf === "string") expect(cells.has(leaf)).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(privateValues);
    // The latch stores a state and nothing of the batch.
    expect(s.storage.data).toEqual({ [LATCH_KEY]: { state: "complete" } });
  });

  it("sends the read-derived compensation: each marked row as R0 shows it, back to the baseline quantity and price", async () => {
    const s = await armed();
    expect((await s.worker.runBatch()).state).toBe("batch-complete");
    const upload = new URLSearchParams(s.portal.of("upload")[0]!.body);
    expect([0, 1].map((index) => upload.get(`data[${index}][Id]`))).toEqual(["1", "2"]);
    expect([0, 1].map((index) => upload.get(`data[${index}][ProductConditionId]`))).toEqual(marked);
    // Not a second forward canary: the pending -1 is cancelled and the price is the baseline's.
    expect([0, 1].map((index) => upload.get(`data[${index}][AddToQuantity]`))).toEqual(["1", "1"]);
    expect([0, 1].map((index) => upload.get(`data[${index}][MyPrice]`))).toEqual(["0.20", "1.49"]);
    expect(upload.get("data[2][Id]")).toBeNull();
    expect(new URLSearchParams(s.portal.of("finalize")[0]!.body).get("productCount")).toBe("2");
  });

  it.each([
    ["shows no canary at all", baselineRows, "canary-delta-refused"],
    [
      "shows the canary on only one marked row",
      change(afterCanaryRows, "8527473", baselineRows[2]!),
      "canary-delta-refused",
    ],
    [
      "shows a price delta of two cents",
      change(afterCanaryRows, "8527463", { "TCG Marketplace Price": "0.2200" }),
      "canary-delta-refused",
    ],
    [
      "shows an unchanged price on a marked row",
      change(afterCanaryRows, "8527473", { "TCG Marketplace Price": "1.4900" }),
      "canary-delta-refused",
    ],
    [
      "shows a quantity delta of two",
      change(afterCanaryRows, "8527463", { "Total Quantity": "2", "Add to Quantity": "-2" }),
      "canary-delta-refused",
    ],
    [
      "shows the pending delta without the total it implies",
      change(afterCanaryRows, "8527463", { "Total Quantity": "4" }),
      "canary-delta-refused",
    ],
    [
      "shows the lowered total with no pending delta",
      change(afterCanaryRows, "8527473", { "Add to Quantity": "0" }),
      "canary-delta-refused",
    ],
    [
      "shows a sub-cent price on a marked row",
      change(afterCanaryRows, "8527463", { "TCG Marketplace Price": "0.2105" }),
      "canary-delta-refused",
    ],
    [
      "shows another seller value changed on a marked row",
      change(afterCanaryRows, "8527473", { Title: "Harness retitled" }),
      "canary-delta-refused",
    ],
    [
      "shows a pending delta on a third row",
      change(afterCanaryRows, "7000001", { "Total Quantity": "8", "Add to Quantity": "-1" }),
      "non-canary-row-changed",
    ],
    [
      "shows another row's price moved",
      change(afterCanaryRows, "7000002", { "TCG Marketplace Price": "1.0000" }),
      "non-canary-row-changed",
    ],
    ["has lost a row", afterCanaryRows.slice(0, 3), "readback-rows-changed"],
    ["has gained a row", [...afterCanaryRows, row("7000003", "Late", "2", "4.0000")], "readback-rows-changed"],
    [
      "has swapped a row for another",
      [...afterCanaryRows.slice(0, 3), row("7000003", "Late", "1", "0.9900")],
      "readback-rows-changed",
    ],
  ] as const)("sends no mutation when R0 %s", async (_label, rows, reason) => {
    const s = await armed({ replies: { priorRead: staged(rows) } });
    const result = await s.worker.runBatch();
    await expectRetryableStop(s, result, { reason, lastHop: "priorRead", outcome: "refused", mutationSent: "no" }, [
      "priorRead",
    ]);
  });

  it("sends no mutation when R0's header is not the baseline's", async () => {
    const s = await armed({ replies: { priorRead: staged(afterCanaryRows, [...header, "Staged Extra Column"]) } });
    const result = await s.worker.runBatch();
    await expectRetryableStop(
      s,
      result,
      { reason: "readback-header-changed", lastHop: "priorRead", outcome: "refused", mutationSent: "no" },
      ["priorRead"],
    );
  });

  it.each([
    ["still shows the canary", afterCanaryRows],
    ["shows one marked row restored", change(afterCanaryRows, "8527463", baselineRows[1]!)],
    ["shows a pending delta left behind", change(baselineRows, "8527473", { "Add to Quantity": "1" })],
    ["shows another row changed", change(baselineRows, "7000001", { "Total Quantity": "8" })],
    ["has lost a row", baselineRows.slice(1)],
  ] as const)("does not report a complete batch when the final read %s", async (_label, rows) => {
    const s = await armed({ replies: { finalRead: staged(rows) } });
    const result = await s.worker.runBatch();
    await expectLatchedStop(
      s,
      result,
      { reason: "final-read-not-restored", lastHop: "finalRead", outcome: "outcome-unknown", mutationSent: "yes" },
      hops,
    );
  });

  const editForm = (target: MutationHop, apply: (form: URLSearchParams) => unknown): CanaryOptions => ({
    edit: (hop, form) => hop === target && apply(form),
  });
  it.each([
    ["no import was observed", [], { reason: "page-origin-canary-required" }],
    [
      "only part of an import was observed",
      [{ only: ["initialize", "upload"] }],
      { reason: "page-origin-canary-required" },
    ],
    ["two imports were observed", [{}, {}], { reason: "page-origin-canary-repeated" }],
    [
      "a form carried a key the candidate does not list",
      [editForm("upload", (form) => form.append("data[0][Language]", "x"))],
      { reason: "page-origin-fields-mismatch", fields: ["data[n][Language]"] },
    ],
    [
      "a form lacked a key the candidate lists",
      [editForm("finalize", (form) => form.delete("productCount"))],
      { reason: "page-origin-fields-mismatch", fields: ["productCount"] },
    ],
    [
      "the forms were not form-urlencoded",
      [{ contentType: "multipart/form-data; boundary=harness" }],
      { reason: "page-origin-fields-mismatch", fields: ["filename", "type"] },
    ],
    [
      "a field held another column than the candidate maps",
      // Run 3's mistake in reverse: the page numbering its rows by SKU instead of from one.
      [editForm("upload", (form) => marked.forEach((id, index) => form.set(`data[${index}][Id]`, id)))],
      { reason: "page-origin-values-mismatch", fields: ["data[n][Id]"] },
    ],
    [
      "the page numbered its rows from zero",
      // Run 4's mistake in reverse: the candidate numbered from zero while the page counts from one.
      [editForm("upload", (form) => marked.forEach((_id, index) => form.set(`data[${index}][Id]`, String(index))))],
      { reason: "page-origin-values-mismatch", fields: ["data[n][Id]"] },
    ],
    [
      "the page named another import type",
      [editForm("initialize", (form) => form.set("type", "csv"))],
      { reason: "page-origin-values-mismatch", fields: ["type"] },
    ],
    [
      "the import was not quantity -1",
      [{ rows: canaryRows.map((item) => ({ ...item, "Add to Quantity": "-2" })) }],
      { reason: "page-origin-values-mismatch", fields: ["data[n][AddToQuantity]"] },
    ],
    [
      "the import was not price +$0.01",
      [{ rows: [canaryRows[0]!, { ...canaryRows[1]!, "TCG Marketplace Price": "1.51" }] }],
      { reason: "page-origin-values-mismatch", fields: ["data[n][MyPrice]"] },
    ],
    [
      "the import was for rows other than the marked ones",
      [{ rows: [canaryRows[0]!, { ...baselineRows[0]!, "Add to Quantity": "-1", "TCG Marketplace Price": "3.34" }] }],
      {
        reason: "page-origin-values-mismatch",
        fields: [
          "data[n][ProductConditionId]",
          "data[n][SetName]",
          "data[n][ProductName]",
          "data[n][MyPrice]",
          "data[n][Number]",
        ],
      },
    ],
    [
      "finalize named another upload than the one the page was issued",
      [editForm("finalize", (form) => form.set("stagedPricingUploadId", "page-upload-78"))],
      { reason: "page-origin-values-mismatch", fields: ["stagedPricingUploadId"] },
    ],
    [
      "finalize counted three rows",
      [editForm("finalize", (form) => form.set("productCount", "3"))],
      { reason: "page-origin-values-mismatch", fields: ["productCount"] },
    ],
  ] as const)("stays unarmed and sends nothing when %s", async (_label, canaries, refusal) => {
    const s = await scenario();
    await s.worker.send("start");
    for (const canary of canaries as readonly CanaryOptions[]) s.worker.pageOriginCanary(canary);
    await expectUnsentRefusal(s, await s.worker.runBatch(), refusal);
  });

  it.each([
    ["no baseline", { baseline: undefined }, "baseline-required"],
    ["a blank baseline", { baseline: " \r\n" }, "baseline-required"],
    ["a baseline that is not a Staged export", { baseline: "Harness,notes\r\n1,2\r\n" }, "baseline-unreadable"],
    ["a baseline with a ragged row", { baseline: `${baselineCsv}7000009,Harness\r\n` }, "baseline-unreadable"],
    ["a baseline with only a header", { baseline: `${header.join(",")}\r\n` }, "baseline-unreadable"],
    [
      "a baseline with one eligible row",
      { baseline: csv(header, [baselineRows[1]!, baselineRows[3]!]) },
      "two-eligible-rows-required",
    ],
    [
      "a baseline whose marked row already had a pending delta",
      { baseline: csv(header, change(baselineRows, "8527463", { "Add to Quantity": "2" })) },
      "baseline-pending-delta",
    ],
    ["no confirmation", { confirmation: undefined }, "confirmation-required"],
    ["another phrase", { confirmation: "run one batch" }, "confirmation-required"],
    ["the phrase with a trailing space", { confirmation: `${CONFIRMATION} ` }, "confirmation-required"],
  ] as const)("refuses to start with %s, and a corrected command still runs", async (_label, overrides, reason) => {
    const s = await armed();
    await expectUnsentRefusal(s, await s.worker.runBatch(overrides), { reason });
    expect((await s.worker.runBatch()).state).toBe("batch-complete");
    expect(s.portal.hops()).toEqual(hops);
  });

  it("accepts a baseline saved with a byte order mark", async () => {
    const s = await armed();
    expect((await s.worker.runBatch({ baseline: `\uFEFF${baselineCsv}` })).state).toBe("batch-complete");
  });

  it("refuses to start without the options page's open port, which keeps the worker alive for the batch", async () => {
    const s = await armed();
    // A one-off message cannot hold the worker for four minutes of floor waits.
    await expectUnsentRefusal(s, await s.worker.send("run-batch"), { reason: "options-page-required" });
    expect(await s.worker.send("status")).toMatchObject({ optionsPage: "absent" });
    const closed = s.worker.connect();
    closed.close();
    closed.send({ type: "run-batch", confirmation: CONFIRMATION, baseline: baselineCsv });
    await settle();
    expect(s.portal.seen).toEqual([]);
    expect(s.worker.connect("some-other-port").isOpen()).toBe(false);
    expect(await s.worker.send("status")).toMatchObject({ optionsPage: "absent", batch: "idle" });

    const port = s.worker.connect();
    expect(await s.worker.send("status")).toMatchObject({ optionsPage: "connected" });
    port.send({ type: "ping" });
    expect(port.other).toEqual([{ type: "pong" }]);
    expect((await s.worker.runBatch({}, port)).state).toBe("batch-complete");
  });

  it("stops before the next request when the options page closes mid-batch", async () => {
    let port!: ReturnType<Scenario["worker"]["connect"]>;
    const s = await armed({ during: { initialize: () => port.close() } });
    port = s.worker.connect();
    port.send({ type: "run-batch", confirmation: CONFIRMATION, baseline: baselineCsv });
    let status = await s.worker.send("status");
    for (let tries = 0; status.batch !== "stopped" && tries < 100; tries += 1) {
      await settle();
      status = await s.worker.send("status");
    }
    // The initialize in flight was ended, so its outcome is unknown; upload was never sent.
    await expectLatchedStop(
      s,
      status.stop,
      { reason: "options-page-closed", lastHop: "initialize", outcome: "outcome-unknown", mutationSent: "yes" },
      through("initialize"),
      before("initialize"),
    );
  });

  it.each([
    ["Stop is pressed during upload", "upload", (s: Scenario) => s.worker.send("stop"), "stopped-by-operator"],
    ["the debugger detaches during initialize", "initialize", (s: Scenario) => s.worker.detach(), "debugger-detached"],
    [
      "the store tab closes during the prior read",
      "priorRead",
      (s: Scenario) => s.worker.detach(),
      "debugger-detached",
    ],
    ["Stop is pressed during finalize", "finalize", (s: Scenario) => s.worker.send("stop"), "stopped-by-operator"],
  ] as const)(
    "ends the request in flight, counts a mutation as sent and sends nothing more when %s",
    async (_label, hop, interrupt, reason) => {
      let s!: Scenario;
      // The portal would have answered; the request is ended first and its answer is never read.
      s = await armed({ during: { [hop]: () => interrupt(s) } });
      const result = await s.worker.runBatch();
      await expectStop(s, result, { reason, lastHop: hop, ...afterMutation(hop) }, through(hop), before(hop));
      expect(s.portal.of(hop)).toHaveLength(1);
    },
  );

  const interrupts = {
    "Stop is pressed": ["stopped-by-operator", (s: Scenario) => s.worker.send("stop")],
    "the debugger detaches": ["debugger-detached", (s: Scenario) => s.worker.detach()],
  } as const;
  it.each([
    ["prior read that never answers", "priorRead", hung, "Stop is pressed"],
    ["prior read that never answers", "priorRead", hung, "the debugger detaches"],
    ["prior read whose body stalls", "priorRead", stalled("text/csv"), "Stop is pressed"],
    ["initialize that never answers", "initialize", hung, "Stop is pressed"],
    ["upload that never answers", "upload", hung, "Stop is pressed"],
    ["upload that never answers", "upload", hung, "the debugger detaches"],
    ["finalize whose body stalls", "finalize", stalled("application/json"), "Stop is pressed"],
    ["final read that never answers", "finalRead", hung, "Stop is pressed"],
  ] as const)("ends a %s when %s, latches STOP and sends nothing more", async (_label, hop, reply, how) => {
    let s!: Scenario;
    const [reason, interrupt] = interrupts[how];
    s = await armed({ replies: { [hop]: reply }, during: { [hop]: () => setTimeout(() => interrupt(s), 20) } });
    const result = await s.worker.runBatch();
    await expectStop(s, result, { reason, lastHop: hop, ...afterMutation(hop) }, through(hop), before(hop));
    // The deadline of the ended request is disarmed and never fired.
    expect(s.time.deadlines.at(-1)).toMatchObject({ armed: false, fired: false });
  });

  it("ends a hung upload when the options page closes", async () => {
    let port!: ReturnType<Scenario["worker"]["connect"]>;
    const s = await armed({ replies: { upload: hung }, during: { upload: () => setTimeout(() => port.close(), 20) } });
    port = s.worker.connect();
    port.send({ type: "run-batch", confirmation: CONFIRMATION, baseline: baselineCsv });
    let status = await s.worker.send("status");
    for (let tries = 0; status.batch !== "stopped" && tries < 100; tries += 1) {
      await settle();
      status = await s.worker.send("status");
    }
    await expectLatchedStop(
      s,
      status.stop,
      { reason: "options-page-closed", lastHop: "upload", outcome: "outcome-unknown", mutationSent: "yes" },
      through("upload"),
      before("upload"),
    );
  });

  it.each([
    ["prior read that never answers", "priorRead", hung, 180_000],
    ["prior read whose body stalls", "priorRead", stalled("text/csv"), 180_000],
    ["initialize that never answers", "initialize", hung, 20_000],
    ["upload that never answers", "upload", hung, 20_000],
    ["upload whose body stalls", "upload", stalled("application/json"), 20_000],
    ["finalize that never answers", "finalize", hung, 20_000],
    ["final read that never answers", "finalRead", hung, 180_000],
  ] as const)("ends a %s at its time limit, latches STOP and sends nothing more", async (_label, hop, reply, limit) => {
    let s!: Scenario;
    s = await armed({ replies: { [hop]: reply }, during: { [hop]: () => setTimeout(() => s.time.expire(), 20) } });
    const result = await s.worker.runBatch();
    await expectStop(
      s,
      result,
      { reason: `${hop}-timed-out`, lastHop: hop, ...afterMutation(hop) },
      through(hop),
      before(hop),
    );
    expect(s.time.deadlines.at(-1)).toEqual({ ms: limit, armed: false, fired: true, fire: expect.any(Function) });
    expect(s.portal.of(hop)).toHaveLength(1);
  });

  it("lets the request in flight finish within its limit when the page starts an import, then stops", async () => {
    let s!: Scenario;
    s = await armed({ during: { finalize: () => s.worker.pageOriginCanary() } });
    const result = await s.worker.runBatch();
    await expectLatchedStop(
      s,
      result,
      { reason: "page-activity-during-batch", lastHop: "finalize", outcome: "outcome-unknown", mutationSent: "yes" },
      through("finalize"),
    );
    expect((await s.worker.send("receipt")).receipt.hops.at(-1)).toMatchObject({ hop: "finalize", status: 200 });
  });

  it("stops during a floor wait without sending the request the wait was for", async () => {
    const s = await armed();
    s.time.duringSleep = async () => {
      s.time.duringSleep = null;
      expect(await s.worker.send("stop")).toEqual({ state: "stopped" });
    };
    const result = await s.worker.runBatch();
    await expectRetryableStop(
      s,
      result,
      { reason: "stopped-by-operator", lastHop: "priorRead", outcome: "refused", mutationSent: "no" },
      ["priorRead"],
    );
  });

  it("stops when the page starts an import of its own while the batch is running", async () => {
    let s!: Scenario;
    s = await armed({ during: { upload: () => s.worker.pageOriginCanary() } });
    const result = await s.worker.runBatch();
    await expectLatchedStop(
      s,
      result,
      { reason: "page-activity-during-batch", lastHop: "upload", outcome: "outcome-unknown", mutationSent: "yes" },
      through("upload"),
    );
    // The interfering import is not added to the page-origin observation.
    expect((await s.worker.send("receipt")).receipt.pageOrigin.forms).toHaveLength(3);
  });

  it("runs one batch per worker: a second command while running or after completion sends nothing", async () => {
    const s = await scenario();
    await expectUnsentRefusal(s, await s.worker.runBatch(), { reason: "probe-not-attached" });
    expect(await s.worker.send("start")).toEqual({ state: "capturing", tabId: 7 });
    s.worker.pageOriginCanary();

    const first = s.worker.runBatch();
    expect(await s.worker.runBatch()).toEqual({ state: "stopped", reason: "batch-in-progress" });
    expect((await first).state).toBe("batch-complete");
    expect(s.portal.hops()).toEqual(hops);
    expect(await s.worker.runBatch()).toEqual({ state: "stopped", reason: "batch-already-run" });
    await settle();
    expect(s.portal.hops()).toEqual(hops);
  });

  it("keeps the one-shot across a worker restart or an extension reload", async () => {
    const s = await armed();
    expect((await s.worker.runBatch()).state).toBe("batch-complete");
    const fresh = await s.reload();
    expect(await fresh.send("status")).toMatchObject({ batch: "complete" });
    expect(await fresh.send("start")).toEqual({ state: "capturing", tabId: 7 });
    fresh.pageOriginCanary();
    expect(await fresh.runBatch()).toEqual({ state: "stopped", reason: "batch-already-run" });
    await settle();
    expect(s.portal.hops()).toEqual(hops);
  });

  it.each([
    [
      "during upload",
      { state: "running", lastHop: "upload", mutationSent: true },
      { lastHop: "upload", outcome: "outcome-unknown", mutationSent: "yes" },
    ],
    [
      "during the final read",
      { state: "running", lastHop: "finalRead", mutationSent: true },
      { lastHop: "finalRead", outcome: "outcome-unknown", mutationSent: "yes" },
    ],
    // A latch nobody can read as unsent counts as sent.
    [
      "with a damaged latch",
      { state: "running", lastHop: "Harness", mutationSent: "no" },
      { lastHop: null, outcome: "outcome-unknown", mutationSent: "yes" },
    ],
    [
      "during the prior read with the mutation flag unreadable",
      { state: "running", lastHop: "priorRead" },
      { lastHop: "priorRead", outcome: "outcome-unknown", mutationSent: "yes" },
    ],
    ["with an unknown state", { state: "paused" }, { lastHop: null, outcome: "outcome-unknown", mutationSent: "yes" }],
  ] as const)("treats a worker that ended %s as a latched STOP", async (_label, saved, stop) => {
    const storage: Storage = { data: { [LATCH_KEY]: saved }, failGet: false, failSet: false };
    const s = await armed({ storage });
    const record = { state: "stopped", reason: "batch-interrupted", ...stop, stop: "latched" };
    expect(await s.worker.runBatch()).toEqual(record);
    expect(await s.worker.send("status")).toMatchObject({ batch: "stopped", stop: record });
    await settle();
    expect(s.portal.seen).toEqual([]);
  });

  const priorReadStop = { reason: "priorRead-timed-out", lastHop: "priorRead", mutationSent: "no", stop: "retryable" };
  it.each([
    ["a stopped record without mutationSent", { ...priorReadStop, mutationSent: undefined }, "stopped", null],
    ["a stopped record with mutationSent true", { ...priorReadStop, mutationSent: true }, "stopped", null],
    ["a stopped record with mutationSent false", { ...priorReadStop, mutationSent: false }, "stopped", null],
    ["a stopped record with mutationSent maybe", { ...priorReadStop, mutationSent: "maybe" }, "stopped", null],
    ["a stopped record with mutationSent 0", { ...priorReadStop, mutationSent: 0 }, "stopped", null],
    ["a stopped record with mutationSent null", { ...priorReadStop, mutationSent: null }, "stopped", null],
    ["a stopped record at an unknown hop", { ...priorReadStop, lastHop: "Harness" }, "stopped", null],
    ["a stopped record without lastHop", { ...priorReadStop, lastHop: undefined }, "stopped", null],
    ["a stopped record unsent at upload", { ...priorReadStop, lastHop: "upload" }, "stopped", null],
    [
      "a stopped record whose reason is not text",
      { ...priorReadStop, reason: ["priorRead-timed-out"] },
      "stopped",
      null,
    ],
    ["a stopped state with no record", undefined, "stopped", null],
    ["a stopped state whose record is text", "priorRead-timed-out", "stopped", null],
    ["a running record with mutationSent true", { lastHop: "priorRead", mutationSent: true }, "running", "priorRead"],
    ["a running record with mutationSent no", { lastHop: "priorRead", mutationSent: "no" }, "running", "priorRead"],
    ["a running record with mutationSent 0", { lastHop: null, mutationSent: 0 }, "running", null],
    ["a running record at an unknown hop", { lastHop: "Harness", mutationSent: false }, "running", null],
    ["a running record without lastHop", { mutationSent: false }, "running", null],
    ["a running record unsent at upload", { lastHop: "upload", mutationSent: false }, "running", "upload"],
    ["an unknown state that says unsent", { lastHop: null, mutationSent: false }, "paused", null],
  ] as const)(
    "latches %s as an interrupted batch with the mutation counted as sent",
    async (_label, fields, state, lastHop) => {
      const saved =
        state === "stopped" ? { state, ...(fields === undefined ? {} : { record: fields }) } : { state, ...fields };
      const storage: Storage = { data: { [LATCH_KEY]: saved }, failGet: false, failSet: false };
      const s = await armed({ storage });
      const record = {
        state: "stopped",
        reason: "batch-interrupted",
        lastHop,
        outcome: "outcome-unknown",
        mutationSent: "yes",
        stop: "latched",
      };
      expect(await s.worker.send("status")).toMatchObject({ batch: "stopped", stop: record });
      expect(await s.worker.runBatch()).toEqual(record);
      await settle();
      expect(s.portal.seen).toEqual([]);
    },
  );

  it("reads back a stored stop that says exactly yes as latched, keeping its reason", async () => {
    const saved = { state: "stopped", record: { ...priorReadStop, mutationSent: "yes" } };
    const s = await armed({ storage: { data: { [LATCH_KEY]: saved }, failGet: false, failSet: false } });
    const record = {
      ...priorReadStop,
      state: "stopped",
      outcome: "outcome-unknown",
      mutationSent: "yes",
      stop: "latched",
    };
    expect(await s.worker.runBatch()).toEqual(record);
    await settle();
    expect(s.portal.seen).toEqual([]);
  });

  it.each([
    ["before any request", { state: "running", lastHop: null, mutationSent: false }, null],
    ["during the prior read", { state: "running", lastHop: "priorRead", mutationSent: false }, "priorRead"],
    [
      "after a stop it recorded at the prior read",
      {
        state: "stopped",
        record: { reason: "priorRead-timed-out", lastHop: "priorRead", mutationSent: "no", stop: "latched" },
      },
      "priorRead",
    ],
  ] as const)(
    "lets the batch run again after a worker that ended %s with nothing sent, a full floor after it loads",
    async (_label, saved, lastHop) => {
      const storage: Storage = { data: { [LATCH_KEY]: saved }, failGet: false, failSet: false };
      const s = await armed({ storage });
      const loadedAt = s.time.mono;
      const reason = "record" in saved ? saved.record.reason : "batch-interrupted";
      const record = { state: "stopped", reason, lastHop, outcome: "refused", mutationSent: "no", stop: "retryable" };
      expect(await s.worker.send("status")).toMatchObject({ batch: "idle", stop: record });
      const result = await s.worker.runBatch();
      expect(result).toMatchObject({ state: "batch-complete", restored: "yes" });
      expect(s.portal.hops()).toEqual(hops);
      // The worker cannot know when the read before its restart started, so it waits a whole floor.
      expect(s.portal.seen[0]!.startedMono - loadedAt).toBeGreaterThanOrEqual(FLOOR_MS);
      expect(s.storage.data).toEqual({ [LATCH_KEY]: { state: "complete" } });
      expect(await s.worker.send("status")).not.toHaveProperty("stop");
    },
  );

  it("holds the worker alive with an extension call every 20 s from the first request until the batch ends", async () => {
    let s!: Scenario;
    const calls: number[] = [];
    const active: number[][] = [];
    // Records rather than asserts: a failed expectation inside the portal would leave the request unanswered.
    const tick = async () => {
      const repeats = s.time.repeats.filter((repeat) => repeat.active);
      active.push(repeats.map((repeat) => repeat.ms));
      await repeats[0]?.fire();
      calls.push(s.worker.platformInfoCalls());
    };
    s = await armed({ during: { priorRead: tick, finalRead: tick } });
    s.time.duringSleep = tick;
    expect((await s.worker.runBatch()).state).toBe("batch-complete");
    // One keepalive for the whole batch: fired during both reads and all four floor waits, then released.
    expect(active).toEqual(Array.from({ length: 6 }, () => [20_000]));
    expect(s.time.repeats).toEqual([{ ms: 20_000, active: false, fire: expect.any(Function) }]);
    expect(calls).toEqual([1, 2, 3, 4, 5, 6]);
    expect([...s.worker.touched].sort()).toEqual(["action", "debugger", "runtime", "storage", "tabs"]);
  });

  it("accepts Staged reads that take minutes, within the 180 s read limit", async () => {
    const s = await armed({ latency: { priorRead: 150_000, finalRead: 179_000 } });
    const result = await s.worker.runBatch();
    expect(result).toMatchObject({ state: "batch-complete", restored: "yes" });
    expect(s.time.deadlines.map(({ ms, fired }) => ({ ms, fired }))).toEqual(
      [180_000, 20_000, 20_000, 20_000, 180_000].map((ms) => ({ ms, fired: false })),
    );
    expect(result.receipt.hops.map((hop: { durationMs: number }) => hop.durationMs)).toEqual([
      150_000, 340, 2750, 480, 179_000,
    ]);
    // A slow prior read needs no extra wait: the next request already starts more than a floor later.
    expect(s.time.sleeps).toEqual([FLOOR_MS - 340, FLOOR_MS - 2750, FLOOR_MS - 480]);
    expect(decodeCaptureReceipt(result.receipt)).toEqual(result.receipt);
  });

  it("runs the batch again after a prior read that ran out of time, with a fresh receipt and the same canary", async () => {
    let s!: Scenario;
    let priorReads = 0;
    const slowOnce: Reply = (res, req) =>
      (priorReads += 1) === 1 ? hung(res, req) : staged(afterCanaryRows)(res, req);
    s = await armed({
      replies: { priorRead: slowOnce },
      during: { priorRead: () => priorReads === 0 && setTimeout(() => s.time.expire(), 20) },
    });
    const record = {
      state: "stopped",
      reason: "priorRead-timed-out",
      lastHop: "priorRead",
      outcome: "refused",
      mutationSent: "no",
      stop: "retryable",
    };
    expect(await s.worker.runBatch()).toEqual(record);
    expect(s.time.deadlines[0]).toMatchObject({ ms: 180_000, fired: true });
    expect(await s.worker.send("status")).toMatchObject({ batch: "idle", stop: record });
    expect(s.storage.data).toEqual({ [LATCH_KEY]: { state: "stopped", record } });
    // The same worker, the same page-origin canary: the operator runs the batch again.
    const second = await s.worker.runBatch();
    expect(second).toMatchObject({ state: "batch-complete", restored: "yes" });
    expect(s.portal.hops()).toEqual(["priorRead", ...hops]);
    const starts = s.portal.seen.map((item) => item.startedMono);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(FLOOR_MS);
    // The receipt holds this run's five hops only, and the converter accepts it.
    expect(second.receipt.hops.map((hop: { hop: Hop }) => hop.hop)).toEqual(hops);
    expect(decodeCaptureReceipt(second.receipt)).toEqual(second.receipt);
    expect(s.storage.data).toEqual({ [LATCH_KEY]: { state: "complete" } });
    expect(await s.worker.runBatch()).toEqual({ state: "stopped", reason: "batch-already-run" });
  });

  it("keeps the floor from the last read when the operator runs again at once after a refused prior read", async () => {
    const s = await armed({ replies: { priorRead: staged(baselineRows) } });
    const first = await s.worker.runBatch();
    expect(first).toMatchObject({ reason: "canary-delta-refused", stop: "retryable" });
    const second = await s.worker.runBatch();
    expect(second).toEqual(first);
    expect(s.portal.hops()).toEqual(["priorRead", "priorRead"]);
    const starts = s.portal.seen.map((item) => item.startedMono);
    expect(starts[1]! - starts[0]!).toBe(FLOOR_MS);
  });

  it("does not let a page import made after a retryable stop arm the next run", async () => {
    const s = await armed({ replies: { priorRead: staged(baselineRows) } });
    expect(await s.worker.runBatch()).toMatchObject({ stop: "retryable" });
    s.worker.pageOriginCanary();
    expect(await s.worker.runBatch()).toEqual({ state: "stopped", reason: "page-origin-canary-repeated" });
    await settle();
    expect(s.portal.hops()).toEqual(["priorRead"]);
  });

  it.each([
    ["initialize", "is lost", lost],
    ["upload", "never answers", hung],
    ["finalRead", "never answers", hung],
  ] as const)("still latches a stop after %s %s: the batch cannot be run again", async (hop, _label, reply) => {
    let s!: Scenario;
    s = await armed({
      replies: { [hop]: reply },
      during: reply === hung ? { [hop]: () => setTimeout(() => s.time.expire(), 20) } : {},
    });
    const result = await s.worker.runBatch();
    expect(result).toMatchObject({ lastHop: hop, mutationSent: "yes", stop: "latched" });
    expect(await s.worker.runBatch()).toEqual(result);
    const fresh = await s.reload();
    await fresh.send("start");
    fresh.pageOriginCanary();
    expect(await fresh.runBatch()).toEqual(result);
    await settle();
    expect(s.portal.hops()).toEqual(through(hop));
  });

  it.each([
    ["read", { failGet: true, failSet: false }],
    ["written", { failGet: false, failSet: true }],
  ] as const)("sends nothing when the latch cannot be %s", async (_label, failure) => {
    const storage: Storage = { data: {}, ...failure };
    const s = await armed({ storage });
    expect(await s.worker.runBatch()).toEqual({ state: "stopped", reason: "latch-unavailable" });
    await settle();
    expect(s.portal.seen).toEqual([]);
  });

  it("stops with the mutation counted as sent when the latch fails between hops", async () => {
    let s!: Scenario;
    s = await armed({ during: { initialize: () => void (s.storage.failSet = true) } });
    const result = await s.worker.runBatch();
    expect(result).toEqual({
      state: "stopped",
      reason: "latch-unavailable",
      lastHop: "initialize",
      outcome: "outcome-unknown",
      mutationSent: "yes",
      stop: "latched",
    });
    expect(s.portal.hops()).toEqual(through("initialize"));
    // The stored latch still says a batch was running, so a fresh worker stops as well.
    const fresh = await s.reload();
    expect(await fresh.runBatch()).toMatchObject({ reason: "batch-interrupted", mutationSent: "yes" });
    await settle();
    expect(s.portal.hops()).toEqual(through("initialize"));
  });

  it.each([
    ["no store tab is open", []],
    ["two store tabs are open", [{ id: 7 }, { id: 8 }]],
  ] as const)("does not attach when %s", async (_label, tabs) => {
    const s = await scenario({ tabs });
    expect(await s.worker.send("start")).toEqual({ state: "stopped", reason: "one-store-tab-required" });
    await expectUnsentRefusal(s, await s.worker.runBatch(), { reason: "probe-not-attached" });
  });

  it("keeps the observed canary when the probe is stopped and attached again before the batch", async () => {
    const s = await armed();
    expect(await s.worker.send("stop")).toEqual({ state: "stopped" });
    await expectUnsentRefusal(s, await s.worker.runBatch(), { reason: "probe-not-attached" });
    expect(await s.worker.send("start")).toEqual({ state: "capturing", tabId: 7 });
    expect(await s.worker.send("status")).toMatchObject({ state: "capturing", pageForms: 3 });
    expect((await s.worker.runBatch()).state).toBe("batch-complete");
  });
});

describe("read-only run against a loopback portal", () => {
  type ReadOnlyHop = "identityBefore" | "stagedRead" | "identityAfter";
  type ReadOnlyStop = Readonly<{ reason: string; lastHop: ReadOnlyHop | null; readSent: "yes" | "no" }>;
  /** The staged section of a read-only receipt, which the batch's receipt type does not describe. */
  const stagedReadOf = (result: WorkerReply) =>
    (result.receipt as unknown as { stagedRead: { headerNames: unknown } & Record<string, unknown> }).stagedRead;
  const readOnlyRecord = (stop: ReadOnlyStop) => ({
    state: "stopped",
    run: "read-only",
    ...stop,
    mutationSent: "no",
    stop: "retryable",
  });
  /** Staged as the page export shows it, so the read equals the operator's baseline. */
  const pageReplies = { priorRead: staged(baselineRows) } as const;
  async function readOnlyScenario(options: Options = {}) {
    return scenario({ ...options, replies: { ...pageReplies, ...options.replies } });
  }
  /** Only the identity read and the Staged export GET ever left the worker, and nothing was written. */
  function expectReadsOnly(s: Scenario) {
    expect(s.portal.seen.every((item) => item.method === "GET")).toBe(true);
    expect(s.portal.seen.every((item) => item.body === "")).toBe(true);
    expect(
      s.portal.seen
        .map((item) => item.path)
        .every((path) => [identityPath, stagedImportQualifiedReadPath].includes(path)),
    ).toBe(true);
    expect(s.portal.hops().some((hop) => (mutationHops as readonly string[]).includes(hop))).toBe(false);
    expect(s.worker.attachCalls()).toBe(0);
    expect(s.worker.touched.has("tabs")).toBe(false);
  }
  const completeStaged = {
    status: 200,
    responseType: expect.any(String),
    redirected: "no",
    finalUrl: "same",
    contentType: "csv",
    contentLength: "equal",
    contentEncoding: "absent",
    contentDisposition: "absent",
    contentRange: "absent",
    link: "absent",
    terminator: "crlf",
    rows: 4,
    pageRows: 4,
    equalsPageExport: "yes",
  };
  /** A run that is admitted again sends its first read no sooner than a floor after `since`. */
  async function expectRunsAgain(s: Scenario, worker: Scenario["worker"], since: number) {
    const before = s.portal.seen.length;
    const again = await worker.runReadOnly();
    expect(again.state === "read-only-complete" || again.run === "read-only").toBe(true);
    expect(s.portal.seen.length).toBeGreaterThan(before);
    expect(s.portal.seen[before]!.startedMono - since).toBeGreaterThanOrEqual(FLOOR_MS);
    expectReadsOnly(s);
  }
  /**
   * The run stopped and, having never written, stays retryable: in this worker the next read waits a floor
   * after the last one, and a fresh worker on the same storage waits a whole floor from loading. The batch
   * latch is never written.
   */
  async function expectReadOnlyRetryable(
    s: Scenario,
    result: unknown,
    stop: ReadOnlyStop,
    sent: readonly string[],
    rerun = true,
  ) {
    const record = readOnlyRecord(stop);
    expect(result).toEqual(record);
    expect(s.portal.hops()).toEqual(sent);
    expect(s.time.repeats.every((repeat) => !repeat.active)).toBe(true);
    expect(await s.worker.send("status")).toMatchObject({ readOnly: "idle", readOnlyStop: record, batch: "idle" });
    expect(s.storage.data).toEqual({ [READ_ONLY_LATCH_KEY]: { state: "stopped", record } });
    const receipt = (await s.worker.send("read-only-receipt")).receipt;
    expect(JSON.stringify([result, receipt, s.storage.data])).not.toMatch(privateValues);
    expectReadsOnly(s);
    if (rerun) await expectRunsAgain(s, s.worker, s.portal.seen.at(-1)!.startedMono);
    const fresh = await s.reload();
    const loadedAt = s.time.mono;
    // The in-worker rerun may itself have completed; either way the fresh worker is not held.
    const freshStatus = await fresh.send("status");
    expect(freshStatus).toMatchObject({ batch: "idle" });
    expect(rerun ? ["idle", "complete"] : ["idle"]).toContain(freshStatus.readOnly);
    if (rerun) await expectRunsAgain(s, fresh, loadedAt);
    expect(s.storage.data).not.toHaveProperty(LATCH_KEY);
    return receipt;
  }

  it("reads identity, Staged once and identity again, a floor apart, with no canary, debugger or write", async () => {
    const s = await readOnlyScenario();
    const result = await s.worker.runReadOnly();
    expect(result).toEqual({
      state: "read-only-complete",
      receipt: {
        schemaVersion: 1,
        kind: "tcgplayer-staged-read-only-observation",
        capturedAt: iso(firstStart),
        identity: {
          before: { status: 200, contentType: "json", sellerKey: "present" },
          after: { status: 200, contentType: "json", sellerKey: "present" },
          sameSeller: "yes",
        },
        stagedRead: {
          ...completeStaged,
          headerNames: expect.any(Array),
          durationMs: defaultLatency.priorRead,
        },
      },
    });
    expect(s.portal.hops()).toEqual(["identity", "priorRead", "identity"]);
    expect(s.portal.seen.map((item) => item.startedMono)).toEqual(
      [0, 1, 2].map((index) => firstStart + index * FLOOR_MS),
    );
    // The identity reads carry the seller's own session, as the seller connector's read does.
    expect(s.time.deadlines.map((deadline) => [deadline.ms, deadline.armed, deadline.fired])).toEqual([
      [20_000, false, false],
      [180_000, false, false],
      [20_000, false, false],
    ]);
    expect(s.time.repeats).toEqual([{ ms: 20_000, active: false, fire: expect.any(Function) }]);
    expectReadsOnly(s);
    expect(s.storage.data).toEqual({ [READ_ONLY_LATCH_KEY]: { state: "complete" } });
    expect((await s.worker.send("read-only-receipt")).receipt).toEqual(result.receipt);
    expect(await s.worker.send("status")).toMatchObject({ readOnly: "complete", batch: "idle", hops: 0 });
    expect(JSON.stringify([result, s.storage.data])).not.toMatch(privateValues);
    // It may be run again, a floor after the last read in this worker and a whole floor after a restart.
    await expectRunsAgain(s, s.worker, s.portal.seen.at(-1)!.startedMono);
    expect(s.portal.seen).toHaveLength(6);
    const fresh = await s.reload();
    const loadedAt = s.time.mono;
    expect(await fresh.send("status")).toMatchObject({ readOnly: "complete" });
    await expectRunsAgain(s, fresh, loadedAt);
    expect(s.portal.seen).toHaveLength(9);
    expect(s.storage.data).toEqual({ [READ_ONLY_LATCH_KEY]: { state: "complete" } });
  });

  const withHeaders =
    (headers: Record<string, string | number>, body: string | Buffer = baselineCsv, status = 200): Reply =>
    (res) => {
      res.writeHead(status, headers);
      res.end(body);
    };
  const csvHeaders = (body: string | Buffer) => ({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  it.each([
    [
      "a timestamped attachment with paging and range headers",
      withHeaders({
        ...csvHeaders(baselineCsv),
        "Content-Disposition": 'attachment; filename="TCGplayer__MyPricing_20261220_154500.csv"',
        Link: '<https://example.invalid/next>; rel="next"',
        "Content-Range": "bytes 0-10/11",
        ETag: '"harness"',
        "X-Request-Id": "req-harness",
        "Strict-Transport-Security": "max-age=1",
      }),
      {
        contentDisposition: "attachment-timestamp-name",
        link: "present",
        contentRange: "present",
        headerNames: expect.arrayContaining([
          "content-disposition",
          "content-range",
          "etag",
          "link",
          "unlisted",
          "x-other",
        ]),
      },
    ],
    [
      "an encoded attachment name of another shape",
      withHeaders({
        ...csvHeaders(baselineCsv),
        "Content-Disposition": "attachment; filename*=UTF-8''staged%20export.csv",
      }),
      { contentDisposition: "attachment-other-name" },
    ],
    [
      "an inline disposition",
      withHeaders({ ...csvHeaders(baselineCsv), "Content-Disposition": "inline" }),
      { contentDisposition: "other" },
    ],
    [
      "a gzip body whose length names the encoded bytes",
      withHeaders(
        {
          "Content-Type": "text/csv",
          "Content-Encoding": "gzip",
          "Content-Length": gzipSync(baselineCsv).byteLength,
        },
        gzipSync(baselineCsv),
      ),
      { contentEncoding: "gzip", contentLength: "different" },
    ],
    [
      "a chunked body with no length",
      (res: ServerResponse) => {
        res.writeHead(200, { "Content-Type": "text/csv" });
        res.end(baselineCsv);
      },
      { contentLength: "absent", headerNames: expect.arrayContaining(["transfer-encoding"]) },
    ],
    [
      "LF line endings",
      withHeaders(csvHeaders(baselineCsv.replaceAll("\r\n", "\n")), baselineCsv.replaceAll("\r\n", "\n")),
      { terminator: "lf" },
    ],
    [
      "no final line ending",
      withHeaders(csvHeaders(baselineCsv.slice(0, -2)), baselineCsv.slice(0, -2)),
      { terminator: "none" },
    ],
  ] as const)("classifies %s without echoing a value", async (_label, reply, fields) => {
    const s = await readOnlyScenario({ replies: { priorRead: reply } });
    const result = await s.worker.runReadOnly();
    expect(result.state).toBe("read-only-complete");
    expect(stagedReadOf(result)).toMatchObject(fields);
    const names = stagedReadOf(result).headerNames as string[];
    expect(names).toEqual([...new Set(names)].sort());
    for (const name of names)
      expect(name).toMatch(
        /^(?:content-(?:type|length|encoding|disposition|range)|link|transfer-encoding|cache-control|etag|last-modified|vary|date|server|x-other|unlisted)$/,
      );
    expectReadsOnly(s);
    expect(JSON.stringify(result)).not.toMatch(/harness|154500|staged%20export|example\.invalid|bytes 0/i);
  });

  it.each([
    ["application/csv", "csv"],
    ["text/csv; charset=utf-8", "csv"],
    ["TEXT/CSV", "csv"],
  ] as const)("accepts a Staged %s answer as the closed class %s", async (type, recorded) => {
    const s = await readOnlyScenario({
      replies: { priorRead: withHeaders({ "Content-Type": type, "Content-Length": Buffer.byteLength(baselineCsv) }) },
    });
    const result = await s.worker.runReadOnly();
    expect(result.state).toBe("read-only-complete");
    expect(stagedReadOf(result).contentType).toBe(recorded);
  });

  it.each([
    ["application/vnd.harness-staged.v7+csv; profile=harness", "other"],
    ["application/x-harness-export", "other"],
    ["harness", "other"],
    ["text/plain; charset=utf-8", "text"],
  ] as const)("records an unusual Staged type %s as %s, with no raw text, and refuses it", async (type, recorded) => {
    const s = await readOnlyScenario({
      replies: { priorRead: withHeaders({ "Content-Type": type, "Content-Length": Buffer.byteLength(baselineCsv) }) },
    });
    const result = await s.worker.runReadOnly();
    expect(result).toEqual(readOnlyRecord({ reason: "staged-read-refused", lastHop: "stagedRead", readSent: "yes" }));
    const receipt = (await s.worker.send("read-only-receipt")).receipt as unknown as {
      stagedRead: Record<string, unknown>;
    };
    expect(receipt.stagedRead.contentType).toBe(recorded);
    const text = JSON.stringify([result, receipt, s.storage.data]);
    expect(text).not.toMatch(/harness|vnd\.|profile|x-harness|charset|text\/plain/i);
  });

  it.each([
    ["application/problem+json", "json"],
    ["application/vnd.harness.account.v2+json", "json"],
    ["text/html; charset=utf-8", "html"],
    ["application/x-harness-identity", "other"],
    [null, "absent"],
  ] as const)("records an identity answer typed %s as the closed class %s", async (type, recorded) => {
    const body = JSON.stringify({ seller: { sellerKey: "seller-key-harness-A" } });
    const identity: Reply = (res) => {
      res.writeHead(200, {
        ...(type === null ? {} : { "Content-Type": type }),
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(body);
    };
    const s = await readOnlyScenario({ identity: [identity] });
    const result = await s.worker.runReadOnly();
    // The seller key is read from the body whatever the type says; only the class is recorded.
    expect(result.state).toBe("read-only-complete");
    const identityClasses = (result.receipt as unknown as { identity: Record<string, { contentType: string }> })
      .identity;
    expect(identityClasses.before!.contentType).toBe(recorded);
    expect(identityClasses.after!.contentType).toBe(recorded);
    expect(JSON.stringify(result)).not.toMatch(/harness|problem|vnd\.|charset|application\//i);
  });

  it.each(["Authorization", "Set-Cookie", "Cookie"])(
    "refuses the header-name field, never the value, when the Staged answer carries %s",
    async (name) => {
      const s = await readOnlyScenario({
        replies: { priorRead: withHeaders({ ...csvHeaders(baselineCsv), [name]: "bearer-harness-secret" }) },
      });
      const result = await s.worker.runReadOnly();
      // Node's fetch may drop Set-Cookie as the browser does; any credential-shaped name it shows is refused.
      const names = stagedReadOf(result).headerNames;
      if (name !== "Set-Cookie") expect(names).toBe("refused");
      else expect(names === "refused" || (Array.isArray(names) && !names.includes("set-cookie"))).toBe(true);
      expect(result.state).toBe("read-only-complete");
      expect(JSON.stringify(result)).not.toMatch(privateValues);
      expectReadsOnly(s);
    },
  );

  it.each([
    [
      "a signed-out identity read",
      { identity: [identityAnswer(null, 401)] },
      { reason: "identity-before-refused", lastHop: "identityBefore", readSent: "yes" },
      ["identity"],
      {
        before: { status: 401, contentType: "json", sellerKey: "absent" },
        after: null,
        sameSeller: "unknown",
      },
      null,
    ],
    [
      "an identity read with no seller",
      { identity: [identityAnswer(null)] },
      { reason: "identity-before-seller-absent", lastHop: "identityBefore", readSent: "yes" },
      ["identity"],
      {
        before: { status: 200, contentType: "json", sellerKey: "absent" },
        after: null,
        sameSeller: "unknown",
      },
      null,
    ],
    [
      "a Staged read that redirects to sign-in",
      { replies: { priorRead: redirect(302, "/Login?returnUrl=harness") } },
      { reason: "staged-read-redirected", lastHop: "stagedRead", readSent: "yes" },
      ["identity", "priorRead"],
      null,
      { status: 302, redirected: "yes", finalUrl: "same", rows: null, equalsPageExport: "no" },
    ],
    [
      "a Staged read that fails",
      { replies: { priorRead: json({ error: "harness" }, 500) } },
      { reason: "staged-read-refused", lastHop: "stagedRead", readSent: "yes" },
      ["identity", "priorRead"],
      null,
      { status: 500, redirected: "no", contentType: "json", rows: null, equalsPageExport: "no" },
    ],
    [
      "a Staged read that answers a page instead of CSV",
      { replies: { priorRead: text("<html>Harness sign in</html>", "text/html") } },
      { reason: "staged-read-refused", lastHop: "stagedRead", readSent: "yes" },
      ["identity", "priorRead"],
      null,
      { status: 200, contentType: "html", rows: null, equalsPageExport: "no" },
    ],
    [
      "a Staged read that differs from the page export",
      { replies: { priorRead: staged(afterCanaryRows) } },
      { reason: "staged-read-mismatch", lastHop: "stagedRead", readSent: "yes" },
      ["identity", "priorRead"],
      null,
      { status: 200, rows: 4, pageRows: 4, equalsPageExport: "no" },
    ],
    [
      "a Staged read with a row the page export lacks",
      { replies: { priorRead: staged([...baselineRows, row("7000003", "Extra", "2", "1.0000")]) } },
      { reason: "staged-read-mismatch", lastHop: "stagedRead", readSent: "yes" },
      ["identity", "priorRead"],
      null,
      { rows: 5, pageRows: 4, equalsPageExport: "no" },
    ],
    [
      "another seller signed in by the second identity read",
      { identity: [identityAnswer("seller-key-harness-A"), identityAnswer("seller-key-harness-B")] },
      { reason: "identity-seller-changed", lastHop: "identityAfter", readSent: "yes" },
      ["identity", "priorRead", "identity"],
      {
        before: { status: 200, contentType: "json", sellerKey: "present" },
        after: { status: 200, contentType: "json", sellerKey: "present" },
        sameSeller: "no",
      },
      { equalsPageExport: "yes" },
    ],
    [
      "a signed-out second identity read",
      { identity: [identityAnswer("seller-key-harness-A"), identityAnswer(null, 401)] },
      { reason: "identity-after-refused", lastHop: "identityAfter", readSent: "yes" },
      ["identity", "priorRead", "identity"],
      {
        before: { status: 200, contentType: "json", sellerKey: "present" },
        after: { status: 401, contentType: "json", sellerKey: "absent" },
        sameSeller: "unknown",
      },
      { equalsPageExport: "yes" },
    ],
  ] as const)("stops on %s and stays retryable", async (_label, options, stop, sent, identity, stagedRead) => {
    const s = await readOnlyScenario(options as Options);
    const result = await s.worker.runReadOnly();
    const receipt = (await expectReadOnlyRetryable(s, result, stop, sent)) as unknown as Record<string, unknown>;
    if (identity) expect(receipt.identity).toEqual(identity);
    if (stagedRead) expect(receipt.stagedRead).toMatchObject(stagedRead);
    else expect(receipt.stagedRead).toBeNull();
    // A redirect is observed, never followed.
    expect(s.portal.hops()).not.toContain("other");
  });

  it.each([
    ["identityBefore", "identity", ["identity"]],
    ["stagedRead", "priorRead", ["identity", "priorRead"]],
  ] as const)("ends a %s that never answers at its time limit and stays retryable", async (hop, portalHop, sent) => {
    let s!: Scenario;
    const expire = () => setTimeout(() => s.time.expire(), 20);
    s = await readOnlyScenario(
      portalHop === "identity"
        ? { identity: [hung], duringIdentity: expire }
        : { replies: { priorRead: hung }, during: { priorRead: expire } },
    );
    const result = await s.worker.runReadOnly();
    expect(s.time.deadlines.at(-1)).toMatchObject({ ms: hop === "stagedRead" ? 180_000 : 20_000, fired: true });
    // The portal keeps hanging and expiring, so a rerun would only repeat this stop.
    await expectReadOnlyRetryable(
      s,
      result,
      { reason: `${hop}-timed-out`, lastHop: hop, readSent: "yes" },
      sent,
      false,
    );
  });

  it("ends a hung Staged read when Stop is pressed, and stays retryable", async () => {
    let s!: Scenario;
    s = await readOnlyScenario({
      replies: { priorRead: hung },
      during: { priorRead: () => setTimeout(() => void s.worker.send("stop"), 20) },
    });
    const result = await s.worker.runReadOnly();
    await expectReadOnlyRetryable(
      s,
      result,
      { reason: "stopped-by-operator", lastHop: "stagedRead", readSent: "yes" },
      ["identity", "priorRead"],
      false,
    );
  });

  it("stops before any read when the options page closes during the first floor wait, and may run again", async () => {
    // A batch stopped at its prior read before a restart: the read-only run waits a whole floor first.
    const saved = {
      state: "stopped",
      record: { reason: "priorRead-timed-out", lastHop: "priorRead", mutationSent: "no" },
    };
    const storage: Storage = { data: { [LATCH_KEY]: saved }, failGet: false, failSet: false };
    const s = await readOnlyScenario({ storage });
    const port = s.worker.connect();
    s.time.duringSleep = () => {
      s.time.duringSleep = null;
      port.close();
    };
    port.send({ type: "run-read-only", confirmation: READ_ONLY_CONFIRMATION, baseline: baselineCsv });
    let status = await s.worker.send("status");
    for (let tries = 0; status.readOnly === "running" && tries < 100; tries += 1) {
      await settle();
      status = await s.worker.send("status");
    }
    const record = readOnlyRecord({ reason: "options-page-closed", lastHop: null, readSent: "no" });
    expect(record.stop).toBe("retryable");
    expect(status).toMatchObject({ readOnly: "idle", readOnlyStop: record });
    expect(s.portal.seen).toEqual([]);
    expect(s.storage.data[READ_ONLY_LATCH_KEY]).toEqual({ state: "stopped", record });
    const fresh = await s.reload();
    expect(await fresh.send("status")).toMatchObject({ readOnly: "idle", readOnlyStop: record });
    expect((await fresh.runReadOnly()).state).toBe("read-only-complete");
    expect(s.portal.hops()).toEqual(["identity", "priorRead", "identity"]);
    expectReadsOnly(s);
  });

  it.each([
    [
      "before any read",
      { state: "running", lastHop: null, readSent: false },
      readOnlyRecord({ reason: "run-interrupted", lastHop: null, readSent: "no" }),
    ],
    [
      "after the identity read was started",
      { state: "running", lastHop: "identityBefore", readSent: true },
      readOnlyRecord({ reason: "run-interrupted", lastHop: "identityBefore", readSent: "yes" }),
    ],
    [
      "with an unsent claim at a read",
      { state: "running", lastHop: "stagedRead", readSent: false },
      readOnlyRecord({ reason: "run-interrupted", lastHop: "stagedRead", readSent: "yes" }),
    ],
    [
      "with a stored retryable stop that names a read",
      {
        state: "stopped",
        record: { run: "read-only", reason: "options-page-closed", lastHop: "stagedRead", readSent: "no" },
      },
      readOnlyRecord({ reason: "run-interrupted", lastHop: null, readSent: "yes" }),
    ],
    [
      "with an unknown hop",
      { state: "running", lastHop: "initialize", readSent: false },
      readOnlyRecord({ reason: "run-interrupted", lastHop: null, readSent: "yes" }),
    ],
    [
      "with a record that is not an object",
      { state: "stopped", record: "junk" },
      readOnlyRecord({ reason: "run-interrupted", lastHop: null, readSent: "yes" }),
    ],
    [
      "with an unknown state",
      { state: 42 },
      readOnlyRecord({ reason: "run-interrupted", lastHop: null, readSent: "yes" }),
    ],
    [
      "with a reason outside the closed vocabulary",
      { state: "stopped", record: { run: "read-only", reason: "Harness Secret", lastHop: null, readSent: "yes" } },
      readOnlyRecord({ reason: "run-interrupted", lastHop: null, readSent: "yes" }),
    ],
    ["after a complete run", { state: "complete" }, null],
  ] as const)(
    "restores a worker that ended %s as retryable, a whole floor after loading",
    async (_label, saved, record) => {
      const storage: Storage = { data: { [READ_ONLY_LATCH_KEY]: saved }, failGet: false, failSet: false };
      const s = await readOnlyScenario({ storage });
      const loadedAt = s.time.mono;
      const status = await s.worker.send("status");
      if (record) expect(status).toMatchObject({ readOnly: "idle", readOnlyStop: record });
      else expect(status).toMatchObject({ readOnly: "complete" });
      expect(JSON.stringify(status)).not.toMatch(privateValues);
      const result = await s.worker.runReadOnly();
      expect(result.state).toBe("read-only-complete");
      expect(s.portal.seen[0]!.startedMono - loadedAt).toBeGreaterThanOrEqual(FLOOR_MS);
      expectReadsOnly(s);
      // A read-only record, valid or not, never touches the batch.
      expect(s.storage.data).toEqual({ [READ_ONLY_LATCH_KEY]: { state: "complete" } });
      expect(await s.worker.send("status")).toMatchObject({ batch: "idle" });
    },
  );

  it("refuses the read-only run, but not the batch, when its own latch cannot be read", async () => {
    const storage: Storage = { data: {}, failGet: false, failSet: false, failGetKeys: [READ_ONLY_LATCH_KEY] };
    const s = await armed({ storage, replies: pageReplies });
    expect(await s.worker.runReadOnly()).toEqual({ state: "stopped", reason: "latch-unavailable" });
    await settle();
    expect(s.portal.seen).toEqual([]);
    expect(s.storage.data).toEqual({});
    const batch = await armed({ storage: { ...storage, data: {} } });
    expect((await batch.worker.runBatch()).state).toBe("batch-complete");
  });

  it.each([
    ["no phrase", { confirmation: "" }, { reason: "confirmation-required" }],
    ["the batch's phrase", { confirmation: CONFIRMATION }, { reason: "confirmation-required" }],
    ["no page export", { baseline: "" }, { reason: "baseline-required" }],
    ["an unreadable page export", { baseline: "not,a\nstaged export" }, { reason: "baseline-unreadable" }],
  ] as const)("refuses a run with %s before anything is sent or stored", async (_label, overrides, refusal) => {
    const s = await readOnlyScenario();
    const result = await s.worker.runReadOnly(overrides);
    expect(result).toEqual({ state: "stopped", ...refusal });
    await settle();
    expect(s.portal.seen).toEqual([]);
    expect(s.storage.data).toEqual({});
    expect(s.time.repeats).toEqual([]);
    expect(await s.worker.send("status")).toMatchObject({ readOnly: "idle", batch: "idle" });
  });

  it("refuses a one-off run message: the run needs the options page's open port", async () => {
    const s = await readOnlyScenario();
    expect(await s.worker.send("run-read-only")).toEqual({ state: "stopped", reason: "options-page-required" });
    await settle();
    expect(s.portal.seen).toEqual([]);
    expect(s.storage.data).toEqual({});
  });

  it("refuses the latch before any read when extension storage cannot be written", async () => {
    const s = await readOnlyScenario({ storage: { data: {}, failGet: false, failSet: true } });
    expect(await s.worker.runReadOnly()).toEqual({ state: "stopped", reason: "latch-unavailable" });
    await settle();
    expect(s.portal.seen).toEqual([]);
    expect(await s.worker.send("status")).toMatchObject({ readOnly: "idle" });
  });

  it("runs neither the batch during a read-only run nor a read-only run during the batch", async () => {
    let s!: Scenario;
    const refusals: unknown[] = [];
    s = await armed({
      replies: pageReplies,
      duringIdentity: async (index) => {
        if (index === 1) refusals.push(await s.worker.runBatch());
      },
    });
    const result = await s.worker.runReadOnly();
    expect(result.state).toBe("read-only-complete");
    expect(refusals).toEqual([{ state: "stopped", reason: "read-only-in-progress" }]);
    expect(s.portal.hops()).toEqual(["identity", "priorRead", "identity"]);

    let t!: Scenario;
    const during: unknown[] = [];
    t = await armed({ during: { priorRead: async () => void during.push(await t.worker.runReadOnly()) } });
    expect((await t.worker.runBatch()).state).toBe("batch-complete");
    expect(during).toEqual([{ state: "stopped", reason: "batch-in-progress" }]);
    expect(t.portal.hops()).not.toContain("identity");
    expect(t.storage.data).not.toHaveProperty(READ_ONLY_LATCH_KEY);
  });

  it("keeps the batch's own latch untouched", async () => {
    const saved = { state: "complete" };
    const storage: Storage = { data: { [LATCH_KEY]: saved }, failGet: false, failSet: false };
    const s = await readOnlyScenario({ storage });
    expect((await s.worker.runReadOnly()).state).toBe("read-only-complete");
    expect(s.storage.data).toEqual({ [LATCH_KEY]: saved, [READ_ONLY_LATCH_KEY]: { state: "complete" } });
    expect(await s.worker.send("status")).toMatchObject({ batch: "complete", readOnly: "complete" });
  });
});
