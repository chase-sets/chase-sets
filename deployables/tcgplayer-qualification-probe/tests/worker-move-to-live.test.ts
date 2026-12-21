import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  decodeTcgplayerMoveToLiveQualification,
  stagedImportQualifiedReadPath,
  tcgplayerLaneDefaults,
  tcgplayerLiveExportAuthority,
} from "../src/channels";
import { moveToLiveQualificationFromCapture } from "../src/move-to-live-capture";
import {
  decodeMoveCaptureReceipt,
  moveRunConfirmations,
  moveRunSteps,
  type MoveRunStep,
} from "../src/move-to-live-receipt";
import {
  buildProbe,
  clearWorkerGlobals,
  fakeClock,
  loadWorker,
  removeProbeBuild,
  type ClockState,
  type Storage,
} from "./support/worker-harness";

// The Move to Live run against a loopback portal that keeps Live and Staged state: an upload is pending in
// Staged once finalized, and a move publishes the named upload's rows to Live.

const JOURNAL_KEY = "qualificationProbeMoveToLive";
const SPACING_MS = tcgplayerLaneDefaults.store.delay;
const COOLDOWN_MS = Math.max(tcgplayerLaneDefaults.store.maxDelay, tcgplayerLaneDefaults.store.rateLimitCooldownMs);
const header = [...tcgplayerLiveExportAuthority.header];
const livePath = "/Admin/Pricing/DownloadMyExportCSV?type=Pricing";
const writePaths = {
  initialize: "/admin/pricing/initializeexportcsv",
  upload: "/admin/pricing/uploadexportcsv",
  finalize: "/admin/pricing/finalizeexportcsv",
  move: "/admin/pricing/movetolive",
} as const;
type WriteHop = keyof typeof writePaths;
type PortalHop = "liveRead" | "stagedRead" | WriteHop;
const writeHops = Object.keys(writePaths) as WriteHop[];

type Listing = { id: string; name: string; quantity: number; price: number };
const listings = (): Listing[] => [
  { id: "7000001", name: "Decoy", quantity: 9, price: 333 },
  { id: "8527463", name: "Onyx", quantity: 4, price: 20 },
  { id: "8527473", name: "Jasper", quantity: 6, price: 149 },
  { id: "7000002", name: "Single", quantity: 1, price: 99 },
];
const exportPrice = (minor: number) => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}00`;
const line = (item: Listing, quantity: number, add: number, price: number) =>
  [
    item.id,
    "Harness Line Quartz",
    `Harness Set ${item.name}`,
    `Harness Card ${item.name}`,
    "",
    `H-${item.id.slice(-3)}`,
    "Harness Mythic",
    "Harness Near Mint Foil",
    "7.7700",
    "",
    "6.6600",
    "5.5500",
    String(quantity),
    String(add),
    exportPrice(price),
    "",
  ].join(",");
const csv = (lines: readonly string[]) => `${[header.join(","), ...lines].join("\r\n")}\r\n`;
const baselineCsv = csv(listings().map((item) => line(item, item.quantity, 0, item.price)));
const firstUploadId = 73_110_001;
/** Anything a seller row, an issued identifier or a file name would leave behind. */
const privateValues = /Harness|8527463|8527473|7000001|7000002|7000003|C-4401|7311000|founder-move/;

type Reply = (res: ServerResponse, req: IncomingMessage) => void;
const json =
  (body: unknown, status = 200, contentType = "application/json; charset=utf-8"): Reply =>
  (res) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(text) });
    res.end(text);
  };
const text =
  (body: string, contentType: string, status = 200): Reply =>
  (res) => {
    res.writeHead(status, { "Content-Type": contentType, "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  };
const redirect: Reply = (res) => {
  res.writeHead(302, { Location: "/login?returnUrl=Harness", "Content-Length": 0 });
  res.end();
};
/** The request arrived whole and no response byte ever follows; the connection stays open. */
const hung: Reply = () => {};
/** The request arrived whole, then the connection dies before any response byte. */
const lost: Reply = (_res, req) => {
  req.socket.destroy();
};
const signIn = text("<html><body>Sign in to Harness</body></html>", "text/html; charset=utf-8");

type Fault = Readonly<{
  hop: PortalHop;
  /** The 1-based occurrence of the hop the fault answers. */
  nth: number;
  reply: Reply;
  /** The portal still does what the request asked before answering this way. */
  effect?: boolean;
}>;
type PortalOptions = Readonly<{
  faults?: readonly Fault[];
  /** A move publishes every pending upload, not only the one it names. */
  moveScope?: "named" | "all";
  /** The move answer lists every row it published, or only the named upload's. */
  acknowledge?: "published" | "named";
  /** The first move publishes only the first row of its upload; the rest stays pending in Staged. */
  partialFirstMove?: boolean;
  /** A positive move answer that changes nothing on Live. */
  applyMoves?: boolean;
  /** Live reads after a move that still show the old values. */
  staleLiveReads?: number;
  /** Staged reads after a finalize or a move that still show what Staged held before it. */
  staleStagedReads?: number;
  /** Another row is waiting in Staged that the run never staged. */
  otherPending?: boolean;
  /** A row with nothing pending whose Staged total is not its Live quantity. */
  stagedTotalOff?: boolean;
  /** The 1-based Staged reads that show such a row, as a sale between a Live and a Staged read would. */
  stagedTotalOffReads?: readonly number[];
  /**
   * The seller also holds a custom listing. Both exports carry it; "pending" has a delta waiting in Staged
   * and "staged-only" is left out of Live.
   */
  customListing?: "clean" | "pending" | "staged-only";
  /** Staged leaves out a row Live holds, holds a row Live does not, or shows a row with an empty total. */
  stagedDefect?: "row-missing" | "row-extra" | "total-blank";
  /** The 1-based Staged read from which the defect shows; the first when absent. */
  stagedDefectFrom?: number;
  /** Runs while the hop's request is in flight, before the portal answers it. */
  during?: (hop: PortalHop, nth: number) => unknown;
  storage?: Storage;
}>;
const latency: Readonly<Record<PortalHop, number>> = {
  liveRead: 900,
  stagedRead: 1100,
  initialize: 100,
  upload: 180,
  finalize: 300,
  move: 700,
};
type Seen = Readonly<{
  hop: PortalHop | "other";
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  startedMono: number;
}>;
type PortalUpload = {
  id: string;
  rows: { id: string; add: number; price: number }[];
  finalized: boolean;
  moved: boolean;
};

async function startPortal(time: ClockState, options: PortalOptions) {
  const truth = new Map(listings().map((item) => [item.id, item]));
  const shown = new Map(listings().map((item) => [item.id, { quantity: item.quantity, price: item.price }]));
  const lagging: { remaining: number; apply: () => void }[] = [];
  const uploads: PortalUpload[] = [];
  const seen: Seen[] = [];
  const counts = new Map<string, number>();
  const pendingFor = (id: string) =>
    uploads
      .filter((upload) => upload.finalized && !upload.moved)
      .flatMap((upload) => upload.rows.filter((row) => row.id === id));
  const custom: Listing = { id: "C-4401", name: "Bespoke", quantity: 3, price: 500 };
  const liveCsv = () => {
    for (const entry of lagging.splice(0)) {
      if (entry.remaining === 0) entry.apply();
      else lagging.push({ ...entry, remaining: entry.remaining - 1 });
    }
    return csv([
      ...[...truth.values()].map((item) => line(item, shown.get(item.id)!.quantity, 0, shown.get(item.id)!.price)),
      ...(options.customListing && options.customListing !== "staged-only"
        ? [line(custom, custom.quantity, 0, custom.price)]
        : []),
    ]);
  };
  let staleStaged: { remaining: number; text: string } | null = null;
  const stagedCsv = (): string => {
    if (staleStaged && staleStaged.remaining > 0) {
      staleStaged.remaining -= 1;
      return staleStaged.text;
    }
    staleStaged = null;
    return currentStagedCsv();
  };
  /** Staged goes on showing what it held until this many reads have passed. */
  const lagStaged = () => {
    if (options.staleStagedReads) staleStaged = { remaining: options.staleStagedReads, text: currentStagedCsv() };
  };
  const currentStagedCsv = () => {
    const defect = (counts.get("stagedRead") ?? 0) >= (options.stagedDefectFrom ?? 1) ? options.stagedDefect : null;
    const lines = [...truth.values()]
      .filter((item) => !(defect === "row-missing" && item.name === "Decoy"))
      .map((item) => {
        const pending = pendingFor(item.id);
        let add = pending.reduce((sum, row) => sum + row.add, 0);
        let total = item.quantity + add;
        if (options.otherPending && item.name === "Decoy") {
          add += 2;
          total += 2;
        }
        const off = options.stagedTotalOff || options.stagedTotalOffReads?.includes(counts.get("stagedRead") ?? 0);
        if (off && item.name === "Decoy") total += 1;
        const cells = line(item, total, add, pending.at(-1)?.price ?? item.price).split(",");
        if (defect === "total-blank" && item.name === "Decoy") cells[header.indexOf("Total Quantity")] = "";
        return cells.join(",");
      });
    if (options.customListing === "clean" || options.customListing === "staged-only")
      lines.push(line(custom, custom.quantity, 0, custom.price));
    if (options.customListing === "pending") lines.push(line(custom, custom.quantity + 2, 2, custom.price));
    if (defect === "row-extra") lines.push(line({ ...custom, id: "7000003", name: "Stray" }, 2, 0, 250));
    return csv(lines);
  };
  let published = 0;
  const publish = (upload: PortalUpload) => {
    published += 1;
    const rows = options.partialFirstMove && published === 1 ? upload.rows.splice(0, 1) : upload.rows;
    if (rows === upload.rows) upload.moved = true;
    if (options.applyMoves === false) return;
    for (const row of rows) {
      const item = truth.get(row.id)!;
      item.quantity += row.add;
      item.price = row.price;
      const value = { quantity: item.quantity, price: item.price };
      lagging.push({ remaining: options.staleLiveReads ?? 0, apply: () => shown.set(row.id, value) });
    }
  };
  const act: Record<PortalHop, (form: URLSearchParams) => Reply> = {
    liveRead: () => text(liveCsv(), "text/csv; charset=utf-8"),
    stagedRead: () => text(stagedCsv(), "text/csv; charset=utf-8"),
    initialize: () => {
      const upload = { id: String(firstUploadId + uploads.length), rows: [], finalized: false, moved: false };
      uploads.push(upload);
      return json({ StagedPricingUploadId: Number(upload.id) });
    },
    upload: (form) => {
      const upload = uploads.find((candidate) => candidate.id === form.get("stagedPricingUploadId"));
      if (!upload) return json({ Success: false, Messages: ["Harness has no such upload"] });
      for (let index = 0; form.has(`data[${index}][ProductConditionId]`); index += 1)
        upload.rows.push({
          id: form.get(`data[${index}][ProductConditionId]`)!,
          add: Number(form.get(`data[${index}][AddToQuantity]`)),
          price: Math.round(Number(form.get(`data[${index}][MyPrice]`)) * 100),
        });
      return json({
        Success: true,
        Messages: [],
        StagedPricingUploadId: Number(upload.id),
        SuccessfulProductCount: upload.rows.length,
        DecommissionedProductErrors: [],
      });
    },
    finalize: (form) => {
      const upload = uploads.find((candidate) => candidate.id === form.get("stagedPricingUploadId"));
      if (!upload) return json({ success: false });
      lagStaged();
      upload.finalized = true;
      return json({ success: true });
    },
    move: (form) => {
      const named = uploads.find((candidate) => candidate.id === form.get("stagedPricingUploadId"));
      if (!named || !named.finalized || named.moved) return json({ Success: [], Update: [], Warning: [], Error: [] });
      const moved =
        options.moveScope === "all" ? uploads.filter((upload) => upload.finalized && !upload.moved) : [named];
      const listed = (options.acknowledge === "published" ? moved : [named]).flatMap((upload) => [...upload.rows]);
      lagStaged();
      for (const upload of moved) publish(upload);
      return json({
        Success: listed.map((row) => ({ ProductConditionId: Number(row.id) })),
        Update: [],
        Warning: [],
        Error: [],
      });
    },
  };
  const hopFor = (method: string, path: string): PortalHop | "other" => {
    if (method === "GET" && path === livePath) return "liveRead";
    if (method === "GET" && path === stagedImportQualifiedReadPath) return "stagedRead";
    if (method === "POST") return writeHops.find((hop) => writePaths[hop] === path) ?? "other";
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
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ hop, method, path, headers: req.headers, body, startedMono: time.mono });
      if (hop === "other") return text("followed", "text/plain")(res, req);
      const nth = (counts.get(hop) ?? 0) + 1;
      counts.set(hop, nth);
      // The portal's processing time is the only thing that moves the worker clock during a request.
      time.mono += latency[hop];
      const fault = options.faults?.find((candidate) => candidate.hop === hop && candidate.nth === nth);
      const reply = !fault || fault.effect ? act[hop](new URLSearchParams(body)) : null;
      await options.during?.(hop, nth);
      (fault?.reply ?? reply!)(res, req);
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    uploads,
    hops: () => seen.map((item) => item.hop),
    of: (hop: PortalHop) => seen.filter((item) => item.hop === hop),
    writes: () => seen.filter((item) => item.method !== "GET").map((item) => item.hop),
    live: () => [...truth.values()].map((item) => ({ id: item.id, quantity: item.quantity, price: item.price })),
    pending: () => uploads.filter((upload) => upload.finalized && !upload.moved).length,
    /** Net pending delta in Staged over every row. */
    pendingDelta: () =>
      [...truth.keys()].reduce((sum, id) => sum + pendingFor(id).reduce((rows, row) => rows + row.add, 0), 0),
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

type Result = Readonly<Record<string, unknown>>;
const closers: (() => Promise<void>)[] = [];
async function scenario(options: PortalOptions = {}) {
  const time = fakeClock();
  const portal = await startPortal(time.state, options);
  closers.push(portal.close);
  const storage = options.storage ?? { data: {}, failGet: false, failSet: false };
  const start = async () => {
    const worker = await loadWorker(portal.origin, time.clock, storage);
    const port = worker.connect();
    /** The options page's step control: the step, its typed phrase and the Live baseline over the open port. */
    const begin = (name: MoveRunStep, overrides: Record<string, unknown> = {}) => {
      port.send({
        type: "run-move-step",
        step: name,
        confirmation: moveRunConfirmations[name],
        baseline: baselineCsv,
        ...overrides,
      });
      return port.next().then((message) => {
        expect(message.type).toBe("move-step-result");
        return message.result as Result;
      });
    };
    return {
      ...worker,
      port,
      step: begin,
      status: async () => (await worker.send({ type: "status" })).moveToLive as Result,
      receipt: async () => (await worker.send({ type: "move-receipt" })).receipt,
    };
  };
  return { time: time.state, portal, storage, worker: await start(), restart: start };
}
type Scenario = Awaited<ReturnType<typeof scenario>>;
const settle = () => new Promise((done) => setTimeout(done, 40));
/** Resolves once the portal has received this many requests of the hop. */
async function arrived(s: Scenario, hop: PortalHop, count = 1) {
  for (let turn = 0; turn < 400 && s.portal.of(hop).length < count; turn += 1)
    await new Promise((done) => setTimeout(done, 5));
  expect(s.portal.of(hop)).toHaveLength(count);
}
const complete = (
  step: MoveRunStep,
  rows: readonly string[],
  uploadsStaged: number,
  next: string | null,
  window = "open",
  unresolvedUploads = 0,
) => ({ state: "step-complete", run: "move-to-live", step, rows, uploadsStaged, unresolvedUploads, next, window });
const stopped = (
  step: MoveRunStep,
  reason: string,
  lastHop: PortalHop | null,
  writeSent: "yes" | "no",
  rows: readonly string[] | null,
) => ({
  state: "stopped",
  run: "move-to-live",
  step,
  reason,
  lastHop,
  writeSent,
  outcome: writeSent === "yes" ? "outcome-unknown" : "refused",
  rows,
});
const refusal = (reason: string) => ({ state: "stopped", run: "move-to-live", reason });
const baselineLive = listings().map(({ id, quantity, price }) => ({ id, quantity, price }));
const stageHops: readonly PortalHop[] = ["initialize", "upload", "finalize"];
const stageCanaryHops: readonly PortalHop[] = ["liveRead", "stagedRead", ...stageHops, "stagedRead"];
const moveHops: readonly PortalHop[] = ["liveRead", "stagedRead", "move", "liveRead", "stagedRead"];
const stageRestoreHops: readonly PortalHop[] = ["liveRead", "stagedRead", ...stageHops, ...stageHops, "stagedRead"];
const pending = ["canary-pending", "canary-pending"];
const onLive = ["canary-live", "canary-live"];
/** Runs the window through the canary move, which every restore scenario starts from. */
async function throughCanaryMove(s: Scenario) {
  expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
  expect(await s.worker.step("move-canary")).toEqual(complete("move-canary", onLive, 0, "stage-restore"));
}
/** Stages and moves the restore of both rows, one upload at a time, and proves Live is the baseline again. */
async function restoreBoth(s: Scenario) {
  expect(await s.worker.step("stage-restore")).toEqual(
    complete("stage-restore", ["restore-pending", "restore-pending"], 2, "move-restore"),
  );
  expect(await s.worker.step("move-restore")).toEqual(
    complete("move-restore", ["clean", "restore-pending"], 0, "move-restore"),
  );
  expect(await s.worker.step("move-restore")).toEqual(
    complete("move-restore", ["clean", "clean"], 0, null, "restored"),
  );
  expect(s.portal.live()).toEqual(baselineLive);
  expect(s.portal.pending()).toBe(0);
}
/** Every write the portal received was sent once: no upload was initialized, finalized or moved twice. */
function expectNoRepeatedWrite(s: Scenario) {
  const ids = (hop: WriteHop) =>
    s.portal.of(hop).map((item) => new URLSearchParams(item.body).get("stagedPricingUploadId"));
  for (const hop of ["upload", "finalize", "move"] as const) expect(new Set(ids(hop)).size).toBe(ids(hop).length);
  const names = s.portal.of("initialize").map((item) => new URLSearchParams(item.body).get("filename"));
  expect(new Set(names).size).toBe(names.length);
}

let buildDir = "";
beforeAll(async () => {
  buildDir = await buildProbe();
}, 120_000);
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  clearWorkerGlobals();
});
afterAll(removeProbeBuild);

describe("Move to Live qualification run against a loopback portal", () => {
  it("stages the canary, moves it, restores each row with its own move and leaves a receipt that converts", async () => {
    const s = await scenario();
    await throughCanaryMove(s);
    expect(s.portal.live()).toEqual([
      { id: "7000001", quantity: 9, price: 333 },
      { id: "8527463", quantity: 3, price: 21 },
      { id: "8527473", quantity: 5, price: 150 },
      { id: "7000002", quantity: 1, price: 99 },
    ]);
    await restoreBoth(s);
    expect(s.portal.hops()).toEqual([...stageCanaryHops, ...moveHops, ...stageRestoreHops, ...moveHops, ...moveHops]);
    expectNoRepeatedWrite(s);
    // Three moves, each naming one upload the run staged itself, in the founder app's form and the product's type.
    const moves = s.portal.of("move");
    expect(moves.map((item) => item.body)).toEqual(
      [0, 1, 2].map((index) => `scope=3&connectionId=&stagedPricingUploadId=${firstUploadId + index}&type=Pricing`),
    );
    for (const item of moves)
      expect(item.headers["content-type"]).toBe("application/x-www-form-urlencoded; charset=UTF-8");
    // The canary is both rows at quantity -1 and price +$0.01; each restore is one row at +1 and its baseline price.
    const rows = s.portal.uploads.map((upload) => upload.rows);
    expect(rows).toEqual([
      [
        { id: "8527463", add: -1, price: 21 },
        { id: "8527473", add: -1, price: 150 },
      ],
      [{ id: "8527463", add: 1, price: 20 }],
      [{ id: "8527473", add: 1, price: 149 }],
    ]);
    // Requests start at least the store throttle apart, across steps too.
    const starts = s.portal.seen.map((item) => item.startedMono);
    for (let index = 1; index < starts.length; index += 1)
      expect(starts[index]! - starts[index - 1]!).toBeGreaterThanOrEqual(SPACING_MS);
    expect(SPACING_MS).toBe(2000);
    // Every request ran under its own time limit and none ran out; the worker was held awake during each step.
    expect(s.time.deadlines.map((deadline) => deadline.ms)).toEqual(
      s.portal.hops().map((hop) => (hop.endsWith("Read") ? 180_000 : hop === "move" ? 30_000 : 20_000)),
    );
    expect(s.time.deadlines.some((deadline) => deadline.armed || deadline.fired)).toBe(false);
    expect(s.time.repeats).toHaveLength(5);
    expect(s.time.repeats.every((repeat) => !repeat.active && repeat.ms === 20_000)).toBe(true);

    const receipt = await s.worker.receipt();
    expect(decodeMoveCaptureReceipt(receipt)).toEqual(receipt);
    const closed = decodeMoveCaptureReceipt(receipt);
    expect(closed.endState).toBe("restored");
    expect(closed.requestSpacingMs).toBe(SPACING_MS);
    expect(closed.hops.map((hop) => hop.hop)).toEqual(s.portal.hops());
    expect(closed.hops.every((hop) => hop.status === 200 && hop.redirected === "no")).toBe(true);
    expect(closed.hops.filter((hop) => hop.hop === "liveRead").every((hop) => hop.records === 4)).toBe(true);
    expect(closed.stagedTotalTracksLive).toEqual({ beforeAnyWrite: "yes", rowsCompared: 4, rowsDiffering: 0 });
    const acknowledgement = (uploadSkus: number) => ({
      shape: "outcome-lists",
      lists: [
        { key: "Success", items: uploadSkus, uploadSkus, itemFields: [{ key: "ProductConditionId", kind: "number" }] },
        { key: "Update", items: 0, uploadSkus: 0, itemFields: [] },
        { key: "Warning", items: 0, uploadSkus: 0, itemFields: [] },
        { key: "Error", items: 0, uploadSkus: 0, itemFields: [] },
      ],
      skuField: "ProductConditionId",
      foreignItems: 0,
    });
    const applied = {
      verdict: "applied",
      reads: 1,
      // The Live read that showed the move started one spacing after the move did, which took 700 ms.
      visibleAfterAckMs: { readStarted: SPACING_MS - latency.move, readCompleted: SPACING_MS - latency.move + 900 },
      quantity: "basis-plus-delta",
      price: "upload-price",
      rowsChangedElsewhere: 0,
    };
    expect(closed.moves).toMatchObject([
      {
        upload: "canary",
        rows: 2,
        acknowledgement: acknowledgement(2),
        live: applied,
        otherPendingUpload: "none-pending",
      },
      {
        upload: "restore",
        rows: 1,
        acknowledgement: acknowledgement(1),
        live: applied,
        otherPendingUpload: "stayed-staged",
      },
      {
        upload: "restore",
        rows: 1,
        acknowledgement: acknowledgement(1),
        live: applied,
        otherPendingUpload: "none-pending",
      },
    ]);
    expect(closed.moves.every((move) => move.stagedAfter === "tracks-live" && move.answer?.status === 200)).toBe(true);

    // The receipt converts to the record the product decodes, and that record decodes again from plain JSON.
    const { qualification, review } = moveToLiveQualificationFromCapture(JSON.parse(JSON.stringify(receipt)));
    expect(decodeTcgplayerMoveToLiveQualification(JSON.parse(JSON.stringify(qualification)))).toEqual(qualification);
    expect(qualification).toMatchObject({
      source: "founder-session",
      providerBuild: "unobserved",
      scope: "named-upload",
      quantity: "additive-at-move",
      stagedTotalTracksLive: true,
      form: [
        { key: "scope", value: { kind: "literal", value: "3" } },
        { key: "connectionId", value: { kind: "literal", value: "" } },
        { key: "stagedPricingUploadId", value: { kind: "upload-id" } },
        { key: "type", value: { kind: "literal", value: "Pricing" } },
      ],
      hops: { move: { maximumDurationMs: 700 }, liveRead: { maximumDurationMs: 900 } },
      acknowledgement: {
        status: 200,
        contentType: "application/json",
        outcomeLists: ["Success", "Update", "Warning", "Error"],
        refusalLists: ["Update", "Warning", "Error"],
        skuField: "ProductConditionId",
      },
      liveVisibleWithinMs: SPACING_MS - latency.move,
      liveReadback: { header, maxRecords: 8 },
    });
    expect(review).toEqual({
      moves: 3,
      liveReads: 8,
      stepsArmedAgain: 0,
      rowsChangedElsewhere: 0,
      listsNeverFilled: 3,
    });

    // Nothing private reaches a result, the receipt or the status. The journal alone keeps the upload identifiers.
    const status = await s.worker.status();
    expect(status).toEqual({
      state: "idle",
      uploads: [
        { purpose: "canary", rows: 2, stage: "verified", move: "applied", superseded: false },
        { purpose: "restore", rows: 1, stage: "verified", move: "applied", superseded: false },
        { purpose: "restore", rows: 1, stage: "verified", move: "applied", superseded: false },
      ],
      unresolvedUploads: 0,
      hops: 30,
      window: "restored",
    });
    expect(JSON.stringify([receipt, status])).not.toMatch(privateValues);
    const journal = s.storage.data[JOURNAL_KEY] as { uploads: { id: string }[] };
    expect(Object.keys(s.storage.data)).toEqual([JOURNAL_KEY]);
    expect(journal.uploads.map((upload) => upload.id)).toEqual([0, 1, 2].map((index) => String(firstUploadId + index)));
    expect(
      JSON.stringify({ ...journal, uploads: journal.uploads.map((upload) => ({ ...upload, id: null })) }),
    ).not.toMatch(privateValues);

    // A window that is over stays over: no step sends another write.
    const sent = s.portal.writes().length;
    expect(await s.worker.step("stage-canary")).toEqual(refusal("canary-already-staged"));
    expect(await s.worker.step("move-canary")).toEqual(refusal("canary-already-moved"));
    expect(await s.worker.step("move-restore")).toEqual(refusal("no-restore-upload-ready"));
    expect(await s.worker.step("stage-restore")).toEqual(
      complete("stage-restore", ["clean", "clean"], 0, null, "restored"),
    );
    expect(s.portal.writes()).toHaveLength(sent);
  });

  it("ships an options page that arms each step's button only with that step's phrase", async () => {
    const html = (await readFile(join(buildDir, "options.html"), "utf8")).replace(/\s+/g, " ");
    const page = (await readFile(join(buildDir, "options.js"), "utf8")).replace(/\s+/g, " ");
    const worker = await readFile(join(buildDir, "worker.js"), "utf8");
    const runtime = await readFile(join(buildDir, "product-runtime.js"), "utf8");
    const buttons = [...html.matchAll(/<button id="\w+" data-step="([a-z-]+)" data-phrase="([A-Z ]+)" disabled>/g)];
    expect(buttons.map((match) => [match[1], match[2]])).toEqual(
      moveRunSteps.map((step) => [step, moveRunConfirmations[step]]),
    );
    for (const step of moveRunSteps) {
      expect(html).toContain(`(type ${moveRunConfirmations[step]})`);
      expect(runtime).toContain(`"${moveRunConfirmations[step]}"`);
    }
    // A step's button is enabled only while the Live export is chosen and exactly its own phrase is typed.
    expect(page).toContain(
      "button.disabled = !(port && moveBaseline.files?.length === 1 && moveConfirmation.value === button.dataset.phrase);",
    );
    expect(page).toContain(
      'port?.postMessage({ type: "run-move-step", step: button.dataset.step, confirmation: typed, baseline: text });',
    );
    expect(html).toContain("No write is ever sent twice.");
    // The worker spells out the run's two paths and loads only when they are the product's own.
    expect(worker).toContain(`const LIVE_READ_PATH = "${livePath}";`);
    expect(worker).toContain(`const MOVE_PATH = "${writePaths.move}";`);
    expect(worker).toContain('throw new Error("move-run-paths-changed");');
    // Every request of the run goes to one of six named addresses, without following a redirect or a cache.
    expect(worker.match(/fetch\(moveRunUrls\[kind\]/g)).toHaveLength(1);
    expect(worker).toMatch(
      /fetch\(moveRunUrls\[kind\], \{[\s\S]*?credentials: "include",\s+redirect: "manual",\s+cache: "no-store",/,
    );
  });

  it("sends nothing for a step whose own phrase was not typed, or without the open options page", async () => {
    const s = await scenario();
    for (const step of moveRunSteps) {
      for (const confirmation of [
        undefined,
        "",
        moveRunConfirmations[step].toLowerCase(),
        `${moveRunConfirmations[step]} `,
        "RUN ONE BATCH",
        "RUN READ ONLY",
        ...moveRunSteps.filter((other) => other !== step).map((other) => moveRunConfirmations[other]),
      ])
        expect(await s.worker.step(step, { confirmation })).toEqual(refusal("confirmation-required"));
      expect(
        await s.worker.send({
          type: "run-move-step",
          step,
          confirmation: moveRunConfirmations[step],
          baseline: baselineCsv,
        }),
      ).toEqual({
        state: "stopped",
        reason: "options-page-required",
      });
    }
    expect(await s.worker.step("stage-canary", { step: "move-everything" })).toEqual(refusal("unknown-step"));
    expect(await s.worker.step("stage-canary", { baseline: undefined })).toEqual(refusal("baseline-required"));
    expect(await s.worker.step("stage-canary", { baseline: "TCGplayer Id\r\n1\r\n" })).toEqual(
      refusal("baseline-unreadable"),
    );
    const oneEligible = csv(listings().map((item) => line(item, item.name === "Onyx" ? 4 : 1, 0, item.price)));
    expect(await s.worker.step("stage-canary", { baseline: oneEligible })).toEqual(
      refusal("two-eligible-rows-required"),
    );
    // A port that is not the options page's is closed and cannot run a step.
    const stray = s.worker.connect("another-port");
    stray.send({
      type: "run-move-step",
      step: "stage-canary",
      confirmation: moveRunConfirmations["stage-canary"],
      baseline: baselineCsv,
    });
    await settle();
    expect(s.portal.seen).toEqual([]);
    expect(s.storage.data).toEqual({});
    expect(await s.worker.receipt()).toBeNull();
  });

  it("admits each step only in its place, so no upload is staged or moved out of order or twice", async () => {
    const s = await scenario();
    expect(await s.worker.step("move-canary")).toEqual(refusal("canary-not-staged"));
    expect(await s.worker.step("stage-restore")).toEqual(refusal("canary-not-staged"));
    expect(await s.worker.step("move-restore")).toEqual(refusal("no-restore-upload-ready"));
    expect(s.portal.seen).toEqual([]);
    expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
    expect(await s.worker.step("stage-canary")).toEqual(refusal("canary-already-staged"));
    expect(await s.worker.step("move-restore")).toEqual(refusal("no-restore-upload-ready"));
    // Another baseline cannot be swapped in once an upload exists: restore returns to the first one.
    const other = csv(listings().map((item) => line(item, item.quantity + 1, 0, item.price)));
    expect(await s.worker.step("move-canary", { baseline: other })).toEqual(refusal("baseline-changed"));
    expect(s.portal.hops()).toEqual(stageCanaryHops);
    expect(await s.worker.step("move-canary")).toEqual(complete("move-canary", onLive, 0, "stage-restore"));
    expect(await s.worker.step("move-canary")).toEqual(refusal("canary-already-moved"));
    expect(await s.worker.step("move-restore")).toEqual(refusal("no-restore-upload-ready"));
    expect(s.portal.of("move")).toHaveLength(1);
    await restoreBoth(s);
    expectNoRepeatedWrite(s);
  });

  it("stops before any write when a read is redirected, refused or unreadable, and the step can be armed again", async () => {
    const cases: readonly [Fault, string, string][] = [
      [{ hop: "liveRead", nth: 1, reply: redirect }, "live-read-redirected", "redirect"],
      [{ hop: "liveRead", nth: 1, reply: text("Harness is busy", "text/plain", 503) }, "live-read-refused", "status"],
      [{ hop: "liveRead", nth: 1, reply: signIn }, "live-read-refused", "sign-in page"],
      [
        { hop: "liveRead", nth: 1, reply: text("TCGplayer Id,Harness\r\n1,2\r\n", "text/csv") },
        "live-read-unreadable",
        "header",
      ],
      [{ hop: "stagedRead", nth: 1, reply: redirect }, "staged-read-redirected", "redirect"],
      [{ hop: "stagedRead", nth: 1, reply: signIn }, "staged-read-refused", "sign-in page"],
      [
        { hop: "stagedRead", nth: 1, reply: text("Harness,Other\r\n1,2\r\n", "text/csv") },
        "staged-read-unreadable",
        "header",
      ],
    ];
    for (const [fault, reason, label] of cases) {
      const s = await scenario({ faults: [fault] });
      const result = await s.worker.step("stage-canary");
      expect(result, label).toEqual(stopped("stage-canary", reason, fault.hop, "no", null));
      expect(s.portal.writes(), label).toEqual([]);
      expect(JSON.stringify([result, await s.worker.receipt(), await s.worker.status(), s.storage.data])).not.toMatch(
        privateValues,
      );
      const before = s.portal.seen.length;
      // Nothing was staged, so the same step may be armed again; it waits the long spacing after a refused answer.
      expect(await s.worker.step("stage-canary"), label).toEqual(complete("stage-canary", pending, 1, "move-canary"));
      if (fault.reply !== signIn && !reason.endsWith("unreadable"))
        expect(s.portal.seen[before]!.startedMono - s.portal.seen[before - 1]!.startedMono).toBeGreaterThanOrEqual(
          COOLDOWN_MS,
        );
    }
    expect(COOLDOWN_MS).toBe(10_000);
  });

  it("stops before any write when Staged holds a row the run did not stage or does not track Live", async () => {
    const waiting = await scenario({ otherPending: true });
    expect(await waiting.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "staged-has-other-pending-rows", "stagedRead", "no", ["clean", "clean"]),
    );
    expect(waiting.portal.writes()).toEqual([]);
    // A Live export older than a sale on a canary row is not the baseline restore would return to.
    const stale = csv(listings().map((item) => line(item, item.name === "Onyx" ? 5 : item.quantity, 0, item.price)));
    expect(await waiting.worker.step("stage-canary", { baseline: stale })).toEqual(
      stopped("stage-canary", "live-baseline-mismatch", "stagedRead", "no", ["clean", "clean"]),
    );
    expect(waiting.portal.writes()).toEqual([]);
    const off = await scenario({ stagedTotalOff: true });
    expect(await off.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "staged-total-not-tracking-live", "stagedRead", "no", ["clean", "clean"]),
    );
    expect(off.portal.writes()).toEqual([]);
    expect(decodeMoveCaptureReceipt(await off.worker.receipt()).stagedTotalTracksLive).toEqual({
      beforeAnyWrite: "no",
      rowsCompared: 4,
      rowsDiffering: 1,
    });
  });

  it("stops every step before it writes while a row with nothing pending does not show its Live quantity", async () => {
    // The Staged reads a sale fell before: the move of the canary, the staging of the restore and a restore
    // move each wait for reads that agree. Armed again, each goes on, and the window still converts.
    const s = await scenario({ stagedTotalOffReads: [3, 6, 9] });
    expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
    expect(await s.worker.step("move-canary")).toEqual(
      stopped("move-canary", "staged-total-not-tracking-live", "stagedRead", "no", pending),
    );
    expect(s.portal.of("move")).toHaveLength(0);
    expect(await s.worker.step("move-canary")).toEqual(complete("move-canary", onLive, 0, "stage-restore"));
    expect(await s.worker.step("stage-restore")).toEqual(
      stopped("stage-restore", "staged-total-not-tracking-live", "stagedRead", "no", onLive),
    );
    expect(s.portal.of("initialize")).toHaveLength(1);
    expect(await s.worker.step("stage-restore")).toEqual(
      complete("stage-restore", ["restore-pending", "restore-pending"], 2, "move-restore"),
    );
    expect(await s.worker.step("move-restore")).toEqual(
      stopped("move-restore", "staged-total-not-tracking-live", "stagedRead", "no", [
        "restore-pending",
        "restore-pending",
      ]),
    );
    expect(s.portal.of("move")).toHaveLength(1);
    expect(await s.worker.step("move-restore")).toEqual(
      complete("move-restore", ["clean", "restore-pending"], 0, "move-restore"),
    );
    expect(await s.worker.step("move-restore")).toEqual(
      complete("move-restore", ["clean", "clean"], 0, null, "restored"),
    );
    expect(s.portal.live()).toEqual(baselineLive);
    expectNoRepeatedWrite(s);
    expect(moveToLiveQualificationFromCapture(await s.worker.receipt()).review.stepsArmedAgain).toBe(3);
    // A difference that shows only after an upload does not unprove it: that Staged read is compared with
    // a Live read older than the upload. The next step's own fresh reads decide.
    const after = await scenario({ stagedTotalOffReads: [2] });
    await throughCanaryMove(after);
    // A difference that stays stops every armed write, the restore's too; nothing is sent.
    const stays = await scenario({ stagedTotalOffReads: [3, 4, 5, 6, 7, 8] });
    expect(await stays.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
    for (const step of ["move-canary", "stage-restore", "stage-restore"] as const)
      expect(await stays.worker.step(step)).toEqual(
        stopped(step, "staged-total-not-tracking-live", "stagedRead", "no", pending),
      );
    expect(stays.portal.writes()).toEqual(stageHops);
  });

  it("compares every row of both exports, custom listings included, before any write", async () => {
    // A custom listing with nothing pending is part of both exports and holds nothing up.
    const custom = await scenario({ customListing: "clean" });
    await throughCanaryMove(custom);
    await restoreBoth(custom);
    expect(decodeMoveCaptureReceipt(await custom.worker.receipt()).stagedTotalTracksLive).toEqual({
      beforeAnyWrite: "yes",
      rowsCompared: 5,
      rowsDiffering: 0,
    });
    moveToLiveQualificationFromCapture(await custom.worker.receipt());
    // One with a delta waiting in Staged is another upload's row: a move might publish it.
    const cases: readonly [PortalOptions, string][] = [
      [{ customListing: "pending" }, "staged-has-other-pending-rows"],
      // A Staged export that lacks a row Live holds, or holds one Live does not, is not the whole inventory.
      [{ stagedDefect: "row-missing" }, "live-rows-not-in-staged"],
      [{ stagedDefect: "row-extra" }, "staged-rows-not-on-live"],
      // Named apart: a Live export that leaves custom listings out is a portal fact, not a short export.
      [{ customListing: "staged-only" }, "staged-custom-rows-not-on-live"],
      // A row whose total cannot be read cannot be shown to have nothing pending.
      [{ stagedDefect: "total-blank" }, "staged-row-unreadable"],
    ];
    for (const [options, reason] of cases) {
      const s = await scenario(options);
      const result = await s.worker.step("stage-canary");
      expect(result, reason).toEqual(stopped("stage-canary", reason, "stagedRead", "no", ["clean", "clean"]));
      expect(s.portal.writes(), reason).toEqual([]);
      expect(await s.worker.status(), reason).toMatchObject({ uploads: [] });
      expect(JSON.stringify([result, await s.worker.receipt()]), reason).not.toMatch(privateValues);
    }
    // The same holds at every later step: with the canary staged, no move leaves on such a read.
    for (const stagedDefect of ["row-missing", "row-extra", "total-blank"] as const) {
      const s = await scenario({ stagedDefect, stagedDefectFrom: 3 });
      expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
      const reason = {
        "row-missing": "live-rows-not-in-staged",
        "row-extra": "staged-rows-not-on-live",
        "total-blank": "staged-row-unreadable",
      }[stagedDefect];
      expect(await s.worker.step("move-canary"), stagedDefect).toEqual(
        stopped("move-canary", reason, "stagedRead", "no", pending),
      );
      expect(await s.worker.step("stage-restore"), stagedDefect).toEqual(
        stopped("stage-restore", reason, "stagedRead", "no", pending),
      );
      expect(s.portal.of("move"), stagedDefect).toHaveLength(0);
      expect(s.portal.writes(), stagedDefect).toEqual(stageHops);
    }
    // A row that changes outside the canary while an upload is staged leaves that upload unproven: never moved.
    const late = await scenario({ stagedDefect: "row-missing", stagedDefectFrom: 2 });
    expect(await late.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "non-canary-row-changed", "stagedRead", "yes", pending),
    );
    expect(await late.worker.step("move-canary")).toEqual(refusal("canary-not-movable"));
    expect(late.portal.of("move")).toHaveLength(0);
  });

  it("stops at the first staged write that is not answered as qualified and never sends the next one", async () => {
    const wrongShape = json({ Success: true, Messages: ["Harness says no"] });
    const cases: readonly [Fault, string, readonly WriteHop[]][] = [
      [{ hop: "initialize", nth: 1, reply: redirect }, "initialize-redirected", ["initialize"]],
      [{ hop: "initialize", nth: 1, reply: json({ error: "Harness" }, 500) }, "initialize-refused", ["initialize"]],
      [{ hop: "initialize", nth: 1, reply: signIn }, "initialize-acknowledgement-refused", ["initialize"]],
      [{ hop: "initialize", nth: 1, reply: lost }, "initialize-transport-failed", ["initialize"]],
      [{ hop: "upload", nth: 1, reply: wrongShape }, "upload-acknowledgement-refused", ["initialize", "upload"]],
      [{ hop: "upload", nth: 1, reply: json({ Harness: 1 }, 429) }, "upload-refused", ["initialize", "upload"]],
      [
        { hop: "finalize", nth: 1, reply: json({ success: false }) },
        "finalize-acknowledgement-refused",
        ["initialize", "upload", "finalize"],
      ],
      [{ hop: "finalize", nth: 1, reply: redirect }, "finalize-redirected", ["initialize", "upload", "finalize"]],
    ];
    for (const [fault, reason, sent] of cases) {
      const s = await scenario({ faults: [fault] });
      const result = await s.worker.step("stage-canary");
      expect(result, reason).toEqual(stopped("stage-canary", reason, fault.hop, "yes", ["clean", "clean"]));
      expect(s.portal.writes(), reason).toEqual(sent);
      expect(await s.worker.status(), reason).toMatchObject({
        uploads: [{ purpose: "canary", rows: 2, stage: "started", move: "none", superseded: false }],
        stop: result,
      });
      // The canary was never proven staged, so it can be neither staged again nor moved.
      expect(await s.worker.step("stage-canary"), reason).toEqual(refusal("canary-already-staged"));
      expect(await s.worker.step("move-canary"), reason).toEqual(refusal("canary-not-movable"));
      // Restore is still offered. Nothing reached Staged, so it finds both rows clean and sends no write. Once
      // the rows themselves may have left, the window stays open until something accounts for that upload.
      const rowsSent = sent.includes("upload");
      expect(await s.worker.step("stage-restore"), reason).toEqual(
        complete("stage-restore", ["clean", "clean"], 0, null, rowsSent ? "open" : "restored", rowsSent ? 1 : 0),
      );
      expect(s.portal.writes(), reason).toEqual(sent);
      expect(s.portal.live(), reason).toEqual(baselineLive);
      expect(JSON.stringify([result, await s.worker.receipt(), await s.worker.status()])).not.toMatch(privateValues);
    }
  });

  it("compensates in Staged, without any move, a canary whose staging outcome is unknown", async () => {
    // The portal finalized the canary, then its answer was lost: the canary is waiting in Staged.
    const s = await scenario({ faults: [{ hop: "finalize", nth: 1, reply: hung, effect: true }] });
    const running = s.worker.step("stage-canary");
    await arrived(s, "finalize");
    s.time.expire();
    expect(await running).toEqual(stopped("stage-canary", "finalize-timed-out", "finalize", "yes", ["clean", "clean"]));
    expect(s.portal.pendingDelta()).toBe(-2);
    expect(await s.worker.step("move-canary")).toEqual(refusal("canary-not-movable"));
    expect(await s.worker.step("stage-restore")).toEqual(
      complete("stage-restore", ["clean", "clean"], 1, null, "restored"),
    );
    // One compensation upload returns both rows; it is never moved and nothing reached Live.
    expect(s.portal.uploads[1]!.rows).toEqual([
      { id: "8527463", add: 1, price: 20 },
      { id: "8527473", add: 1, price: 149 },
    ]);
    expect(s.portal.pendingDelta()).toBe(0);
    expect(await s.worker.step("move-restore")).toEqual(refusal("no-restore-upload-ready"));
    expect(s.portal.of("move")).toEqual([]);
    expect(s.portal.live()).toEqual(baselineLive);
    expect(await s.worker.status()).toMatchObject({
      uploads: [
        { purpose: "canary", stage: "resolved", move: "none" },
        { purpose: "compensation", rows: 2, stage: "verified", move: "none" },
      ],
      unresolvedUploads: 0,
      window: "restored",
    });
    // No move was ever proven, so the window cannot qualify anything.
    const receipt = await s.worker.receipt();
    expect(() => moveToLiveQualificationFromCapture(receipt)).toThrow("move-to-live-capture-canary-move");
  });

  it("never sends a move again after an answer that is not the outcome lists, and still restores", async () => {
    const foreign = json({
      Success: [{ ProductConditionId: 8527463 }, { ProductConditionId: 8527473 }, { ProductConditionId: 7000001 }],
      Update: [],
      Warning: [],
      Error: [],
    });
    const missing = json({ Success: [{ ProductConditionId: 8527463 }], Update: [], Warning: [], Error: [] });
    const cases: readonly [Reply, boolean, string, string][] = [
      [redirect, false, "move-redirected", "redirect"],
      [signIn, false, "move-refused", "sign-in page"],
      [json({ Message: "Harness failed" }, 500), false, "move-refused", "status"],
      [json({ Message: "Harness failed" }, 500), true, "move-refused", "status after publishing"],
      [json({ Success: true }), true, "move-acknowledgement-refused", "not lists"],
      [json([{ ProductConditionId: 8527463 }]), true, "move-acknowledgement-refused", "array"],
      [
        json({ Success: [{ Detail: "Harness x" }], Update: [], Warning: [], Error: [] }),
        true,
        "move-acknowledgement-refused",
        "no sku field",
      ],
      [foreign, true, "move-acknowledgement-refused", "foreign row"],
      [missing, true, "move-acknowledgement-refused", "missing row"],
      // The product executor refuses a body with a repeated member, so it is no acknowledgement here either.
      [
        json(
          '{"Success":[{"ProductConditionId":8527463},{"ProductConditionId":8527473}],"Update":[],"Warning":[],"Error":[{"ProductConditionId":8527463}],"Error":[]}',
        ),
        true,
        "move-acknowledgement-refused",
        "repeated member",
      ],
      [text('{"Success":[],"Update":[]}', "text/plain"), true, "move-refused", "content type"],
    ];
    for (const [reply, effect, reason, label] of cases) {
      const s = await scenario({ faults: [{ hop: "move", nth: 1, reply, effect }] });
      expect(await s.worker.step("stage-canary"), label).toEqual(complete("stage-canary", pending, 1, "move-canary"));
      const result = await s.worker.step("move-canary");
      expect(result, label).toEqual(stopped("move-canary", reason, "liveRead", "yes", pending));
      // One evidence Live read follows the refused answer; no Staged read and no second move.
      expect(s.portal.hops().slice(stageCanaryHops.length), label).toEqual([
        "liveRead",
        "stagedRead",
        "move",
        "liveRead",
      ]);
      expect(await s.worker.status(), label).toMatchObject({
        uploads: [{ purpose: "canary", move: "sent" }],
        stop: result,
      });
      expect(await s.worker.step("move-canary"), label).toEqual(refusal("canary-already-moved"));
      const observed = decodeMoveCaptureReceipt(await s.worker.receipt()).moves;
      expect(observed, label).toHaveLength(1);
      expect(observed[0]!.live.verdict, label).toBe(effect ? "applied" : "unchanged");
      expect(observed[0]!.stagedAfter, label).toBe("not-read");
      if (effect) {
        // The canary reached Live: each row is restored by its own upload and move.
        await restoreBoth(s);
        expect(s.portal.of("move"), label).toHaveLength(3);
      } else {
        // The canary is still only in Staged: one compensation upload, never moved.
        expect(await s.worker.step("stage-restore"), label).toEqual(
          complete("stage-restore", ["clean", "clean"], 1, null, "restored"),
        );
        expect(await s.worker.step("move-restore"), label).toEqual(refusal("no-restore-upload-ready"));
        expect(s.portal.of("move"), label).toHaveLength(1);
        expect(s.portal.live(), label).toEqual(baselineLive);
        expect(s.portal.pendingDelta(), label).toBe(0);
      }
      expectNoRepeatedWrite(s);
      const receipt = await s.worker.receipt();
      expect(JSON.stringify([result, receipt, await s.worker.status()]), label).not.toMatch(privateValues);
      // A window with an unproven move never converts.
      expect(() => moveToLiveQualificationFromCapture(receipt), label).toThrow(/^move-to-live-capture-/);
    }
  });

  it("treats a move that ran out of time as sent, never repeats it, and restores from what Live shows", async () => {
    for (const effect of [true, false]) {
      const s = await scenario({ faults: [{ hop: "move", nth: 1, reply: hung, effect }] });
      expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
      const running = s.worker.step("move-canary");
      await arrived(s, "move");
      s.time.expire();
      expect(await running).toEqual(stopped("move-canary", "move-timed-out", "move", "yes", pending));
      expect(await s.worker.step("move-canary")).toEqual(refusal("canary-already-moved"));
      const observed = decodeMoveCaptureReceipt(await s.worker.receipt()).moves;
      expect(observed).toMatchObject([
        { upload: "canary", answer: null, acknowledgement: null, live: { verdict: "not-read" } },
      ]);
      if (effect) await restoreBoth(s);
      else {
        expect(await s.worker.step("stage-restore")).toEqual(
          complete("stage-restore", ["clean", "clean"], 1, null, "restored"),
        );
        expect(s.portal.live()).toEqual(baselineLive);
      }
      expect(s.portal.of("move")).toHaveLength(effect ? 3 : 1);
      expectNoRepeatedWrite(s);
    }
  });

  it("reads Live again until the move shows, within its limit of reads, and stops when it never does", async () => {
    const late = await scenario({ staleLiveReads: 2 });
    await throughCanaryMove(late);
    expect(late.portal.hops().slice(stageCanaryHops.length)).toEqual([
      "liveRead",
      "stagedRead",
      "move",
      "liveRead",
      "liveRead",
      "liveRead",
      "stagedRead",
    ]);
    const seen = decodeMoveCaptureReceipt(await late.worker.receipt()).moves[0]!.live;
    expect(seen).toMatchObject({ verdict: "applied", reads: 3 });
    // The third read after the move started two spacings after the first one.
    expect(seen.visibleAfterAckMs!.readStarted).toBe(3 * SPACING_MS - latency.move);
    expect(late.portal.of("move")).toHaveLength(1);

    const never = await scenario({ applyMoves: false });
    expect(await never.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
    const result = await never.worker.step("move-canary");
    expect(result).toEqual(stopped("move-canary", "live-not-visible", "liveRead", "yes", pending));
    expect(never.portal.hops().slice(stageCanaryHops.length)).toEqual([
      "liveRead",
      "stagedRead",
      "move",
      "liveRead",
      "liveRead",
      "liveRead",
      "liveRead",
    ]);
    expect(decodeMoveCaptureReceipt(await never.worker.receipt()).moves[0]!.live).toMatchObject({
      verdict: "unchanged",
      reads: 4,
      visibleAfterAckMs: null,
    });
    expect(await never.worker.step("move-canary")).toEqual(refusal("canary-already-moved"));
    expect(never.portal.of("move")).toHaveLength(1);
  });

  it("restores a canary that reached Live for one row only: a restore move for it and a Staged compensation for the other", async () => {
    const s = await scenario({ partialFirstMove: true });
    expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
    expect(await s.worker.step("move-canary")).toEqual(
      stopped("move-canary", "live-mismatch", "liveRead", "yes", pending),
    );
    expect(decodeMoveCaptureReceipt(await s.worker.receipt()).moves[0]!.live).toMatchObject({
      verdict: "mismatch",
      reads: 1,
      visibleAfterAckMs: null,
      quantity: "other",
      price: "other",
    });
    expect(await s.worker.step("move-canary")).toEqual(refusal("canary-already-moved"));
    expect(await s.worker.step("stage-restore")).toEqual(
      complete("stage-restore", ["restore-pending", "clean"], 2, "move-restore"),
    );
    expect(await s.worker.status()).toMatchObject({
      uploads: [
        { purpose: "canary", move: "sent" },
        { purpose: "compensation", rows: 1, stage: "verified", move: "none" },
        { purpose: "restore", rows: 1, stage: "verified", move: "none" },
      ],
    });
    expect(await s.worker.step("move-restore")).toEqual(
      complete("move-restore", ["clean", "clean"], 0, null, "restored"),
    );
    expect(s.portal.of("move")).toHaveLength(2);
    expect(s.portal.live()).toEqual(baselineLive);
    expect(s.portal.pendingDelta()).toBe(0);
    expectNoRepeatedWrite(s);
  });

  it("stops when a move publishes an upload it did not name, and never moves that upload again", async () => {
    const s = await scenario({ moveScope: "all" });
    await throughCanaryMove(s);
    expect(await s.worker.step("stage-restore")).toEqual(
      complete("stage-restore", ["restore-pending", "restore-pending"], 2, "move-restore"),
    );
    const result = await s.worker.step("move-restore");
    expect(result).toEqual(stopped("move-restore", "other-upload-moved", "stagedRead", "yes", ["clean", "clean"]));
    expect(await s.worker.status()).toMatchObject({
      uploads: [
        { purpose: "canary", move: "applied" },
        { purpose: "restore", move: "applied", superseded: false },
        { purpose: "restore", move: "none", superseded: true },
      ],
      window: "restored",
    });
    expect(await s.worker.step("move-restore")).toEqual(refusal("no-restore-upload-ready"));
    expect(await s.worker.step("stage-restore")).toEqual(
      complete("stage-restore", ["clean", "clean"], 0, null, "restored"),
    );
    expect(s.portal.of("move")).toHaveLength(2);
    expect(s.portal.live()).toEqual(baselineLive);
    const receipt = await s.worker.receipt();
    expect(decodeMoveCaptureReceipt(receipt).moves[1]).toMatchObject({ otherPendingUpload: "moved" });
    // The window restored both rows but did not show a move publishing only its own upload.
    expect(() => moveToLiveQualificationFromCapture(receipt)).toThrow("move-to-live-capture-scope");

    // A portal that also lists the other upload's row is stopped by the acknowledgement itself.
    const listed = await scenario({ moveScope: "all", acknowledge: "published" });
    await throughCanaryMove(listed);
    await listed.worker.step("stage-restore");
    expect(await listed.worker.step("move-restore")).toEqual(
      stopped("move-restore", "move-acknowledgement-refused", "liveRead", "yes", [
        "restore-pending",
        "restore-pending",
      ]),
    );
    expect(await listed.worker.step("stage-restore")).toMatchObject({
      state: "step-complete",
      rows: ["clean", "clean"],
      uploadsStaged: 0,
    });
    expect(listed.portal.of("move")).toHaveLength(2);
    expect(listed.portal.live()).toEqual(baselineLive);
  });

  it("keeps its journal across a worker restart: nothing is staged or moved twice and the window finishes", async () => {
    const s = await scenario();
    await throughCanaryMove(s);
    const before = s.portal.seen.length;
    const lastStart = s.portal.seen.at(-1)!.startedMono;
    const fresh = await s.restart();
    expect(await fresh.status()).toMatchObject({
      state: "idle",
      uploads: [{ purpose: "canary", rows: 2, stage: "verified", move: "applied", superseded: false }],
      window: "open",
    });
    expect(await fresh.step("stage-canary")).toEqual(refusal("canary-already-staged"));
    expect(await fresh.step("move-canary")).toEqual(refusal("canary-already-moved"));
    expect(s.portal.seen).toHaveLength(before);
    s.worker = fresh;
    await restoreBoth(s);
    // The fresh worker does not know when the last request started, so its first one waits the long spacing.
    expect(s.portal.seen[before]!.startedMono - lastStart).toBeGreaterThanOrEqual(COOLDOWN_MS);
    expectNoRepeatedWrite(s);
    expect(decodeMoveCaptureReceipt(await fresh.receipt()).hops).toHaveLength(30);
    expect(moveToLiveQualificationFromCapture(await fresh.receipt()).review.moves).toBe(3);
  });

  it("counts a move as sent when the worker ended while it was in flight, and restores from what Live shows", async () => {
    for (const effect of [true, false]) {
      let journal: Record<string, unknown> = {};
      const s = await scenario({
        faults: [{ hop: "move", nth: 1, reply: hung, effect }],
        during: (hop) => {
          if (hop === "move") journal = structuredClone(s.storage.data);
        },
      });
      expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
      const running = s.worker.step("move-canary");
      await arrived(s, "move");
      s.time.expire();
      await running;
      // Chrome ended the worker while the move was in flight: the journal as it stood then is all that is left.
      s.storage.data = journal;
      const fresh = await s.restart();
      expect(await fresh.status()).toMatchObject({
        uploads: [{ purpose: "canary", stage: "verified", move: "sent" }],
        stop: stopped("move-canary", "run-interrupted", "move", "yes", null),
      });
      expect(await fresh.step("move-canary")).toEqual(refusal("canary-already-moved"));
      s.worker = fresh;
      if (effect) await restoreBoth(s);
      else
        expect(await fresh.step("stage-restore")).toEqual(
          complete("stage-restore", ["clean", "clean"], 1, null, "restored"),
        );
      expect(s.portal.of("move")).toHaveLength(effect ? 3 : 1);
      expect(s.portal.live()).toEqual(baselineLive);
      expectNoRepeatedWrite(s);
    }
  });

  it("does not stage a second restore while a restore move's outcome is unknown", async () => {
    // The first restore move's answer is lost and Live does not show it: it may still land.
    const s = await scenario({ faults: [{ hop: "move", nth: 2, reply: hung, effect: false }] });
    await throughCanaryMove(s);
    await s.worker.step("stage-restore");
    const running = s.worker.step("move-restore");
    await arrived(s, "move", 2);
    s.time.expire();
    expect(await running).toEqual(
      stopped("move-restore", "move-timed-out", "move", "yes", ["restore-pending", "restore-pending"]),
    );
    const sent = s.portal.writes().length;
    // That upload is never moved again, and no second restore is staged over it.
    expect(await s.worker.step("stage-restore")).toEqual(
      stopped("stage-restore", "move-outcome-unknown", "stagedRead", "no", ["restore-pending", "restore-pending"]),
    );
    // The other row's restore upload is untouched and can still be moved.
    expect(await s.worker.step("move-restore")).toEqual(
      complete("move-restore", ["restore-pending", "clean"], 0, "stage-restore"),
    );
    expect(await s.worker.step("move-restore")).toEqual(refusal("no-restore-upload-ready"));
    expect(s.portal.writes()).toHaveLength(sent + 1);
    expect(s.portal.of("move")).toHaveLength(3);
    expectNoRepeatedWrite(s);
    expect(await s.worker.status()).toMatchObject({ window: "open" });
  });

  it("stages nothing over an upload whose staging outcome is unknown, and proves one a later read shows", async () => {
    // The first restore upload was finalized but its answer was lost: its row is waiting in Staged.
    const landed = await scenario({ faults: [{ hop: "finalize", nth: 2, reply: hung, effect: true }] });
    await throughCanaryMove(landed);
    let running = landed.worker.step("stage-restore");
    await arrived(landed, "finalize", 2);
    landed.time.expire();
    expect(await running).toEqual(stopped("stage-restore", "finalize-timed-out", "finalize", "yes", onLive));
    expect(await landed.worker.step("move-restore")).toEqual(refusal("no-restore-upload-ready"));
    // The next read shows exactly that row waiting, which proves the upload; only the other row is staged.
    expect(await landed.worker.step("stage-restore")).toEqual(
      complete("stage-restore", ["restore-pending", "restore-pending"], 1, "move-restore"),
    );
    expect(landed.portal.of("initialize")).toHaveLength(3);
    expect(await landed.worker.step("move-restore")).toEqual(
      complete("move-restore", ["clean", "restore-pending"], 0, "move-restore"),
    );
    expect(await landed.worker.step("move-restore")).toEqual(
      complete("move-restore", ["clean", "clean"], 0, null, "restored"),
    );
    expect(landed.portal.live()).toEqual(baselineLive);
    expectNoRepeatedWrite(landed);

    // The same upload never finalized: it may still land, so no second restore is staged for its row.
    const unknown = await scenario({ faults: [{ hop: "finalize", nth: 2, reply: hung }] });
    await throughCanaryMove(unknown);
    running = unknown.worker.step("stage-restore");
    await arrived(unknown, "finalize", 2);
    unknown.time.expire();
    expect(await running).toEqual(stopped("stage-restore", "finalize-timed-out", "finalize", "yes", onLive));
    const sent = unknown.portal.writes().length;
    for (let turn = 0; turn < 2; turn += 1)
      expect(await unknown.worker.step("stage-restore")).toEqual(
        stopped("stage-restore", "restore-outcome-unknown", "stagedRead", "no", onLive),
      );
    expect(unknown.portal.writes()).toHaveLength(sent);
    expect(await unknown.worker.status()).toMatchObject({ unresolvedUploads: 1, window: "open" });

    // A compensation whose outcome is unknown is not staged twice either; once its rows read clean it is resolved.
    for (const effect of [false, true]) {
      const s = await scenario({ faults: [{ hop: "finalize", nth: 2, reply: hung, effect }] });
      expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
      running = s.worker.step("stage-restore");
      await arrived(s, "finalize", 2);
      s.time.expire();
      expect(await running).toEqual(stopped("stage-restore", "finalize-timed-out", "finalize", "yes", pending));
      const writes = s.portal.writes().length;
      expect(await s.worker.step("stage-restore")).toEqual(
        effect
          ? complete("stage-restore", ["clean", "clean"], 0, null, "restored")
          : stopped("stage-restore", "compensation-outcome-unknown", "stagedRead", "no", pending),
      );
      expect(s.portal.writes()).toHaveLength(writes);
      // A canary that was compensated is retired: it can no longer be moved.
      if (effect) expect(await s.worker.step("move-canary")).toEqual(refusal("canary-not-movable"));
      expect(s.portal.of("move")).toEqual([]);
      expect(s.portal.live()).toEqual(baselineLive);
    }
  });

  it("reads Staged again until an upload or a move shows there, within its limit of reads", async () => {
    const late = await scenario({ staleStagedReads: 2 });
    await throughCanaryMove(late);
    await restoreBoth(late);
    const twice: readonly PortalHop[] = ["stagedRead", "stagedRead"];
    expect(late.portal.hops()).toEqual([
      ...stageCanaryHops,
      ...twice,
      ...moveHops,
      ...twice,
      // The first restore upload's finalize is still lagging when the second one is finalized.
      ...stageRestoreHops,
      ...twice,
      ...moveHops,
      ...twice,
      ...moveHops,
      ...twice,
    ]);
    expect(moveToLiveQualificationFromCapture(await late.worker.receipt()).review.moves).toBe(3);

    const never = await scenario({ staleStagedReads: 50 });
    expect(await never.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "canary-not-visible-in-staged", "stagedRead", "yes", ["clean", "clean"]),
    );
    expect(never.portal.hops()).toEqual([...stageCanaryHops, "stagedRead", "stagedRead", "stagedRead"]);
    // The canary was never seen in Staged, so it is not moved, and the window is not called restored.
    expect(await never.worker.step("move-canary")).toEqual(refusal("canary-not-movable"));
    expect(await never.worker.step("stage-restore")).toEqual(
      complete("stage-restore", ["clean", "clean"], 0, null, "open", 1),
    );
    expect(never.portal.of("move")).toEqual([]);
  });

  it("stops between requests on Stop or a closed options page and sends no later request", async () => {
    const stop = await scenario({
      during: (hop, nth) => (hop === "stagedRead" && nth === 1 ? stop.worker.send({ type: "stop" }) : undefined),
    });
    expect(await stop.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "stopped-by-operator", "stagedRead", "no", null),
    );
    await settle();
    expect(stop.portal.hops()).toEqual(["liveRead", "stagedRead"]);

    const closed = await scenario({
      during: (hop) => (hop === "initialize" ? closed.worker.port.close() : undefined),
    });
    closed.worker.port.send({
      type: "run-move-step",
      step: "stage-canary",
      confirmation: moveRunConfirmations["stage-canary"],
      baseline: baselineCsv,
    });
    await arrived(closed, "initialize");
    await settle();
    // The initialize was in flight when the page closed: it counts as sent and nothing follows it.
    expect(closed.portal.hops()).toEqual(["liveRead", "stagedRead", "initialize"]);
    expect(await closed.worker.status()).toMatchObject({
      state: "idle",
      stop: stopped("stage-canary", "options-page-closed", "initialize", "yes", ["clean", "clean"]),
    });
    const again = closed.worker.connect();
    again.send({
      type: "run-move-step",
      step: "stage-canary",
      confirmation: moveRunConfirmations["stage-canary"],
      baseline: baselineCsv,
    });
    expect((await again.next()).result).toEqual(refusal("canary-already-staged"));
  });

  it("runs beside neither the batch nor the read-only run", async () => {
    const results: unknown[] = [];
    const s = await scenario({
      during: async (hop, nth) => {
        if (hop !== "liveRead" || nth !== 1) return;
        const other = s.worker.connect();
        for (const type of ["run-batch", "run-read-only", "run-move-step"]) {
          other.send({
            type,
            step: "stage-canary",
            confirmation: moveRunConfirmations["stage-canary"],
            baseline: baselineCsv,
          });
          results.push(await other.next());
        }
      },
    });
    expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
    expect(results).toEqual([
      { type: "batch-result", result: { state: "stopped", reason: "move-run-in-progress" } },
      { type: "read-only-result", result: { state: "stopped", reason: "move-run-in-progress" } },
      { type: "move-step-result", result: refusal("move-run-in-progress") },
    ]);
    expect(s.portal.hops()).toEqual(stageCanaryHops);
  });

  it("sends nothing when its journal cannot be read, written or understood", async () => {
    const stores: readonly Storage[] = [
      { data: {}, failGet: true, failSet: false },
      { data: {}, failGet: false, failSet: true },
      { data: { [JOURNAL_KEY]: { schemaVersion: 1, uploads: [], note: "Harness" } }, failGet: false, failSet: false },
    ];
    // One worker at a time: every worker in this process reads the same chrome global.
    for (const storage of stores) {
      const s = await scenario({ storage });
      for (const step of moveRunSteps) {
        // With a journal that reads as empty, a later step is refused for its place before the journal is written.
        const outOfPlace = storage.failSet && step !== "stage-canary";
        expect(await s.worker.step(step)).toEqual(
          refusal(
            !outOfPlace
              ? "latch-unavailable"
              : step === "move-restore"
                ? "no-restore-upload-ready"
                : "canary-not-staged",
          ),
        );
      }
      expect(s.portal.seen).toEqual([]);
      if (JOURNAL_KEY in storage.data) expect(await s.worker.status()).toMatchObject({ state: "unavailable" });
    }
    // A journal that stops being writable mid-step stops the step before the request it could not record.
    const failing = await scenario({
      during: (hop) => {
        if (hop === "stagedRead") failing.storage.failSet = true;
      },
    });
    expect(await failing.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "latch-unavailable", "stagedRead", "no", ["clean", "clean"]),
    );
    expect(failing.portal.writes()).toEqual([]);
  });
});
