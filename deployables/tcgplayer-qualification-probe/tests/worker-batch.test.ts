import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { stagedImportQualifiedReadPath } from "../../../bounded-contexts/channels/features/connector-client/domain/staged-import-dispatch";
import { tcgplayerStagedImportCandidateClassification } from "../../../bounded-contexts/channels/features/connector-client/domain/tcgplayer-staged-import-classification";
import { decodeCaptureReceipt, qualificationFromCapture } from "../src/capture";

// These tests drive the built worker and its bundled product runtime against a loopback fake portal.
// Only chrome.* is stubbed. fetch is the real one, so every socket that is not loopback is refused below.

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
const FLOOR_MS = 60_000;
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
// The decoy is eligible and listed first: the batch must still pick the two preferred rows.
const stagedRows = [
  row("7000001", "Decoy", "9", "3.3300"),
  row("8527463", "Onyx", "4", "0.2000"),
  row("8527473", "Jasper", "6", "1.4900"),
  row("7000002", "Single", "1", "0.9900"),
];
const composedRows: readonly Row[] = [
  { ...stagedRows[1]!, "Add to Quantity": "-1", "TCG Marketplace Price": "0.21" },
  { ...stagedRows[2]!, "Add to Quantity": "-1", "TCG Marketplace Price": "1.50" },
];
const csv = (columns: readonly string[], rows: readonly Row[]) =>
  `${[columns.join(","), ...rows.map((item) => columns.map((column) => item[column] ?? "").join(","))].join("\r\n")}\r\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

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
/** Headers and half an acknowledgement arrive, then the connection resets. */
const resetMidBody: Reply = (res, req) => {
  res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 4096 });
  res.write('{"success":');
  setTimeout(() => req.socket.destroy(), 10);
};

type Seen = Readonly<{
  hop: Hop | "other";
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  startedMono: number;
}>;
type ClockState = { mono: number; sleeps: number[]; wakeEarlyOnceMs: number };
const wallBase = Date.UTC(2026, 11, 20, 15, 0, 0);
const firstStart = 250_000;
const iso = (mono: number) => new Date(wallBase + mono).toISOString();
function fakeClock() {
  const state: ClockState = { mono: firstStart, sleeps: [], wakeEarlyOnceMs: 0 };
  const clock = {
    wall: () => wallBase + state.mono,
    monotonic: () => state.mono,
    sleep: async (ms: number) => {
      state.sleeps.push(ms);
      state.mono += ms - Math.min(ms, state.wakeEarlyOnceMs);
      state.wakeEarlyOnceMs = 0;
    },
  };
  return { state, clock };
}

type Continuation = Readonly<{ field: string; value: string | number }>;
type PortalOptions = Readonly<{
  header?: readonly string[];
  stagedCsv?: string;
  continuation?: Continuation;
  replies?: Partial<Record<Hop, Reply>>;
  latency?: Partial<Record<Hop, number>>;
}>;
const defaultLatency: Readonly<Record<Hop, number>> = {
  priorRead: 1210,
  initialize: 340,
  upload: 2750,
  finalize: 480,
  finalRead: 1530,
};
const defaultContinuation: Continuation = { field: "StagedPricingUploadId", value: "stg_QX7-harness_42" };

async function startPortal(time: ClockState, options: PortalOptions) {
  const columns = options.header ?? header;
  const continuation = options.continuation ?? defaultContinuation;
  const latency = { ...defaultLatency, ...options.latency };
  const priorCsv = options.stagedCsv ?? csv(columns, stagedRows);
  const finalCsv = csv(
    columns,
    stagedRows.map((item) => composedRows.find((changed) => changed["TCGplayer Id"] === item["TCGplayer Id"]) ?? item),
  );
  const replies: Record<Hop, Reply> = {
    priorRead: text(priorCsv, "text/csv; charset=utf-8"),
    initialize: json({ [continuation.field]: continuation.value }),
    upload: json({ Success: true, Messages: [] }),
    finalize: json({ success: true }),
    finalRead: text(finalCsv, "text/csv; charset=utf-8"),
    ...options.replies,
  };
  const seen: Seen[] = [];
  const hopFor = (method: string, path: string): Hop | "other" => {
    if (method === "GET" && path === stagedImportQualifiedReadPath)
      return seen.some((item) => item.hop === "priorRead") ? "finalRead" : "priorRead";
    if (method === "POST") return mutationHops.find((hop) => paths[hop] === path) ?? "other";
    return "other";
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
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
      // The portal's processing time is the only thing that moves the worker clock during a hop.
      time.mono += latency[hop];
      replies[hop](res, req);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    seen,
    priorCsv,
    finalCsv,
    latency,
    hops: () => seen.map((item) => item.hop),
    of: (hop: Hop) => seen.filter((item) => item.hop === hop),
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

type Listener = (...args: any[]) => unknown;
function chromeStub() {
  const listeners = { message: [] as Listener[], event: [] as Listener[], detach: [] as Listener[] };
  const touched = new Set<string>();
  const apis: Record<string, unknown> = {
    debugger: {
      onEvent: { addListener: (listener: Listener) => listeners.event.push(listener) },
      onDetach: { addListener: (listener: Listener) => listeners.detach.push(listener) },
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
    },
    tabs: { query: async () => [{ id: 7, url: `${storeOrigin}/admin/pricing` }] },
    runtime: { onMessage: { addListener: (listener: Listener) => listeners.message.push(listener) } },
  };
  // Any chrome API beyond these three namespaces throws, so the worker cannot quietly reach another one.
  const chrome = new Proxy(apis, {
    get(target, key) {
      if (typeof key !== "string" || !(key in target)) throw new Error(`unstubbed-chrome-api:${String(key)}`);
      touched.add(key);
      return target[key];
    },
  });
  return { chrome, listeners, touched };
}

const globals = globalThis as unknown as Record<string, unknown>;
let scratch = "";
let buildDir = "";
let instances = 0;
type Product = typeof import("../src/product-runtime");
let product: Product;

async function loadWorker(origin: string, clock: ReturnType<typeof fakeClock>["clock"]) {
  const dir = join(scratch, `worker-${++instances}`);
  await mkdir(dir);
  for (const file of ["worker.js", "product-runtime.js"]) await cp(join(buildDir, file), join(dir, file));
  const stub = chromeStub();
  globals.chrome = stub.chrome;
  globals.__qualificationProbeHarness = { origin, clock };
  try {
    await import(/* @vite-ignore */ pathToFileURL(join(dir, "worker.js")).href);
  } finally {
    delete globals.__qualificationProbeHarness;
  }
  const send = (type: string) =>
    new Promise<any>((done, fail) => {
      const kept = stub.listeners.message[0]!({ type }, {}, done);
      if (kept !== true) fail(new Error("message-channel-not-kept-open"));
    });
  /** The founder's own page import, seen through the debugger: it fills the three page-origin forms. */
  const pageOriginCanary = async () => {
    for (const hop of mutationHops) {
      const form = new URLSearchParams();
      for (const index of [0, 1])
        for (const field of classification[hop].filter((item) => item.key.includes("[n]")))
          form.append(field.key.replaceAll("[n]", `[${index}]`), `page-value-${index}`);
      for (const field of classification[hop].filter((item) => !item.key.includes("[n]")))
        form.append(field.key, "page-value");
      await stub.listeners.event[0]!({ tabId: 7 }, "Network.requestWillBeSent", {
        requestId: `page-${hop}`,
        timestamp: 1,
        request: {
          url: `${storeOrigin}${paths[hop]}`,
          headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
          postData: form.toString(),
        },
      });
    }
  };
  return { send, pageOriginCanary, touched: stub.touched };
}

const closers: (() => Promise<void>)[] = [];
async function scenario(options: PortalOptions = {}) {
  const time = fakeClock();
  const portal = await startPortal(time.state, options);
  closers.push(portal.close);
  const worker = await loadWorker(portal.origin, time.clock);
  return { time: time.state, portal, worker };
}
/** Attached, with the page-origin canary already observed: the state the batch is armed in. */
async function armed(options: PortalOptions = {}) {
  const s = await scenario(options);
  expect(await s.worker.send("start")).toEqual({ state: "capturing", tabId: 7 });
  await s.worker.pageOriginCanary();
  return s;
}
const settle = () => new Promise((done) => setTimeout(done, 40));
type Scenario = Awaited<ReturnType<typeof scenario>>;
type Stop = Readonly<{
  reason: string;
  lastHop: Hop;
  outcome: "refused" | "outcome-unknown";
  mutationSent: "yes" | "no";
}>;
/** The batch stopped with this closed record, sent exactly these hops, and never sends again. */
async function expectLatchedStop(s: Scenario, result: unknown, stop: Stop, sent: readonly Hop[]) {
  const record = { state: "stopped", ...stop, stop: "latched" };
  expect(result).toEqual(record);
  expect(s.portal.hops()).toEqual(sent);
  expect(await s.worker.send("run-batch")).toEqual(record);
  expect((await s.worker.send("receipt")).receipt.hops).toEqual([]);
  await settle();
  expect(s.portal.hops()).toEqual(sent);
  expect(JSON.stringify(result)).not.toMatch(/Harness|8527463|8527473|stg_QX7|founder-/);
}
const through = (hop: Hop) => hops.slice(0, hops.indexOf(hop) + 1);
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
  net.Socket.prototype.connect = function guarded(this: net.Socket, ...args: any[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host =
      typeof first === "number"
        ? typeof args[1] === "string"
          ? args[1]
          : "localhost"
        : first && typeof first === "object" && typeof first.path !== "string"
          ? (first.host ?? "localhost")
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
    const stub = chromeStub();
    globals.chrome = stub.chrome;
    globals.__qualificationProbeHarness = { origin: "http://192.0.2.1:8080", clock: fakeClock().clock };
    const dir = join(scratch, `worker-${++instances}`);
    await mkdir(dir);
    for (const file of ["worker.js", "product-runtime.js"]) await cp(join(buildDir, file), join(dir, file));
    try {
      await expect(import(/* @vite-ignore */ pathToFileURL(join(dir, "worker.js")).href)).rejects.toThrow(
        "harness-origin-refused",
      );
    } finally {
      delete globals.__qualificationProbeHarness;
    }
    expect(stub.listeners.message).toHaveLength(0);
  });

  it("starts every worker request, mutations included, at least the 60 s floor after the previous start", async () => {
    const s = await armed();
    const result = await s.worker.send("run-batch");
    expect(result.state).toBe("batch-complete");
    expect(s.portal.hops()).toEqual(hops);
    const starts = s.portal.seen.map((item) => item.startedMono);
    expect(starts).toEqual([0, 1, 2, 3, 4].map((index) => firstStart + index * FLOOR_MS));
    for (const hop of ["upload", "finalize"] as const) {
      const previous = s.portal.of(mutationHops[mutationHops.indexOf(hop) - 1]!)[0]!;
      expect(s.portal.of(hop)[0]!.startedMono - previous.startedMono).toBeGreaterThanOrEqual(FLOOR_MS);
    }
    // Each wait is the floor less the time the previous hop already took.
    expect(s.time.sleeps).toEqual(
      (["priorRead", "initialize", "upload", "finalize"] as const).map((hop) => FLOOR_MS - defaultLatency[hop]),
    );
  });

  it("keeps the floor when a timer wakes early and adds no wait after a hop that outlasts it", async () => {
    const s = await armed({ latency: { upload: 75_000 } });
    s.time.wakeEarlyOnceMs = 7;
    const result = await s.worker.send("run-batch");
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
    const result = await s.worker.send("run-batch");
    await expectLatchedStop(
      s,
      result,
      { reason: `${hop}-transport-failed`, lastHop: hop, ...afterMutation(hop) },
      through(hop),
    );
    expect(s.portal.seen.some((item) => item.path === "/followed")).toBe(false);
  });

  it.each([
    ["priorRead", 304, "readback-refused"],
    ["upload", 300, "ack-json-refused"],
    ["finalRead", 305, "final-read-refused"],
  ] as const)("refuses a %s answer of %i, which fetch does not treat as a redirect", async (hop, status, reason) => {
    const bare: Reply = (res) => {
      res.writeHead(status, { "Content-Length": 0 });
      res.end();
    };
    const s = await armed({ replies: { [hop]: bare } });
    const result = await s.worker.send("run-batch");
    await expectLatchedStop(s, result, { reason, lastHop: hop, ...afterMutation(hop) }, through(hop));
  });

  it.each([
    ["initialize", "a body that is not JSON", text("<html>Harness sign-in</html>", "text/html"), "ack-json-refused"],
    ["initialize", "a JSON array", json([{ StagedPricingUploadId: "stg_QX7" }]), "ack-top-level-refused"],
    ["initialize", "no continuation", json({ Success: true }), "continuation-not-unique"],
    ["initialize", "two continuations", json({ StagedPricingUploadId: "a1", Other: "b2" }), "continuation-not-unique"],
    ["initialize", "an open value", json({ StagedPricingUploadId: "a1", Detail: { code: 1 } }), "ack-shape-refused"],
    ["initialize", "a 500 status", json({ StagedPricingUploadId: "a1" }, 500), "initialize-refused"],
    ["upload", "a body that is not JSON", text("Harness upload failed", "text/plain"), "ack-json-refused"],
    ["upload", "a message string", json({ Success: false, Messages: "Harness refused" }), "ack-string-refused"],
    // The shape one earlier founder session recorded for this hop: an echoed id and a row count.
    [
      "upload",
      "an echoed id and a count",
      json({ Success: true, Messages: [], StagedPricingUploadId: 4821907, SuccessfulProductCount: 2 }),
      "ack-shape-refused",
    ],
    ["upload", "a 202 status", json({ Success: true, Messages: [] }, 202), "upload-refused"],
    ["finalize", "a JSON string", json('"ok"'), "ack-top-level-refused"],
    ["finalize", "a status string", json({ success: "yes" }), "ack-string-refused"],
    ["finalize", "a number", json({ success: true, count: 2 }), "ack-shape-refused"],
    ["finalize", "a 500 status", json({ success: false }, 500), "finalize-refused"],
  ] as const)("latches STOP when %s acknowledges with %s", async (hop, _label, reply, reason) => {
    const s = await armed({ replies: { [hop]: reply } });
    const result = await s.worker.send("run-batch");
    await expectLatchedStop(
      s,
      result,
      { reason, lastHop: hop, outcome: "outcome-unknown", mutationSent: "yes" },
      through(hop),
    );
    expect(s.portal.of(hop)).toHaveLength(1);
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
      const result = await s.worker.send("run-batch");
      await expectLatchedStop(
        s,
        result,
        { reason: `${hop}-transport-failed`, lastHop: hop, outcome: "outcome-unknown", mutationSent: "yes" },
        through(hop),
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
    "records R0's header, the initialize continuation %j as %s and worker-clock timings",
    async (continuation, type) => {
      const columns = [...header, "Harness Extra Column"];
      const s = await armed({ header: columns, continuation });
      const result = await s.worker.send("run-batch");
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
      expect(receipt.hops.map((hop: { hop: Hop }) => hop.hop)).toEqual(hops);
      for (const [index, hop] of hops.entries()) {
        const start = firstStart + index * FLOOR_MS;
        expect(receipt.hops[index]).toMatchObject({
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
      expect(qualification.readbackHeader).toEqual(columns);
      expect(qualification.hops).toEqual(
        Object.fromEntries(hops.map((hop) => [hop, { maximumDurationMs: defaultLatency[hop] }])),
      );
    },
  );

  it("refuses before any mutation when the product parser reads R0's header differently", async () => {
    const quoted = csv(header, stagedRows).replace("Set Name", '"Set Name"');
    const s = await armed({ stagedCsv: quoted });
    const result = await s.worker.send("run-batch");
    await expectLatchedStop(
      s,
      result,
      { reason: "staged-import-readback-invalid-record", lastHop: "priorRead", outcome: "refused", mutationSent: "no" },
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
      const result = await s.worker.send("run-batch");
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
    const result = await s.worker.send("run-batch");
    expect(result.state).toBe("batch-complete");
    expect(s.portal.hops()).toEqual(hops);

    for (const read of [...s.portal.of("priorRead"), ...s.portal.of("finalRead")]) {
      expect(read).toMatchObject({ method: "GET", path: stagedImportQualifiedReadPath, body: "" });
      expect(read.headers["content-type"]).toBeUndefined();
    }
    const filename = `founder-${wallBase + firstStart + defaultLatency.priorRead}.csv`;
    const expected = product.buildTcgplayerStagedImportEnvelope({
      classification: product.founderClassification,
      composedRows,
      continuation: { stagedPricingUploadId: String(defaultContinuation.value), batchFileName: filename },
    });
    for (const hop of mutationHops) {
      const [request, ...extra] = s.portal.of(hop);
      expect(extra).toEqual([]);
      expect(request).toMatchObject({ method: "POST", path: paths[hop] });
      expect(request!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(Number(request!.headers["content-length"])).toBe(Buffer.byteLength(request!.body));
      // Byte for byte what the bundled builder composes from the two preferred R0 rows.
      expect(request!.body).toBe(expected[hop]);
      const keys = [...new URLSearchParams(request!.body).keys()];
      expect([...new Set(keys.map((key) => key.replace(/\[\d+\]/g, "[n]")))]).toEqual(
        classification[hop].map((field) => field.key),
      );
      expect(keys.every((key) => !/\[\d+\]/.test(key) || /^data\[[01]\]\[\w+\]$/.test(key))).toBe(true);
    }
    for (const request of s.portal.seen)
      for (const name of ["cookie", "authorization"]) expect(request.headers[name]).toBeUndefined();
    expect([...s.worker.touched].sort()).toEqual(["debugger", "runtime", "tabs"]);

    // The receipt holds field keys, shapes, sizes, digests and timings: no cell, continuation or file name.
    const receipt = result.receipt;
    expect(receipt.pageOrigin.forms).toEqual(
      mutationHops.map((hop) => ({ hop, fields: classification[hop].map((field) => field.key) })),
    );
    expect(decodeCaptureReceipt(receipt)).toEqual(receipt);
    const cells = new Set(
      [...stagedRows, ...composedRows]
        .flatMap((item) => Object.values(item))
        .filter(Boolean)
        .concat(String(defaultContinuation.value), filename),
    );
    // Numbers in a receipt are only statuses, sizes, durations and the schema version.
    for (const leaf of leaves(receipt)) if (typeof leaf === "string") expect(cells.has(leaf)).toBe(false);
    expect(JSON.stringify(receipt)).not.toMatch(/Harness|8527463|8527473|7000001|stg_QX7|founder-|page-value/);
  });

  it("runs one batch per worker: a second command while running or after completion sends nothing", async () => {
    const s = await scenario();
    expect(await s.worker.send("run-batch")).toEqual({ state: "stopped", reason: "probe-not-attached" });
    expect(s.portal.seen).toEqual([]);
    expect(await s.worker.send("start")).toEqual({ state: "capturing", tabId: 7 });
    await s.worker.pageOriginCanary();

    const first = s.worker.send("run-batch");
    expect(await s.worker.send("run-batch")).toEqual({ state: "stopped", reason: "batch-in-progress" });
    expect((await first).state).toBe("batch-complete");
    expect(s.portal.hops()).toEqual(hops);
    expect(await s.worker.send("run-batch")).toEqual({ state: "stopped", reason: "batch-already-run" });
    await settle();
    expect(s.portal.hops()).toEqual(hops);
  });
});
