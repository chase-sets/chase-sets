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

// The Move to Live run against a loopback portal that keeps Live and Staged state. Staged is a sparse list:
// it holds the rows somebody staged before the window, the foreign rows, and the run's own rows once an
// upload is finalized. A move publishes the named upload's rows to Live.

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
  { id: "7000004", name: "Agate", quantity: 5, price: 250 },
];
const exportPrice = (minor: number) => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}00`;
const line = (item: Pick<Listing, "id" | "name">, quantity: number, add: number | string, price: number) =>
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
const privateValues = /Harness|8527463|8527473|700000\d|C-4401|7311000|founder-move/;

/**
 * A row Staged holds that the run did not stage: its pending delta and the price waiting for it. A row Live
 * also holds shows its Live quantity plus the delta as its total; any other row shows its own quantity.
 */
type Foreign = { item: Listing; add: number; price: number; addCell?: string };
const custom: Listing = { id: "C-4401", name: "Bespoke", quantity: 3, price: 500 };
function foreignRows(options: PortalOptions): Foreign[] {
  const live = new Map(listings().map((item) => [item.name, item]));
  const of = (name: string, price?: number, add = 0): Foreign => ({
    item: live.get(name)!,
    add,
    price: price ?? live.get(name)!.price,
  });
  const ghost: Foreign = { item: { id: "7000009", name: "Ghost", quantity: 2, price: 500 }, add: 0, price: 500 };
  const kind = options.foreign ?? "default";
  // By default: a price waiting for a Live row, a Live row staged with nothing pending, and a row Live lacks.
  const decoy = of("Decoy", 350, options.otherPending === true ? 2 : 0);
  // A delta the total does not count, or a delta cell that is not a number.
  if (options.otherPending === "total-equals-live") decoy.addCell = "2";
  if (options.otherPending === "unreadable") decoy.addCell = "x";
  const rows: Foreign[] = kind === "none" ? [] : kind === "staged-only" ? [ghost] : [decoy, of("Single"), ghost];
  if (kind === "preferred") rows.push(of("Onyx", 25));
  if (options.customListing)
    rows.push({ item: custom, add: options.customListing === "pending" ? 2 : 0, price: custom.price });
  return rows;
}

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
  /**
   * What a move publishes: only the upload it names, every upload of the run waiting in Staged, or everything
   * waiting in Staged, the foreign rows too.
   */
  moveScope?: "named" | "uploads" | "everything";
  /** A moved row leaves Staged, or stays there with nothing pending. */
  afterMove?: "leave" | "stay";
  /**
   * The rows Staged holds before the window. "preferred" adds one of the two preferred canary rows,
   * "staged-only" is one row Live does not hold, and "none" is an empty Staged list.
   */
  foreign?: "default" | "preferred" | "staged-only" | "none";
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
  /**
   * A foreign row Live holds has a quantity delta waiting in Staged. Its total counts the delta, or
   * ("total-equals-live") still shows the Live quantity; "unreadable" is a delta cell that is not a number.
   */
  otherPending?: boolean | "total-equals-live" | "unreadable";
  /** A foreign row with nothing pending whose Staged total is not its Live quantity. */
  stagedTotalOff?: boolean;
  /** The 1-based Staged reads that show such a row, as a sale between a Live and a Staged read would. */
  stagedTotalOffReads?: readonly number[];
  /**
   * The seller also holds a custom listing that Staged holds. "clean" and "pending" are on Live too, the
   * second with a delta waiting in Staged; "staged-only" is left out of Live.
   */
  customListing?: "clean" | "pending" | "staged-only";
  /**
   * Staged no longer holds a foreign row, holds a row nobody staged before the window, shows a foreign row
   * with an empty total, or shows one with another price.
   */
  stagedDefect?: "row-missing" | "row-extra" | "total-blank" | "cell-changed";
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
  const foreign = foreignRows(options);
  /** The run's own rows Staged holds: waiting there, or kept there after a compensation or a move. */
  const own = new Set<string>();
  const pendingFor = (id: string) =>
    uploads
      .filter((upload) => upload.finalized && !upload.moved)
      .flatMap((upload) => upload.rows.filter((row) => row.id === id));
  const liveCsv = () => {
    for (const entry of lagging.splice(0)) {
      if (entry.remaining === 0) entry.apply();
      else lagging.push({ ...entry, remaining: entry.remaining - 1 });
    }
    return csv([
      ...[...truth.values()]
        .filter((item) => shown.has(item.id))
        .map((item) => line(item, shown.get(item.id)!.quantity, 0, shown.get(item.id)!.price)),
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
  /** Staged as the page exports it; `plain` leaves out the defects a scenario asks a read to show. */
  const currentStagedCsv = (plain = false) => {
    const read = counts.get("stagedRead") ?? 0;
    const defect = !plain && read >= (options.stagedDefectFrom ?? 1) ? (options.stagedDefect ?? null) : null;
    const off = !plain && (options.stagedTotalOff || options.stagedTotalOffReads?.includes(read));
    const lines: string[] = [];
    for (const row of foreign) {
      const decoy = row.item.name === "Decoy";
      if (defect === "row-missing" && decoy) continue;
      const total = (truth.get(row.item.id) ?? row.item).quantity + row.add + (off && decoy ? 1 : 0);
      const price = row.price + (defect === "cell-changed" && decoy ? 1 : 0);
      const cells = line(row.item, total, row.addCell ?? row.add, price).split(",");
      if (defect === "total-blank" && decoy) cells[header.indexOf("Total Quantity")] = "";
      lines.push(cells.join(","));
    }
    for (const id of own) {
      const item = truth.get(id)!;
      const pending = pendingFor(id);
      const add = pending.reduce((sum, row) => sum + row.add, 0);
      lines.push(line(item, item.quantity + add, add, pending.at(-1)?.price ?? item.price));
    }
    if (defect === "row-extra") lines.push(line({ id: "7000003", name: "Stray" }, 2, 0, 250));
    return csv(lines);
  };
  // The operator's two page exports, taken before the window.
  const liveBaseline = liveCsv();
  const stagedBaseline = currentStagedCsv(true);
  const showLive = (item: Listing) => {
    const value = { quantity: item.quantity, price: item.price };
    lagging.push({ remaining: options.staleLiveReads ?? 0, apply: () => shown.set(item.id, value) });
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
      showLive(item);
      // A moved row leaves Staged unless another upload still holds it there.
      if (options.afterMove !== "stay" && !pendingFor(row.id).length) own.delete(row.id);
    }
  };
  /** The portal publishes every foreign row too: its price and delta reach Live, and a row Live lacked joins it. */
  const publishForeign = () => {
    for (const row of foreign.splice(0)) {
      let item = truth.get(row.item.id);
      if (!item && /^\d+$/.test(row.item.id)) {
        item = { ...row.item };
        truth.set(item.id, item);
      }
      if (item) {
        item.quantity += row.add;
        item.price = row.price;
        showLive(item);
      }
      if (options.afterMove === "stay") foreign.push({ ...row, add: 0 });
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
      for (const row of upload.rows) own.add(row.id);
      return json({ success: true });
    },
    move: (form) => {
      const named = uploads.find((candidate) => candidate.id === form.get("stagedPricingUploadId"));
      if (!named || !named.finalized || named.moved) return json({ Success: [], Update: [], Warning: [], Error: [] });
      const moved =
        (options.moveScope ?? "named") === "named"
          ? [named]
          : uploads.filter((upload) => upload.finalized && !upload.moved);
      const listed = (options.acknowledge === "published" ? moved : [named]).flatMap((upload) => [...upload.rows]);
      lagStaged();
      for (const upload of moved) publish(upload);
      if (options.moveScope === "everything") publishForeign();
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
  /** Something outside the run changes a Live row at once: a sale, a restock or a new price. */
  const changeLive = (id: string, quantity: number, price?: number) => {
    const item = truth.get(id)!;
    item.quantity += quantity;
    item.price = price ?? item.price;
    shown.set(id, { quantity: item.quantity, price: item.price });
  };
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    uploads,
    liveBaseline,
    stagedBaseline,
    hops: () => seen.map((item) => item.hop),
    of: (hop: PortalHop) => seen.filter((item) => item.hop === hop),
    writes: () => seen.filter((item) => item.method !== "GET").map((item) => item.hop),
    live: () => [...truth.values()].map((item) => ({ id: item.id, quantity: item.quantity, price: item.price })),
    /** The rows waiting in Staged that the run did not stage. */
    foreign: () => foreign.map((row) => ({ id: row.item.id, add: row.add, price: row.price })),
    /** The run's own rows Staged holds. */
    ownStaged: () => [...own].sort(),
    pending: () => uploads.filter((upload) => upload.finalized && !upload.moved).length,
    /** Net pending delta in Staged over every row of the run. */
    pendingDelta: () =>
      [...truth.keys()].reduce((sum, id) => sum + pendingFor(id).reduce((rows, row) => rows + row.add, 0), 0),
    sell: (id: string, units = 1) => changeLive(id, -units),
    restock: (id: string) => changeLive(id, 1),
    reprice: (id: string, price: number) => changeLive(id, 0, price),
    /** Somebody stages a Live row the run did not stage: it waits in Staged from now on. */
    stage: (id: string, price?: number) => {
      const item = truth.get(id)!;
      foreign.push({ item, add: 0, price: price ?? item.price });
    },
    /** Somebody stages a quantity delta for a foreign row. */
    delta: (id: string, add: number) => {
      foreign.find((row) => row.item.id === id)!.add = add;
    },
    /** A foreign row is no longer in Staged. */
    unstage: (id: string) => {
      foreign.splice(
        foreign.findIndex((row) => row.item.id === id),
        1,
      );
    },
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
  /** What the options page sends for a step: its phrase and the operator's Live and Staged page exports. */
  const armed = (name: MoveRunStep) => ({
    type: "run-move-step",
    step: name,
    confirmation: moveRunConfirmations[name],
    baseline: portal.liveBaseline,
    stagedBaseline: portal.stagedBaseline,
  });
  const start = async () => {
    const worker = await loadWorker(portal.origin, time.clock, storage);
    const port = worker.connect();
    /** The options page's step control: the step, its typed phrase and the two baselines over the open port. */
    const begin = (name: MoveRunStep, overrides: Record<string, unknown> = {}) => {
      port.send({ ...armed(name), ...overrides });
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
  return { time: time.state, portal, storage, armed, worker: await start(), restart: start };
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
  it.each([
    ["leave", "left-staged", "rows-leave-staged", []],
    ["stay", "tracks-live", "rows-stay-tracking-live", ["8527463", "8527473"]],
  ] as const)(
    "stages the canary, moves it, restores each row with its own move and leaves a receipt that converts, when moved rows %s Staged",
    async (afterMove, stagedAfter, stagedAfterMove, ownStaged) => {
      const s = await scenario({ afterMove });
      const foreign = s.portal.foreign();
      expect(foreign).toEqual([
        { id: "7000001", add: 0, price: 350 },
        { id: "7000002", add: 0, price: 99 },
        { id: "7000009", add: 0, price: 500 },
      ]);
      await throughCanaryMove(s);
      expect(s.portal.live()).toEqual([
        { id: "7000001", quantity: 9, price: 333 },
        { id: "8527463", quantity: 3, price: 21 },
        { id: "8527473", quantity: 5, price: 150 },
        { id: "7000002", quantity: 1, price: 99 },
        { id: "7000004", quantity: 5, price: 250 },
      ]);
      expect(s.portal.ownStaged()).toEqual(ownStaged);
      await restoreBoth(s);
      // The rows somebody else staged are still waiting, untouched, and Live never showed them.
      expect(s.portal.foreign()).toEqual(foreign);
      expect(s.portal.ownStaged()).toEqual(ownStaged);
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
      // No upload ever named a row Staged held before the window.
      for (const item of s.portal.of("upload")) expect(item.body).not.toMatch(/700000\d/);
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
      expect(closed.schemaVersion).toBe(2);
      expect(closed.endState).toBe("restored");
      expect(closed.requestSpacingMs).toBe(SPACING_MS);
      expect(closed.hops.map((hop) => hop.hop)).toEqual(s.portal.hops());
      expect(closed.hops.every((hop) => hop.status === 200 && hop.redirected === "no")).toBe(true);
      expect(closed.hops.filter((hop) => hop.hop === "liveRead").every((hop) => hop.records === 5)).toBe(true);
      // Two of the three foreign rows are on Live, and both showed their Live quantity as their Staged total.
      expect(closed.stagedTotalTracksLive).toEqual({ beforeAnyWrite: "yes", rowsCompared: 2, rowsDiffering: 0 });
      const acknowledgement = (uploadSkus: number) => ({
        shape: "outcome-lists",
        lists: [
          {
            key: "Success",
            items: uploadSkus,
            uploadSkus,
            itemFields: [{ key: "ProductConditionId", kind: "number" }],
          },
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
      // Across every move the three foreign rows stayed in Staged and unchanged on Live. Two of them held
      // something a move would have shown on Live: a waiting price, and a row Live does not hold.
      const untouched = { rows: 3, waiting: 2, live: "unchanged", staged: "unchanged" };
      expect(closed.moves).toMatchObject([
        {
          upload: "canary",
          rows: 2,
          acknowledgement: acknowledgement(2),
          live: applied,
          otherPendingUpload: "none-pending",
          foreign: untouched,
          stagedAfter,
        },
        {
          upload: "restore",
          rows: 1,
          acknowledgement: acknowledgement(1),
          live: applied,
          otherPendingUpload: "stayed-staged",
          foreign: untouched,
          stagedAfter,
        },
        {
          upload: "restore",
          rows: 1,
          acknowledgement: acknowledgement(1),
          live: applied,
          otherPendingUpload: "none-pending",
          foreign: untouched,
          stagedAfter,
        },
      ]);
      expect(closed.moves.every((move) => move.answer?.status === 200)).toBe(true);

      // The receipt converts to the record the product decodes, and that record decodes again from plain JSON.
      const { qualification, review } = moveToLiveQualificationFromCapture(JSON.parse(JSON.stringify(receipt)));
      expect(decodeTcgplayerMoveToLiveQualification(JSON.parse(JSON.stringify(qualification)))).toEqual(qualification);
      expect(qualification).toMatchObject({
        source: "founder-session",
        providerBuild: "unobserved",
        scope: "named-upload",
        quantity: "additive-at-move",
        stagedTotalTracksLive: true,
        stagedAfterMove,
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
        liveReadback: { header, maxRecords: 10 },
      });
      expect(review).toEqual({
        moves: 3,
        foreignRows: 3,
        foreignRowsWaiting: 2,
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
      const journal = s.storage.data[JOURNAL_KEY] as { schemaVersion: number; uploads: { id: string }[] };
      expect(Object.keys(s.storage.data)).toEqual([JOURNAL_KEY]);
      expect(journal.schemaVersion).toBe(2);
      expect(journal.uploads.map((upload) => upload.id)).toEqual(
        [0, 1, 2].map((index) => String(firstUploadId + index)),
      );
      // Neither baseline is kept: the journal holds one digest over both and no seller row.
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
    },
  );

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
    // A step's button is enabled only while both exports are chosen and exactly its own phrase is typed.
    expect(page).toContain(
      "button.disabled = !( port && moveBaseline.files?.length === 1 && moveStagedBaseline.files?.length === 1 && moveConfirmation.value === button.dataset.phrase );",
    );
    expect(page).toContain(
      'port?.postMessage({ type: "run-move-step", step: button.dataset.step, confirmation: typed, baseline: text, stagedBaseline: stagedText, });',
    );
    expect(html).toContain('<input id="moveBaseline" type="file" accept=".csv,text/csv"');
    expect(html).toContain('<input id="moveStagedBaseline" type="file" accept=".csv,text/csv"');
    expect(html).toContain("No write is ever sent twice.");
    expect(html).toContain("no step stages over them");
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
      expect(await s.worker.send(s.armed(step))).toEqual({ state: "stopped", reason: "options-page-required" });
    }
    expect(await s.worker.step("stage-canary", { step: "move-everything" })).toEqual(refusal("unknown-step"));
    expect(await s.worker.step("stage-canary", { baseline: undefined })).toEqual(refusal("baseline-required"));
    expect(await s.worker.step("stage-canary", { baseline: "TCGplayer Id\r\n1\r\n" })).toEqual(
      refusal("baseline-unreadable"),
    );
    // The Staged export names the rows the run must never touch, so no step runs without a readable one. An
    // export with no row is not accepted as a read, so an empty Staged list cannot start a window.
    expect(await s.worker.step("stage-canary", { stagedBaseline: undefined })).toEqual(
      refusal("staged-baseline-required"),
    );
    expect(await s.worker.step("stage-canary", { stagedBaseline: " \r\n" })).toEqual(
      refusal("staged-baseline-required"),
    );
    expect(await s.worker.step("stage-canary", { stagedBaseline: "TCGplayer Id\r\n1\r\n" })).toEqual(
      refusal("staged-baseline-unreadable"),
    );
    expect(await s.worker.step("stage-canary", { stagedBaseline: csv([]) })).toEqual(
      refusal("staged-baseline-unreadable"),
    );
    const oneEligible = csv(listings().map((item) => line(item, item.name === "Onyx" ? 4 : 1, 0, item.price)));
    expect(await s.worker.step("stage-canary", { baseline: oneEligible })).toEqual(
      refusal("two-eligible-rows-required"),
    );
    // A row Staged holds is never a canary row: with all but one eligible row waiting there, none is left.
    const allStaged = csv(
      listings()
        .filter((item) => item.name !== "Agate")
        .map((item) => line(item, item.quantity, 0, item.price)),
    );
    expect(await s.worker.step("stage-canary", { stagedBaseline: allStaged })).toEqual(
      refusal("two-eligible-rows-required"),
    );
    // A port that is not the options page's is closed and cannot run a step.
    const stray = s.worker.connect("another-port");
    stray.send(s.armed("stage-canary"));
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
    // Another baseline cannot be swapped in once an upload exists: restore returns to the first Live export,
    // and the first Staged export names the rows no step may see changed.
    const other = csv(listings().map((item) => line(item, item.quantity + 1, 0, item.price)));
    expect(await s.worker.step("move-canary", { baseline: other })).toEqual(refusal("baseline-changed"));
    const otherStaged = s.portal.stagedBaseline.replace("3.5000", "3.5100");
    expect(otherStaged).not.toBe(s.portal.stagedBaseline);
    expect(await s.worker.step("move-canary", { stagedBaseline: otherStaged })).toEqual(refusal("baseline-changed"));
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

  it("stops before any write when a foreign row's Staged total is not its Live quantity or Live left the baseline", async () => {
    // Only a price may wait for a foreign row. A quantity delta waiting for one stops the window whether its
    // Staged total counts the delta or still shows the Live quantity: a move that published it would read as
    // a sale or a restock afterwards.
    const waiting = await scenario({ otherPending: true });
    for (const scene of [await scenario({ otherPending: "total-equals-live" }), waiting]) {
      expect(await scene.worker.step("stage-canary")).toEqual(
        stopped("stage-canary", "foreign-quantity-pending", "stagedRead", "no", ["clean", "clean"]),
      );
      expect(scene.portal.writes()).toEqual([]);
      expect(decodeMoveCaptureReceipt(await scene.worker.receipt()).stagedTotalTracksLive.beforeAnyWrite).toBe(
        "unobserved",
      );
    }
    // A delta cell that is not a number is not read as nothing waiting.
    const unreadable = await scenario({ otherPending: "unreadable" });
    expect(await unreadable.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "staged-row-unreadable", "stagedRead", "no", ["clean", "clean"]),
    );
    expect(unreadable.portal.writes()).toEqual([]);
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
      rowsCompared: 2,
      rowsDiffering: 1,
    });
    // With no foreign row on Live there is no Staged total to compare with a Live quantity at all.
    const unobservable = await scenario({ foreign: "staged-only" });
    expect(await unobservable.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "staged-total-unobservable", "stagedRead", "no", ["clean", "clean"]),
    );
    expect(unobservable.portal.writes()).toEqual([]);
    expect(decodeMoveCaptureReceipt(await unobservable.worker.receipt()).stagedTotalTracksLive).toEqual({
      beforeAnyWrite: "unobserved",
      rowsCompared: null,
      rowsDiffering: null,
    });
    // An empty Staged list has no export the run accepts as a read, so no window starts on it.
    const empty = await scenario({ foreign: "none" });
    expect(await empty.worker.step("stage-canary")).toEqual(refusal("staged-baseline-unreadable"));
    expect(empty.portal.seen).toEqual([]);
  });

  it("never stages a row Staged holds: it picks other canary rows, and stops when one was staged since the export", async () => {
    // One of the two preferred rows has a price waiting in Staged, so the canary is the first two eligible
    // Live rows Staged does not hold.
    const s = await scenario({ foreign: "preferred" });
    await throughCanaryMove(s);
    await restoreBoth(s);
    expect(s.portal.uploads.map((upload) => upload.rows)).toEqual([
      [
        { id: "8527473", add: -1, price: 150 },
        { id: "7000004", add: -1, price: 251 },
      ],
      [{ id: "8527473", add: 1, price: 149 }],
      [{ id: "7000004", add: 1, price: 250 }],
    ]);
    for (const item of s.portal.of("upload")) expect(item.body).not.toContain("8527463");
    expect(s.portal.foreign()).toEqual([
      { id: "7000001", add: 0, price: 350 },
      { id: "7000002", add: 0, price: 99 },
      { id: "7000009", add: 0, price: 500 },
      { id: "8527463", add: 0, price: 25 },
    ]);
    const receipt = await s.worker.receipt();
    expect(decodeMoveCaptureReceipt(receipt).moves.map((move) => move.foreign)).toEqual(
      [0, 1, 2].map(() => ({ rows: 4, waiting: 3, live: "unchanged", staged: "unchanged" })),
    );
    expect(moveToLiveQualificationFromCapture(receipt).review).toMatchObject({ foreignRows: 4, foreignRowsWaiting: 3 });
    expectNoRepeatedWrite(s);

    // A canary row somebody staged after the export, even with nothing pending, is theirs: nothing is sent.
    const since = await scenario();
    since.portal.stage("8527463");
    expect(await since.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "staged-not-clean", "stagedRead", "no", ["clean", "clean"]),
    );
    const repriced = await scenario();
    repriced.portal.stage("8527473", 160);
    expect(await repriced.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "staged-not-clean", "stagedRead", "no", ["clean", "unrecognized"]),
    );
    // So is any other row staged since: the run no longer knows every row a move could publish.
    const other = await scenario();
    other.portal.stage("7000004", 260);
    expect(await other.worker.step("stage-canary")).toEqual(
      stopped("stage-canary", "foreign-rows-changed", "stagedRead", "no", ["clean", "clean"]),
    );
    for (const scene of [since, repriced, other]) {
      expect(scene.portal.writes()).toEqual([]);
      expect(await scene.worker.status()).toMatchObject({ uploads: [] });
    }
  });

  it("stops every later step before it writes when a foreign row changed in Staged or on Live, and lets a sale pass", async () => {
    // A unit of a foreign row sells between steps and another during the move: its Live quantity drops and
    // its Staged total follows. Nothing else about it changed, so the window goes on and converts.
    const sold = await scenario({
      during: (hop) => {
        if (hop === "move") sold.portal.sell("7000001");
      },
    });
    expect(await sold.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
    sold.portal.sell("7000001");
    expect(await sold.worker.step("move-canary")).toEqual(complete("move-canary", onLive, 0, "stage-restore"));
    expect(await sold.worker.step("stage-restore")).toMatchObject({ state: "step-complete", uploadsStaged: 2 });
    expect(await sold.worker.step("move-restore")).toMatchObject({ state: "step-complete", next: "move-restore" });
    expect(await sold.worker.step("move-restore")).toEqual(
      complete("move-restore", ["clean", "clean"], 0, null, "restored"),
    );
    expect(sold.portal.live()[0]).toEqual({ id: "7000001", quantity: 5, price: 333 });
    const receipt = await sold.worker.receipt();
    expect(
      decodeMoveCaptureReceipt(receipt).moves.map((move) => [move.foreign.live, move.live.rowsChangedElsewhere]),
    ).toEqual([0, 1, 2].map(() => ["unchanged", 1]));
    expect(moveToLiveQualificationFromCapture(receipt).review).toMatchObject({ rowsChangedElsewhere: 1 });

    // Anything else stops the next armed step on its fresh reads, before it writes, whichever step it is.
    const changes: readonly [string, (s: Scenario) => void, string][] = [
      ["restocked on Live", (s) => s.portal.restock("7000001"), "foreign-live-rows-changed"],
      ["repriced on Live", (s) => s.portal.reprice("7000001", 340), "foreign-live-rows-changed"],
      ["published by somebody", (s) => s.portal.reprice("7000001", 350), "foreign-live-rows-changed"],
      ["no longer in Staged", (s) => s.portal.unstage("7000002"), "foreign-rows-changed"],
      ["joined in Staged by another row", (s) => s.portal.stage("7000004", 260), "foreign-rows-changed"],
      ["given a quantity delta in Staged", (s) => s.portal.delta("7000001", 1), "foreign-rows-changed"],
    ];
    for (const [label, change, reason] of changes) {
      // With the canary waiting in Staged: neither its move nor its compensation is sent.
      const staged = await scenario();
      expect(await staged.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
      change(staged);
      for (const step of ["move-canary", "stage-restore"] as const)
        expect(await staged.worker.step(step), label).toEqual(stopped(step, reason, "stagedRead", "no", pending));
      expect(staged.portal.writes(), label).toEqual(stageHops);
      // With the canary on Live: no restore is staged. With the restores staged: neither is moved.
      const live = await scenario();
      await throughCanaryMove(live);
      const afterMove = live.portal.writes().length;
      change(live);
      expect(await live.worker.step("stage-restore"), label).toEqual(
        stopped("stage-restore", reason, "stagedRead", "no", onLive),
      );
      expect(live.portal.writes(), label).toHaveLength(afterMove);
      const restoring = await scenario();
      await throughCanaryMove(restoring);
      await restoring.worker.step("stage-restore");
      change(restoring);
      expect(await restoring.worker.step("move-restore"), label).toEqual(
        stopped("move-restore", reason, "stagedRead", "no", ["restore-pending", "restore-pending"]),
      );
      expect(restoring.portal.of("move"), label).toHaveLength(1);
      expect(await restoring.worker.status(), label).toMatchObject({ window: "open" });
    }
  });

  it("stops when a move publishes a foreign row, never moves again and leaves the rest to the manual path", async () => {
    for (const afterMove of ["leave", "stay"] as const) {
      // The portal publishes everything waiting in Staged, whatever upload the move names.
      const s = await scenario({ moveScope: "everything", afterMove });
      expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
      const result = await s.worker.step("move-canary");
      expect(result, afterMove).toEqual(stopped("move-canary", "other-upload-moved", "liveRead", "yes", pending));
      // Live shows the foreign row's waiting price and the row Live did not hold.
      expect(s.portal.live()).toContainEqual({ id: "7000001", quantity: 9, price: 350 });
      expect(s.portal.live()).toContainEqual({ id: "7000009", quantity: 2, price: 500 });
      const receipt = await s.worker.receipt();
      expect(decodeMoveCaptureReceipt(receipt).moves, afterMove).toMatchObject([
        {
          upload: "canary",
          live: { verdict: "applied", rowsChangedElsewhere: 2 },
          foreign: { rows: 3, waiting: 2, live: "moved", staged: "not-read" },
          stagedAfter: "not-read",
        },
      ]);
      expect(await s.worker.status(), afterMove).toMatchObject({
        uploads: [{ purpose: "canary", move: "sent" }],
        window: "open",
        stop: result,
      });
      expect(await s.worker.step("move-canary"), afterMove).toEqual(refusal("canary-already-moved"));
      // The armed path does not go on: the foreign rows are no longer what the two exports held, so no step
      // writes. Their Live values and the canary are returned by hand. Where published rows leave Staged, the
      // list is now empty, and an export with no row is not accepted as a read at all.
      const sent = s.portal.writes().length;
      for (let turn = 0; turn < 2; turn += 1)
        expect(await s.worker.step("stage-restore"), afterMove).toEqual(
          afterMove === "leave"
            ? stopped("stage-restore", "staged-read-unreadable", "stagedRead", "no", null)
            : stopped("stage-restore", "foreign-live-rows-changed", "stagedRead", "no", onLive),
        );
      expect(await s.worker.step("move-restore"), afterMove).toEqual(refusal("no-restore-upload-ready"));
      expect(s.portal.writes(), afterMove).toHaveLength(sent);
      expect(s.portal.of("move"), afterMove).toHaveLength(1);
      expectNoRepeatedWrite(s);
      expect(JSON.stringify([result, receipt, await s.worker.status()])).not.toMatch(privateValues);
      expect(() => moveToLiveQualificationFromCapture(receipt), afterMove).toThrow(/^move-to-live-capture-/);
    }

    // A foreign row that leaves Staged across a move, with Live unchanged, stops the step too: Staged no
    // longer holds what the run was told it must not touch.
    const left = await scenario({
      during: (hop) => {
        if (hop === "move") left.portal.unstage("7000001");
      },
    });
    expect(await left.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
    expect(await left.worker.step("move-canary")).toEqual(
      stopped("move-canary", "foreign-rows-changed", "stagedRead", "yes", onLive),
    );
    expect(decodeMoveCaptureReceipt(await left.worker.receipt()).moves).toMatchObject([
      { foreign: { rows: 3, waiting: 2, live: "unchanged", staged: "changed" }, stagedAfter: "left-staged" },
    ]);
    expect(await left.worker.step("move-canary")).toEqual(refusal("canary-already-moved"));
    expect(await left.worker.step("stage-restore")).toEqual(
      stopped("stage-restore", "foreign-rows-changed", "stagedRead", "no", onLive),
    );
    expect(left.portal.of("move")).toHaveLength(1);
  });

  it("stops every step before it writes while a foreign row does not show its Live quantity as its Staged total", async () => {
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

  it("compares every foreign row with both exports, custom listings included, before any write", async () => {
    // A custom listing waiting in Staged with nothing pending is a foreign row like any other, on Live or not.
    for (const [customListing, rowsCompared] of [
      ["clean", 3],
      ["staged-only", 2],
    ] as const) {
      const s = await scenario({ customListing });
      await throughCanaryMove(s);
      await restoreBoth(s);
      const receipt = await s.worker.receipt();
      expect(decodeMoveCaptureReceipt(receipt).stagedTotalTracksLive).toEqual({
        beforeAnyWrite: "yes",
        rowsCompared,
        rowsDiffering: 0,
      });
      expect(moveToLiveQualificationFromCapture(receipt).review).toMatchObject({
        foreignRows: 4,
        foreignRowsWaiting: customListing === "clean" ? 2 : 3,
      });
    }
    const cases: readonly [PortalOptions, string][] = [
      // One with a quantity delta waiting in Staged could reach Live with a move.
      [{ customListing: "pending" }, "foreign-quantity-pending"],
      // A Staged list that lacks a row the Staged export held, holds one it did not, or shows one with
      // another price is not the foreign set the run was given.
      [{ stagedDefect: "row-missing" }, "foreign-rows-changed"],
      [{ stagedDefect: "row-extra" }, "foreign-rows-changed"],
      [{ stagedDefect: "cell-changed" }, "foreign-rows-changed"],
      // A row whose total cannot be read cannot be shown to follow Live.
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
    for (const stagedDefect of ["row-missing", "row-extra", "cell-changed", "total-blank"] as const) {
      const s = await scenario({ stagedDefect, stagedDefectFrom: 3 });
      expect(await s.worker.step("stage-canary")).toEqual(complete("stage-canary", pending, 1, "move-canary"));
      const reason = stagedDefect === "total-blank" ? "staged-row-unreadable" : "foreign-rows-changed";
      expect(await s.worker.step("move-canary"), stagedDefect).toEqual(
        stopped("move-canary", reason, "stagedRead", "no", pending),
      );
      expect(await s.worker.step("stage-restore"), stagedDefect).toEqual(
        stopped("stage-restore", reason, "stagedRead", "no", pending),
      );
      expect(s.portal.of("move"), stagedDefect).toHaveLength(0);
      expect(s.portal.writes(), stagedDefect).toEqual(stageHops);
    }
    // A foreign row that changes while an upload is being staged leaves that upload unproven: never moved.
    for (const stagedDefect of ["row-missing", "row-extra", "cell-changed"] as const) {
      const late = await scenario({ stagedDefect, stagedDefectFrom: 2 });
      expect(await late.worker.step("stage-canary"), stagedDefect).toEqual(
        stopped("stage-canary", "non-canary-row-changed", "stagedRead", "yes", pending),
      );
      expect(await late.worker.step("move-canary"), stagedDefect).toEqual(refusal("canary-not-movable"));
      expect(late.portal.of("move"), stagedDefect).toHaveLength(0);
    }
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
    const s = await scenario({ moveScope: "uploads" });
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
    const listed = await scenario({ moveScope: "uploads", acknowledge: "published" });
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
    closed.worker.port.send(closed.armed("stage-canary"));
    await arrived(closed, "initialize");
    await settle();
    // The initialize was in flight when the page closed: it counts as sent and nothing follows it.
    expect(closed.portal.hops()).toEqual(["liveRead", "stagedRead", "initialize"]);
    expect(await closed.worker.status()).toMatchObject({
      state: "idle",
      stop: stopped("stage-canary", "options-page-closed", "initialize", "yes", ["clean", "clean"]),
    });
    const again = closed.worker.connect();
    again.send(closed.armed("stage-canary"));
    expect((await again.next()).result).toEqual(refusal("canary-already-staged"));
  });

  it("runs beside neither the batch nor the read-only run", async () => {
    const results: unknown[] = [];
    const s = await scenario({
      during: async (hop, nth) => {
        if (hop !== "liveRead" || nth !== 1) return;
        const other = s.worker.connect();
        for (const type of ["run-batch", "run-read-only", "run-move-step"]) {
          other.send({ ...s.armed("stage-canary"), type });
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
      { data: { [JOURNAL_KEY]: { schemaVersion: 2, uploads: [], note: "Harness" } }, failGet: false, failSet: false },
      // A journal an earlier build wrote, however well formed: that build read Staged as a copy of Live.
      {
        data: {
          [JOURNAL_KEY]: { schemaVersion: 1, baselineDigest: null, uploads: [], open: null, stop: null, receipt: null },
        },
        failGet: false,
        failSet: false,
      },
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
