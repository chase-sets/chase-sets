// An extension service worker has no dynamic import, so the bundled product runtime is imported statically.
import * as product from "./product-runtime.js";

const HOST = "https://store.tcgplayer.com";
// Worker-origin reads use the exact path the product qualifies; page events are matched case-insensitively.
const WORKER_READ_PATH = "/Admin/Pricing/DownloadStagedInventoryExportCSV";
const PATHS = Object.freeze({
  initialize: "/admin/pricing/initializeexportcsv",
  upload: "/admin/pricing/uploadexportcsv",
  finalize: "/admin/pricing/finalizeexportcsv",
});
const mutationHopNames = ["initialize", "upload", "finalize"];
// The read-only run's seller identity read, the same one the seller connector's market evidence read makes.
const IDENTITY_HOST = "https://sp-api.tcgplayer.com";
const IDENTITY_PATH = "/account/auth-detail?api-version=1.0";
const readOnlyHopNames = ["identityBefore", "stagedRead", "identityAfter"];
// The Move to Live run's two paths beyond the staged import: the Live export the product reads back and the
// move itself. They are spelled out here and must be the bundled product's own, or the worker does not load.
const LIVE_READ_PATH = "/Admin/Pricing/DownloadMyExportCSV?type=Pricing";
const MOVE_PATH = "/admin/pricing/movetolive";
if (LIVE_READ_PATH !== product.moveRunPaths.liveRead || MOVE_PATH !== product.moveRunPaths.move)
  throw new Error("move-run-paths-changed");
const MOVE_RUN_KEY = "qualificationProbeMoveToLive";
const MOVE_RUN_TIMEOUT_MS = Object.freeze({
  liveRead: 180_000,
  stagedRead: 180_000,
  initialize: 20_000,
  upload: 20_000,
  finalize: 20_000,
  move: 30_000,
});
const SPACING_MS = 60_000;
// Every worker request is bounded from its start to the last byte of its answer. Chrome ends an extension
// service worker 30 seconds after its last event or extension API call, and a fetch in flight does not
// count: Chromium 148 ended an idle worker and its pending fetch at 30.0 s. The batch therefore holds the
// worker with an extension call every 20 s (KEEP_ALIVE_MS), so a read can run longer. Staged has taken
// about two minutes to export on the page, so a read may take 180 s; an acknowledgement is one small body.
const HOP_TIMEOUT_MS = Object.freeze({ read: 180_000, mutation: 20_000, identity: 20_000 });
const KEEP_ALIVE_MS = 20_000;
// The operator types this phrase on the options page before the one batch may start.
const CONFIRMATION = "RUN ONE BATCH";
// The read-only run has its own phrase, so neither can be started by typing the other's.
const READ_ONLY_CONFIRMATION = "RUN READ ONLY";
const OPTIONS_PORT = "qualification-probe-options";
const LATCH_KEY = "qualificationProbeBatch";
const READ_ONLY_LATCH_KEY = "qualificationProbeReadOnly";
const PRICE = "TCG Marketplace Price";
const TOTAL = "Total Quantity";
const ADD = "Add to Quantity";
// Loopback harness seam for the integration tests. Nothing can set this global inside the shipped service
// worker, and only a literal 127.0.0.1 origin is admitted, which the manifest's host permissions never grant.
const harness = globalThis.__qualificationProbeHarness ?? null;
if (harness && !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(String(harness.origin)))
  throw new Error("harness-origin-refused");
const workerOrigin = harness ? harness.origin : HOST;
// The loopback harness serves the identity path from its one origin.
const readOnlyUrls = Object.freeze({
  identity: `${harness ? harness.origin : IDENTITY_HOST}${IDENTITY_PATH}`,
  staged: `${workerOrigin}${WORKER_READ_PATH}`,
});
// Every request the Move to Live run may make, by name. Nothing else can be addressed.
const moveRunUrls = Object.freeze({
  liveRead: `${workerOrigin}${LIVE_READ_PATH}`,
  stagedRead: `${workerOrigin}${WORKER_READ_PATH}`,
  initialize: `${workerOrigin}${PATHS.initialize}`,
  upload: `${workerOrigin}${PATHS.upload}`,
  finalize: `${workerOrigin}${PATHS.finalize}`,
  move: `${workerOrigin}${MOVE_PATH}`,
});
const clock = harness?.clock ?? {
  wall: () => Date.now(),
  monotonic: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Arms a deadline and returns the function that disarms it.
  timer: (ms, fire) => {
    const id = setTimeout(fire, ms);
    return () => clearTimeout(id);
  },
  // Repeats a call until the returned function is called.
  repeat: (ms, fire) => {
    const id = setInterval(fire, ms);
    return () => clearInterval(id);
  },
};
let target = null;
let attached = false;
let receipt = null;
let requests = new Map();
// What the debugger saw of the founder's own page import. The bodies and the issued identifier stay in
// memory for the arming comparison only; they never reach the receipt, storage or a message.
let page = { bodies: [], shapes: {}, continuation: null };
let pageQueue = Promise.resolve();
let lastWorkerStart = null;
// idle -> running -> complete | stopped, or back to idle after a stop before any mutation was sent. One
// batch per install: the state is kept in extension storage, so a worker restart or an extension reload
// cannot run a second one.
let batch = "idle";
let stopRecord = null;
let mutationSent = false;
let lastHop = null;
let abortReason = null;
let aborted = new Promise(() => {});
let wakeAbort = () => {};
// The options page port of the run in progress, batch or read-only.
let runPort = null;
// The request in flight, so Stop, a detached debugger or a closed options page can end it.
let inFlight = null;
let latchFailed = false;
// The read-only run: idle -> running -> complete, or back to idle after any stop. It can never send a write,
// so no stop is final and it may be run again; its own latch only keeps the floor across a worker restart
// and holds the batch off while it runs. It neither needs nor spends the batch.
let readOnly = "idle";
let readOnlyLatchFailed = false;
let readOnlyStop = null;
let readSent = false;
let readOnlyLastHop = null;
let readOnlyReceipt = null;
// The Move to Live run holds this while one of its armed steps runs, so no other run starts beside it.
let moveStep = "idle";
const ports = new Set();
const now = () => new Date(clock.wall()).toISOString();
const emptyReceipt = () => ({
  schemaVersion: 1,
  kind: "tcgplayer-staged-import-capture",
  // Nothing the worker may read names the portal's build, so none is recorded.
  providerBuild: null,
  capturedAt: now(),
  pageOrigin: { host: "store.tcgplayer.com", forms: [] },
  hops: [],
  continuation: null,
  readbackHeader: null,
});
const refusal = (reason, fields) => Object.assign(new Error(reason), fields ? { fields } : {});
const closedReason = (error, fallback) => {
  const reason = String(error?.message || "");
  return /^[a-z][A-Za-z0-9-]{0,63}$/.test(reason) ? reason : fallback;
};
/** A refusal before any worker request: nothing was sent and nothing latches. */
const refused = (error) => ({
  state: "stopped",
  reason: closedReason(error, "command-failed"),
  // Form key names only, so the operator can see which classified field did not hold.
  ...(Array.isArray(error?.fields)
    ? { fields: error.fields.slice(0, 32).map((key) => String(key).slice(0, 128)) }
    : {}),
});
/**
 * A stop before any mutation left the worker, at the prior read or before it, changed nothing: the operator
 * may run the batch again. Every stop from initialize on, the final read included, latches.
 */
const stopped = (reason, hop, sent) =>
  Object.freeze({
    state: "stopped",
    reason,
    lastHop: hop,
    outcome: sent ? "outcome-unknown" : "refused",
    mutationSent: sent ? "yes" : "no",
    stop: sent === false && (hop === null || hop === "priorRead") ? "retryable" : "latched",
  });
/** Every read-only stop is retryable, a floor after the last request; readSent says whether a read left. */
const readOnlyStopped = (reason, hop, sent) =>
  Object.freeze({
    state: "stopped",
    run: "read-only",
    reason,
    lastHop: hop,
    readSent: sent ? "yes" : "no",
    mutationSent: "no",
    stop: "retryable",
  });
const persist = (value) => chrome.storage.local.set({ [LATCH_KEY]: value });
const persistReadOnly = (value) => chrome.storage.local.set({ [READ_ONLY_LATCH_KEY]: value });
const batchLatchReady = (async () => {
  try {
    const saved = (await chrome.storage.local.get(LATCH_KEY))?.[LATCH_KEY];
    if (!saved) return;
    if (saved.state === "complete") {
      batch = "complete";
      return;
    }
    const hops = ["priorRead", ...mutationHopNames, "finalRead"];
    const knownHop = (hop) => hop === null || hops.includes(hop);
    const beforeMutation = (hop) => hop === null || hop === "priorRead";
    const record = saved.state === "stopped" && saved.record && typeof saved.record === "object" ? saved.record : null;
    // A stored stop is read back only when every field is exact: mutationSent "no" only at or before the prior
    // read. Anything else, like a worker that ended mid-batch, counts as sent and latches as batch-interrupted.
    stopRecord =
      record &&
      typeof record.reason === "string" &&
      /^[a-z][A-Za-z0-9-]{0,63}$/.test(record.reason) &&
      knownHop(record.lastHop) &&
      (record.mutationSent === "yes" || (record.mutationSent === "no" && beforeMutation(record.lastHop)))
        ? stopped(record.reason, record.lastHop, record.mutationSent === "yes")
        : stopped(
            "batch-interrupted",
            saved.state === "running" && knownHop(saved.lastHop) ? saved.lastHop : null,
            // Unsent only when the running latch names the prior read or no hop and says exactly false.
            !(
              saved.state === "running" &&
              saved.mutationSent === false &&
              knownHop(saved.lastHop) &&
              beforeMutation(saved.lastHop)
            ),
          );
    batch = stopRecord.stop === "retryable" ? "idle" : "stopped";
    // When the last read started is not known, a full floor runs from now before the next one.
    if (batch === "idle") lastWorkerStart = clock.monotonic();
  } catch {
    latchFailed = true;
  }
})();
const readOnlyLatchReady = (async () => {
  try {
    const saved = (await chrome.storage.local.get(READ_ONLY_LATCH_KEY))?.[READ_ONLY_LATCH_KEY];
    if (!saved) return;
    // Any stored record may follow a read sent just before the restart, and the monotonic clock did not
    // survive it, so the next request waits a whole floor from now.
    lastWorkerStart = clock.monotonic();
    if (saved.state === "complete") {
      readOnly = "complete";
      return;
    }
    const knownHop = (hop) => hop === null || readOnlyHopNames.includes(hop);
    const record = saved.state === "stopped" && saved.record && typeof saved.record === "object" ? saved.record : null;
    // A stored stop is read back only when every field is exact, and readSent "no" only with no hop. Anything
    // else, like a worker that ended mid-run, is reported as run-interrupted with a read possibly sent. Either
    // way the run stays retryable: it never wrote.
    readOnlyStop =
      record &&
      record.run === "read-only" &&
      typeof record.reason === "string" &&
      /^[a-z][A-Za-z0-9-]{0,63}$/.test(record.reason) &&
      knownHop(record.lastHop) &&
      (record.readSent === "yes" || (record.readSent === "no" && record.lastHop === null))
        ? readOnlyStopped(record.reason, record.lastHop, record.readSent === "yes")
        : readOnlyStopped(
            "run-interrupted",
            saved.state === "running" && knownHop(saved.lastHop) ? saved.lastHop : null,
            !(saved.state === "running" && saved.readSent === false && saved.lastHop === null),
          );
  } catch {
    // Only the read-only run depends on its own latch; the batch keeps reading just its own.
    readOnlyLatchFailed = true;
  }
})();
const latchReady = Promise.all([batchLatchReady, readOnlyLatchReady]);
const normalizeKey = (key) => key.replace(/\[\d+\]/g, "[n]");
const formKeys = (body) => [...new Set([...new URLSearchParams(body || "").keys()].map(normalizeKey))];
const opaque = (value) =>
  (typeof value === "string" && value.trim() !== "" && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value)) ||
  (Number.isSafeInteger(value) && value > 0);
const reservedKey = (key) => /^(?:success|messages?|errors?)$/i.test(key);
/**
 * Reads one acknowledgement into a closed, value-free shape, or refuses it with a closed reason. The same
 * reading serves the page-origin observation and the worker-origin hop, so the two shapes can be compared.
 */
function classifyAcknowledgement(hop, text, issued) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("ack-json-refused");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("ack-top-level-refused");
  const entries = Object.entries(raw);
  for (const [key, value] of entries) {
    // A success flag that is not true, or any reported message, is a refusal whatever else the body carries.
    if (/^success$/i.test(key) && value !== true) throw new Error("ack-success-refused");
    if (
      /^(?:messages?|errors?)$/i.test(key) &&
      !(value === null || value === "" || (Array.isArray(value) && value.length === 0))
    )
      throw new Error("ack-messages-refused");
  }
  // Initialize hands back one identifier: a non-blank string or, as the product matcher admits, a positive integer.
  const carriers = hop === "initialize" ? entries.filter(([key, value]) => !reservedKey(key) && opaque(value)) : [];
  if (hop === "initialize" && carriers.length !== 1) throw new Error("continuation-not-unique");
  const field = hop === "initialize" ? carriers[0][0] : (issued?.field ?? null);
  const fields = [];
  for (const [key, value] of entries) {
    let closed;
    if (value === true || value === false || value === null) closed = { kind: "literal", value };
    else if (Array.isArray(value) && value.length === 0) closed = { kind: "empty-array" };
    else if (value === "") closed = { kind: "empty-string" };
    else if (hop === "initialize" && key === field) closed = { kind: "continuation" };
    else if (hop !== "initialize" && key === field && opaque(value)) {
      // A later hop may return the upload identifier, and then it must be the one initialize issued.
      if (String(value) !== issued.value) throw new Error("ack-echo-refused");
      closed = { kind: "opaque-id" };
    } else if (Number.isSafeInteger(value) && value >= 0) closed = { kind: "non-negative-integer" };
    else throw new Error(typeof value === "string" ? "ack-string-refused" : "ack-shape-refused");
    fields.push({ key, value: closed });
  }
  return {
    shape: { kind: "top-level", fields },
    field: hop === "initialize" ? field : null,
    continuation: hop === "initialize" ? String(carriers[0][1]) : null,
  };
}
function sameShape(a, b) {
  return (
    a.fields.length === b.fields.length &&
    a.fields.every((field) => {
      const other = b.fields.find((candidate) => candidate.key === field.key);
      return !!other && other.value.kind === field.value.kind && other.value.value === field.value.value;
    })
  );
}
function continuationType(value) {
  if (/^[1-9]\d{0,15}$/.test(value)) return "positive-integer";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return "uuid";
  if (/^[A-Za-z0-9_-]{1,128}$/.test(value)) return "url-safe-token";
  return null;
}
function mutationHopFor(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== HOST) return null;
  const path = parsed.pathname.toLowerCase();
  return mutationHopNames.find((hop) => PATHS[hop] === path) ?? null;
}
async function capturePageAcknowledgement(requestId, record) {
  const response = record.responseParams?.response || {};
  if (Number(response.status) !== 200 || String(response.mimeType || "").toLowerCase() !== "application/json") return;
  try {
    const body = await chrome.debugger.sendCommand(target, "Network.getResponseBody", { requestId });
    if (!body || body.base64Encoded) return;
    const ack = classifyAcknowledgement(record.hop, String(body.body || ""), page.continuation);
    // A second answer for the same hop means more than one import was observed; neither is the observation.
    page.shapes[record.hop] = record.hop in page.shapes ? null : ack.shape;
    if (record.hop === "initialize") page.continuation = { field: ack.field, value: ack.continuation };
  } catch {
    // An answer the classifier refuses is simply not an observation.
  }
}
function onEvent(source, method, params) {
  if (!attached || !target || source.tabId !== target.tabId) return;
  if (method === "Network.requestWillBeSent") {
    const hop = mutationHopFor(params.request?.url || "");
    if (!hop) return;
    if (batch !== "idle") {
      // Once the batch has started the page must stay idle; an import from it is interference, not evidence.
      if (batch === "running") abort("page-activity-during-batch", false);
      return;
    }
    const contentType = params.request?.headers?.["Content-Type"] || params.request?.headers?.["content-type"] || "";
    const form =
      /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(contentType) && typeof params.request?.postData === "string"
        ? params.request.postData
        : null;
    // A body that is not a readable form still counts as an observed import, with no fields it can match.
    page.bodies.push({ hop, body: form });
    receipt.pageOrigin.forms.push({ hop, fields: form === null ? [] : formKeys(form) });
    requests.set(params.requestId, { hop });
    return;
  }
  const record = requests.get(params.requestId);
  if (!record) return;
  if (method === "Network.responseReceived") record.responseParams = params;
  if (method === "Network.loadingFinished") {
    requests.delete(params.requestId);
    // Answers are read in arrival order, so the identifier initialize issued is known before a later hop is read.
    pageQueue = pageQueue.then(() => capturePageAcknowledgement(params.requestId, record));
  }
}
chrome.debugger.onEvent.addListener(onEvent);
chrome.debugger.onDetach.addListener((source) => {
  if (!target || source.tabId !== target.tabId) return;
  attached = false;
  // The read-only run never uses the debugger, so only a running batch depends on it.
  if (batch === "running") abort("debugger-detached");
});
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
async function start() {
  if (attached) return { state: "capturing" };
  // The options page stays open in its own tab, so the store tab is found by address, not by focus.
  const tabs = await chrome.tabs.query({ url: `${HOST}/*` });
  if (tabs.length !== 1 || !tabs[0].id) return { state: "stopped", reason: "one-store-tab-required" };
  target = { tabId: tabs[0].id };
  try {
    await chrome.debugger.attach(target, "1.3");
    await chrome.debugger.sendCommand(target, "Network.enable", {
      maxTotalBufferSize: 1_000_000,
      maxResourceBufferSize: 256_000,
    });
  } catch {
    await chrome.debugger.detach(target).catch(() => {});
    return { state: "stopped", reason: "debugger-attach-failed" };
  }
  // Attaching again keeps what was already observed: the canary import cannot be repeated.
  receipt ??= emptyReceipt();
  attached = true;
  return { state: "capturing", tabId: target.tabId };
}
/**
 * Stops a running batch: no later request starts. Stop, a detached debugger and a closed options page also
 * end the request in flight, which may be hung; a mutation ended that way has an unknown outcome. Page
 * activity leaves the request in flight to finish within its own time limit.
 */
function abort(reason, endInFlight = true) {
  if (batch !== "running" && readOnly !== "running" && moveStep !== "running") return;
  abortReason ??= reason;
  wakeAbort();
  if (endInFlight) inFlight?.abort();
}
async function stop() {
  abort("stopped-by-operator");
  if (target && attached) await chrome.debugger.detach(target).catch(() => {});
  attached = false;
  requests.clear();
  return { state: "stopped" };
}
// Price reading and the seller-column comparison are the bundled ones the closing scripts also use.
const { strictPrice: minorPrice, strictUploadPrice: price, minorOrNull, sellerEqual } = product;
const flat = (row) => ({ ...row.marketColumns, ...row.sellerColumns, "TCGplayer Id": row.id });
const headerOf = (text) => text.slice(0, text.indexOf("\n")).replace(/\r$/, "").split(",");
/** The canary rule of make-canary.mjs: both preferred rows when eligible, otherwise the first two eligible rows. */
function markedRows(rows) {
  const eligible = rows.filter(
    (row) =>
      /^\d+$/.test(row.sellerColumns[TOTAL] || "") &&
      Number(row.sellerColumns[TOTAL]) >= 2 &&
      minorOrNull(row.sellerColumns[PRICE]) !== null,
  );
  const preferred = ["8527463", "8527473"].map((id) => eligible.find((row) => row.id === id)).filter(Boolean);
  return preferred.length === 2 ? preferred : eligible.slice(0, 2);
}
/** An operator-chosen page export, held only for this run. */
function readPageBaseline(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("baseline-required");
  const clean = text.replace(/^\uFEFF/, "");
  const header = headerOf(clean);
  let parsed;
  try {
    parsed = product.parseTcgplayerStagedImportReadback(clean, { expectedHeader: header });
  } catch {
    throw new Error("baseline-unreadable");
  }
  if (parsed.completeness !== null) throw new Error("baseline-unreadable");
  return { header, rows: parsed.rows };
}
/** The founder's private baseline export, taken before the canary. It is held only for this batch. */
function readBaseline(text) {
  const { header, rows } = readPageBaseline(text);
  const marked = markedRows(rows);
  if (marked.length !== 2) throw new Error("two-eligible-rows-required");
  if (marked.some((row) => row.sellerColumns[ADD] !== "0")) throw new Error("baseline-pending-delta");
  return { header, rows, marked };
}
/**
 * The batch is armed only by the page-origin canary: exactly one observed import whose three forms carry
 * the candidate's keys in order and, field for field, the values the product builder derives for the two
 * marked baseline rows at quantity -1 and price +$0.01. A worker send before that would release fields
 * nobody observed.
 */
function assertArmed(baseline) {
  const classification = product.founderClassification;
  const forms = receipt.pageOrigin.forms;
  if (forms.map((form) => form.hop).join() !== mutationHopNames.join())
    throw new Error(
      mutationHopNames.every((hop) => forms.some((form) => form.hop === hop))
        ? "page-origin-canary-repeated"
        : "page-origin-canary-required",
    );
  const unexpected = new Set();
  for (const [index, hop] of mutationHopNames.entries()) {
    const expected = classification[hop].map((field) => field.key);
    const seen = forms[index].fields;
    if (seen.length === expected.length && seen.every((key, at) => key === expected[at])) continue;
    for (const key of new Set([...seen, ...expected]))
      if (seen.includes(key) !== expected.includes(key)) unexpected.add(key);
    throw refusal("page-origin-fields-mismatch", [...unexpected]);
  }
  const derived = (hop, derivation) =>
    classification[hop].find(
      (field) => field.class.kind === "closed-derivation" && field.class.derivation === derivation,
    );
  const observed = mutationHopNames.map((_hop, index) => new URLSearchParams(page.bodies[index].body));
  // The file name and, when its answer was not observed, the identifier are taken from the page's own forms,
  // so the comparison checks that every later field repeats them.
  const initializeFile = derived("initialize", "batch-file-name");
  const uploadFile = derived("upload", "batch-file-name");
  const identifierField = derived("upload", "prior-hop-continuation");
  const batchFileName = initializeFile
    ? observed[0].get(initializeFile.key)
    : uploadFile
      ? observed[1].get(uploadFile.key)
      : null;
  let expected;
  try {
    expected = product.buildTcgplayerStagedImportEnvelope({
      classification,
      composedRows: baseline.marked.map((row) => ({
        ...flat(row),
        [ADD]: "-1",
        [PRICE]: price(minorPrice(row.sellerColumns[PRICE]) + 1),
      })),
      continuation: {
        stagedPricingUploadId:
          page.continuation?.value ?? (identifierField ? observed[1].get(identifierField.key) : null) ?? "",
        batchFileName: batchFileName ?? "",
      },
    });
  } catch {
    throw new Error("page-origin-values-mismatch");
  }
  for (const [index, hop] of mutationHopNames.entries()) {
    const seen = [...observed[index]];
    const want = [...new URLSearchParams(expected[hop])];
    for (let at = 0; at < Math.max(seen.length, want.length); at += 1)
      if (!seen[at] || !want[at] || seen[at][0] !== want[at][0] || seen[at][1] !== want[at][1])
        unexpected.add(normalizeKey((seen[at] ?? want[at])[0]));
  }
  if (unexpected.size) throw refusal("page-origin-values-mismatch", [...unexpected]);
}
/**
 * The read-derived compensation. R0 must equal the baseline on every row except the two marked rows, and
 * those must show exactly the canary: quantity -1 pending and price +$0.01. Each marked row is then composed
 * from R0 as read, with the quantity delta and the price that return it to the baseline.
 */
function compensationRows(baseline, current) {
  const before = new Map(baseline.rows.map((row) => [row.id, row]));
  if (current.rows.length !== baseline.rows.length || current.rows.some((row) => !before.has(row.id)))
    throw new Error("readback-rows-changed");
  const marked = new Set(baseline.marked.map((row) => row.id));
  const composed = new Map();
  for (const row of current.rows) {
    const base = before.get(row.id).sellerColumns;
    const seen = row.sellerColumns;
    if (!marked.has(row.id)) {
      if (!sellerEqual(base, seen)) throw new Error("non-canary-row-changed");
      continue;
    }
    const baseTotal = Number(base[TOTAL]);
    const basePrice = minorPrice(base[PRICE]);
    if (
      !sellerEqual(base, seen, [TOTAL, ADD, PRICE]) ||
      seen[TOTAL] !== String(baseTotal - 1) ||
      seen[ADD] !== "-1" ||
      minorOrNull(seen[PRICE]) !== basePrice + 1
    )
      throw new Error("canary-delta-refused");
    composed.set(row.id, { ...flat(row), [ADD]: String(baseTotal - Number(seen[TOTAL])), [PRICE]: price(basePrice) });
  }
  return baseline.marked.map((row) => composed.get(row.id));
}
function assertRestored(baseline, after) {
  const before = new Map(baseline.rows.map((row) => [row.id, row]));
  if (
    after.completeness !== null ||
    after.rows.length !== baseline.rows.length ||
    after.rows.some((row) => !before.has(row.id) || !sellerEqual(before.get(row.id).sellerColumns, row.sellerColumns))
  )
    throw new Error("final-read-not-restored");
}
const stopIfAborted = () => {
  if (abortReason) throw new Error(abortReason);
};
/** The floor separates every worker-origin start, reads included. A timer that wakes early waits again. */
async function floorWait() {
  stopIfAborted();
  while (lastWorkerStart !== null) {
    const wait = lastWorkerStart + SPACING_MS - clock.monotonic();
    if (wait <= 0) break;
    await Promise.race([clock.sleep(wait), aborted]);
    stopIfAborted();
  }
}
async function workerRequest(phase, body, issued = null) {
  const read = phase === "priorRead" || phase === "finalRead";
  await floorWait();
  // The latch learns of the hop before it is sent, so a worker that dies mid-hop cannot look unsent.
  try {
    await persist({ state: "running", lastHop: phase, mutationSent: mutationSent || !read });
  } catch {
    throw new Error("latch-unavailable");
  }
  stopIfAborted();
  const started = clock.monotonic();
  const startedAt = now();
  lastWorkerStart = started;
  lastHop = phase;
  if (!read) mutationSent = true;
  let response, forProduct, bytes;
  const controller = new AbortController();
  let timedOut = false;
  const disarm = clock.timer(HOP_TIMEOUT_MS[read ? "read" : "mutation"], () => {
    timedOut = true;
    controller.abort();
  });
  inFlight = controller;
  try {
    response = await fetch(`${workerOrigin}${read ? WORKER_READ_PATH : PATHS[phase]}`, {
      method: read ? "GET" : "POST",
      ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/x-www-form-urlencoded" } }),
      credentials: "include",
      redirect: "error",
      signal: controller.signal,
    });
    // The product matcher reads the body itself, so it gets its own copy before this one is consumed.
    forProduct = read ? null : response.clone();
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    // A refused redirect, a reset, a lost body, the time limit and a stop all land here. The failure's own
    // text never leaves. A mutation that ends this way was sent, so the batch records its outcome as unknown.
    throw new Error(
      timedOut ? `${phase}-timed-out` : controller.signal.aborted ? abortReason : `${phase}-transport-failed`,
    );
  } finally {
    disarm();
    inFlight = null;
  }
  // Every answered hop is recorded as it completes, so a stopped batch still leaves what it observed.
  const hop = {
    hop: phase,
    fields: read ? [] : formKeys(body),
    status: response.status,
    contentType: response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase() || "unknown",
    byteSize: bytes.byteLength,
    shape: null,
    durationMs: Math.max(1, Math.round(clock.monotonic() - started)),
    startedAt,
    completedAt: now(),
  };
  receipt.hops.push(hop);
  if (read) {
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("");
    return { response, text: new TextDecoder().decode(bytes), digest, hop };
  }
  try {
    if (response.status !== 200) throw new Error(`${phase}-refused`);
    const ack = classifyAcknowledgement(phase, new TextDecoder().decode(bytes), issued);
    hop.shape = ack.shape;
    // The worker must be answered the way the page was, wherever the page's answer was observed.
    const observed = page.shapes[phase];
    if (observed && !sameShape(observed, ack.shape)) throw new Error("ack-page-shape-mismatch");
    const type = ack.continuation === null ? null : continuationType(ack.continuation);
    try {
      await product.acknowledge(
        forProduct,
        { status: response.status, contentType: "application/json", maxBytes: 65_536, fields: ack.shape.fields },
        type || "url-safe-token",
      );
    } catch {
      throw new Error("product-acknowledgement-refused");
    }
    if (phase === "initialize" && !type) throw new Error("initialize-refused");
    return { continuation: ack.continuation, continuationField: ack.field, continuationType: type, hop };
  } finally {
    // An acknowledgement refused before the product matcher ran leaves that copy unread.
    forProduct.body?.cancel().catch(() => {});
  }
}
async function sendBatch(baseline) {
  const classification = product.founderClassification;
  const r0 = await workerRequest("priorRead");
  if (r0.response.status !== 200 || r0.hop.contentType !== "text/csv") throw new Error("readback-refused");
  const readbackHeader = headerOf(r0.text);
  // The product parser must read the same header, or the batch stops here, before any mutation.
  const current = product.parseTcgplayerStagedImportReadback(r0.text, { expectedHeader: readbackHeader });
  if (current.completeness !== null) throw new Error("readback-refused");
  receipt.readbackHeader = readbackHeader;
  if (
    readbackHeader.length !== baseline.header.length ||
    readbackHeader.some((column, at) => column !== baseline.header[at])
  )
    throw new Error("readback-header-changed");
  const composedRows = compensationRows(baseline, current);
  const filename = `founder-${clock.wall()}.csv`;
  const build = (stagedPricingUploadId) =>
    product.buildTcgplayerStagedImportEnvelope({
      classification,
      composedRows,
      continuation: { stagedPricingUploadId, batchFileName: filename },
    });
  const initial = build("pending");
  const init = await workerRequest("initialize", initial.initialize);
  receipt.continuation = { field: init.continuationField, type: init.continuationType };
  const envelope = build(init.continuation);
  if (envelope.initialize !== initial.initialize) throw new Error("initialize-depends-on-continuation");
  const issued = { field: init.continuationField, value: init.continuation };
  await workerRequest("upload", envelope.upload, issued);
  await workerRequest("finalize", envelope.finalize, issued);
  const r4 = await workerRequest("finalRead");
  if (r4.response.status !== 200 || r4.hop.contentType !== "text/csv") throw new Error("final-read-refused");
  receipt.readbackDigest = { priorRead: r0.digest, finalRead: r4.digest };
  // The batch is complete only when the final read shows every seller value back at the baseline.
  assertRestored(baseline, product.parseTcgplayerStagedImportReadback(r4.text, { expectedHeader: readbackHeader }));
  return {
    state: "batch-complete",
    restored: "yes",
    pageAcknowledgements: Object.fromEntries(
      mutationHopNames.map((hop) => [hop, page.shapes[hop] ? "matched" : "not-captured"]),
    ),
    receipt,
  };
}
async function runBatch(message, port) {
  await latchReady;
  await pageQueue;
  if (latchFailed) throw new Error("latch-unavailable");
  if (batch === "stopped") return stopRecord;
  if (batch === "running") throw new Error("batch-in-progress");
  if (batch === "complete") throw new Error("batch-already-run");
  if (readOnly === "running") throw new Error("read-only-in-progress");
  if (moveStep === "running") throw new Error("move-run-in-progress");
  if (!attached || !receipt) throw new Error("probe-not-attached");
  // The batch outlives one worker event, so it runs only while the options page holds its port open.
  if (!port || !ports.has(port)) throw new Error("options-page-required");
  if (message?.confirmation !== CONFIRMATION) throw new Error("confirmation-required");
  const baseline = readBaseline(message?.baseline);
  assertArmed(baseline);
  batch = "running";
  runPort = port;
  abortReason = null;
  aborted = new Promise((resolve) => (wakeAbort = resolve));
  // A run after a retryable stop records its own hops; the page-origin observation is kept.
  stopRecord = null;
  lastHop = null;
  mutationSent = false;
  Object.assign(receipt, { hops: [], continuation: null, readbackHeader: null });
  delete receipt.readbackDigest;
  try {
    await persist({ state: "running", lastHop: null, mutationSent: false });
  } catch {
    batch = "idle";
    throw new Error("latch-unavailable");
  }
  if (!ports.has(port)) abort("options-page-closed");
  if (!attached) abort("debugger-detached");
  // The worker holds itself alive for the batch: floor waits and a slow read have no event of their own.
  const release = clock.repeat(KEEP_ALIVE_MS, () =>
    Promise.resolve()
      .then(() => chrome.runtime.getPlatformInfo())
      .catch(() => {}),
  );
  try {
    const result = await sendBatch(baseline);
    batch = "complete";
    await persist({ state: "complete" }).catch(() => {});
    return result;
  } catch (error) {
    // Once a mutation may have left the worker, any refusal, loss or abort latches STOP: no rerun, no retry,
    // no later hop. A stop before that leaves the batch ready to run again, a full floor after its read.
    stopRecord = stopped(closedReason(error, "batch-failed"), lastHop, mutationSent);
    batch = stopRecord.stop === "retryable" ? "idle" : "stopped";
    await persist({ state: "stopped", record: stopRecord }).catch(() => {});
    return stopRecord;
  } finally {
    release();
    // A retryable stop keeps the page's forms in memory, so the same canary arms the next run.
    if (batch !== "idle") page = { bodies: [], shapes: page.shapes, continuation: null };
  }
}
// Response headers are named in the receipt only by these classes; their values never leave the worker.
const listedHeaders = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "content-disposition",
  "content-range",
  "link",
  "transfer-encoding",
  "cache-control",
  "etag",
  "last-modified",
  "vary",
  "date",
  "server",
]);
const credentialHeader = /^(?:set-cookie2?|cookie|(?:proxy-)?authorization)$/;
/** The response's header names as closed classes, or "refused" when any name is credential-shaped. */
function headerNameClasses(headers) {
  const names = new Set();
  for (const [name] of headers) {
    const lower = name.toLowerCase();
    if (credentialHeader.test(lower)) return "refused";
    names.add(listedHeaders.has(lower) ? lower : lower.startsWith("x-") ? "x-other" : "unlisted");
  }
  return [...names].sort();
}
/** The read-only receipt's content type: a closed class, never the provider's own media type text. */
const mediaClass = (headers) => {
  const value = headers.get("content-type");
  if (value === null) return "absent";
  const type = value.split(";", 1)[0].trim().toLowerCase();
  if (type === "application/json" || /^application\/[a-z0-9.-]+\+json$/.test(type)) return "json";
  if (type === "text/csv" || type === "application/csv") return "csv";
  if (type === "text/plain") return "text";
  if (type === "text/html") return "html";
  return "other";
};
function encodingClass(value) {
  if (value === null) return "absent";
  const encoding = value.trim().toLowerCase();
  return ["identity", "gzip", "br"].includes(encoding) ? encoding : "other";
}
/** The export's file name is classified against the portal's timestamped pattern and never echoed. */
function dispositionClass(value) {
  if (value === null) return "absent";
  const [type, ...params] = value.split(";");
  if (type.trim().toLowerCase() !== "attachment") return "other";
  let name = null;
  for (const param of params) {
    const at = param.indexOf("=");
    if (at < 0) continue;
    const key = param.slice(0, at).trim().toLowerCase();
    let raw = param.slice(at + 1).trim();
    if (key === "filename*") {
      raw = raw.replace(/^[A-Za-z0-9-]*'[^']*'/, "");
      try {
        raw = decodeURIComponent(raw);
      } catch {
        raw = "";
      }
    } else if (key !== "filename") continue;
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1);
    name ??= raw;
  }
  return name !== null && /^TCGplayer__My[A-Za-z_]*Pricing_\d+_\d+\.csv$/.test(name)
    ? "attachment-timestamp-name"
    : "attachment-other-name";
}
const lengthClass = (value, bytes) =>
  value === null ? "absent" : value.trim() === String(bytes) ? "equal" : "different";
const terminatorOf = (text) => (text.endsWith("\r\n") ? "crlf" : text.endsWith("\n") ? "lf" : "none");
const responseTypes = ["basic", "cors", "default", "error", "opaque", "opaqueredirect"];
const emptyReadOnlyReceipt = () => ({
  schemaVersion: 1,
  kind: "tcgplayer-staged-read-only-observation",
  capturedAt: now(),
  identity: { before: null, after: null, sameSeller: "unknown" },
  stagedRead: null,
});
/** The seller key in an identity answer, held in memory for the same-seller comparison only. */
function sellerKeyOf(bytes) {
  try {
    const key = JSON.parse(new TextDecoder().decode(bytes))?.seller?.sellerKey;
    return typeof key === "string" && key.trim() && key.length <= 512 ? key : null;
  } catch {
    return null;
  }
}
/**
 * One read-only request: a GET, never a write. The identity read refuses a redirect as the seller connector
 * does; the Staged read takes it manually so the receipt can say a redirect happened without following it.
 */
async function readOnlyRequest(phase) {
  await floorWait();
  // As for the batch, the latch learns of the read before it is sent.
  try {
    await persistReadOnly({ state: "running", lastHop: phase, readSent: true });
  } catch {
    throw new Error("latch-unavailable");
  }
  stopIfAborted();
  const started = clock.monotonic();
  lastWorkerStart = started;
  readOnlyLastHop = phase;
  readSent = true;
  const kind = phase === "stagedRead" ? "staged" : "identity";
  const controller = new AbortController();
  let timedOut = false;
  const disarm = clock.timer(HOP_TIMEOUT_MS[kind === "staged" ? "read" : "identity"], () => {
    timedOut = true;
    controller.abort();
  });
  inFlight = controller;
  let response, bytes;
  try {
    response = await fetch(
      readOnlyUrls[kind],
      kind === "staged"
        ? { method: "GET", credentials: "include", redirect: "manual", signal: controller.signal }
        : { method: "GET", credentials: "include", redirect: "error", cache: "no-store", signal: controller.signal },
    );
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    throw new Error(
      timedOut ? `${phase}-timed-out` : controller.signal.aborted ? abortReason : `${phase}-transport-failed`,
    );
  } finally {
    disarm();
    inFlight = null;
  }
  return { response, bytes, url: readOnlyUrls[kind], durationMs: Math.max(1, Math.round(clock.monotonic() - started)) };
}
async function readIdentity(phase) {
  const { response, bytes } = await readOnlyRequest(phase);
  const sellerKey = response.status === 200 ? sellerKeyOf(bytes) : null;
  readOnlyReceipt.identity[phase === "identityBefore" ? "before" : "after"] = {
    status: response.status,
    contentType: mediaClass(response.headers),
    sellerKey: sellerKey === null ? "absent" : "present",
  };
  return { status: response.status, sellerKey };
}
async function sendReadOnly(baseline) {
  const before = await readIdentity("identityBefore");
  if (before.status !== 200) throw new Error("identity-before-refused");
  if (before.sellerKey === null) throw new Error("identity-before-seller-absent");
  const { response, bytes, url, durationMs } = await readOnlyRequest("stagedRead");
  const text = new TextDecoder().decode(bytes);
  const redirected =
    response.type === "opaqueredirect" || response.redirected || (response.status >= 300 && response.status < 400);
  let parsed = null;
  let header = null;
  if (!redirected && response.status === 200) {
    try {
      header = headerOf(text);
      parsed = product.parseTcgplayerStagedImportReadback(text, { expectedHeader: header });
      if (parsed.completeness !== null) parsed = null;
    } catch {
      parsed = null;
    }
  }
  const pageRows = new Map(baseline.rows.map((row) => [row.id, row]));
  // The read equals the page export as the batch's final read must: the same header, the same row IDs once
  // each, and every seller column equal. Only the provider's market columns are left out.
  const equal =
    parsed !== null &&
    header.length === baseline.header.length &&
    header.every((column, at) => column === baseline.header[at]) &&
    parsed.rows.length === baseline.rows.length &&
    new Set(parsed.rows.map((row) => row.id)).size === parsed.rows.length &&
    parsed.rows.every(
      (row) => pageRows.has(row.id) && sellerEqual(pageRows.get(row.id).sellerColumns, row.sellerColumns),
    );
  const headers = response.headers;
  const observed = {
    status: response.status,
    responseType: responseTypes.includes(response.type) ? response.type : "other",
    redirected: redirected ? "yes" : "no",
    finalUrl: response.url === url ? "same" : "different",
    contentType: mediaClass(headers),
    headerNames: headerNameClasses(headers),
    contentLength: lengthClass(headers.get("content-length"), bytes.byteLength),
    contentEncoding: encodingClass(headers.get("content-encoding")),
    contentDisposition: dispositionClass(headers.get("content-disposition")),
    contentRange: headers.has("content-range") ? "present" : "absent",
    link: headers.has("link") ? "present" : "absent",
    terminator: terminatorOf(text),
    rows: parsed === null ? null : parsed.rows.length,
    pageRows: baseline.rows.length,
    equalsPageExport: equal ? "yes" : "no",
    durationMs,
  };
  readOnlyReceipt.stagedRead = observed;
  if (redirected) throw new Error("staged-read-redirected");
  if (response.status !== 200 || observed.contentType !== "csv") throw new Error("staged-read-refused");
  if (parsed === null) throw new Error("staged-read-unreadable");
  if (!equal) throw new Error("staged-read-mismatch");
  const after = await readIdentity("identityAfter");
  // Compared in memory only: neither key, nor any digest of one, reaches the receipt.
  readOnlyReceipt.identity.sameSeller =
    after.sellerKey === null ? "unknown" : after.sellerKey === before.sellerKey ? "yes" : "no";
  if (after.status !== 200) throw new Error("identity-after-refused");
  if (after.sellerKey === null) throw new Error("identity-after-seller-absent");
  if (after.sellerKey !== before.sellerKey) throw new Error("identity-seller-changed");
  return { state: "read-only-complete", receipt: readOnlyReceipt };
}
/**
 * The read-only run: an identity read, one Staged read compared with the operator's page export, and the
 * identity read again. No canary, no debugger and no write; the batch's floor and time limits still apply.
 */
async function runReadOnly(message, port) {
  await latchReady;
  // Without either latch the floor since the last request is unknown, so nothing is sent.
  if (latchFailed || readOnlyLatchFailed) throw new Error("latch-unavailable");
  if (readOnly === "running") throw new Error("read-only-in-progress");
  if (batch === "running") throw new Error("batch-in-progress");
  if (moveStep === "running") throw new Error("move-run-in-progress");
  if (!port || !ports.has(port)) throw new Error("options-page-required");
  if (message?.confirmation !== READ_ONLY_CONFIRMATION) throw new Error("confirmation-required");
  const baseline = readPageBaseline(message?.baseline);
  const previousReadOnly = readOnly;
  readOnly = "running";
  runPort = port;
  abortReason = null;
  aborted = new Promise((resolve) => (wakeAbort = resolve));
  readOnlyStop = null;
  readOnlyLastHop = null;
  readSent = false;
  readOnlyReceipt = emptyReadOnlyReceipt();
  try {
    await persistReadOnly({ state: "running", lastHop: null, readSent: false });
  } catch {
    readOnly = previousReadOnly;
    throw new Error("latch-unavailable");
  }
  if (!ports.has(port)) abort("options-page-closed");
  const release = clock.repeat(KEEP_ALIVE_MS, () =>
    Promise.resolve()
      .then(() => chrome.runtime.getPlatformInfo())
      .catch(() => {}),
  );
  try {
    const result = await sendReadOnly(baseline);
    readOnly = "complete";
    await persistReadOnly({ state: "complete" }).catch(() => {});
    return result;
  } catch (error) {
    // No read-only stop is final: the next run waits out the floor from the last request it sent.
    readOnlyStop = readOnlyStopped(closedReason(error, "read-only-failed"), readOnlyLastHop, readSent);
    readOnly = "idle";
    await persistReadOnly({ state: "stopped", record: readOnlyStop }).catch(() => {});
    return readOnlyStop;
  } finally {
    release();
  }
}
/**
 * One request of the Move to Live run, by name: a GET for a read and a form POST for a write, never anything
 * else. A redirect is not followed. Each request has its own time limit, and Stop or a closed options page
 * ends it; its failure text never leaves.
 */
async function moveRunRequest(kind, body) {
  if (!Object.hasOwn(moveRunUrls, kind)) throw new Error("request-refused");
  const read = kind === "liveRead" || kind === "stagedRead";
  if (read !== (body === null) || (!read && typeof body !== "string")) throw new Error("request-refused");
  if (abortReason) throw new Error(abortReason);
  // The batch and the read-only run keep their own floor from this request too.
  lastWorkerStart = clock.monotonic();
  const controller = new AbortController();
  let timedOut = false;
  const disarm = clock.timer(MOVE_RUN_TIMEOUT_MS[kind], () => {
    timedOut = true;
    controller.abort();
  });
  inFlight = controller;
  try {
    const response = await fetch(moveRunUrls[kind], {
      method: read ? "GET" : "POST",
      // The staged hops go as the qualified batch sent them; the move goes as the product executor sends it.
      ...(read
        ? {}
        : {
            body,
            headers: {
              "Content-Type":
                kind === "move"
                  ? "application/x-www-form-urlencoded; charset=UTF-8"
                  : "application/x-www-form-urlencoded",
            },
          }),
      credentials: "include",
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
    });
    const redirected =
      response.type === "opaqueredirect" || response.redirected || (response.status >= 300 && response.status < 400);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, contentType: response.headers.get("content-type"), redirected, bytes };
  } catch {
    throw new Error(
      timedOut
        ? `${kind}-timed-out`
        : controller.signal.aborted
          ? abortReason || "stopped"
          : `${kind}-transport-failed`,
    );
  } finally {
    disarm();
    inFlight = null;
  }
}
const moveRun = product.createMoveToLiveRun({
  request: moveRunRequest,
  wait: async (ms) => {
    await Promise.race([clock.sleep(ms), aborted]);
    if (abortReason) throw new Error(abortReason);
  },
  stopReason: () => abortReason,
  wall: () => clock.wall(),
  monotonic: () => clock.monotonic(),
  load: async () => (await chrome.storage.local.get(MOVE_RUN_KEY))?.[MOVE_RUN_KEY],
  save: (journal) => chrome.storage.local.set({ [MOVE_RUN_KEY]: journal }),
  digest: async (bytes) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join(""),
});
/**
 * One armed step of the Move to Live run. The step, its typed phrase and the operator's Live and Staged
 * baselines come with the message; the run itself decides, from its journal and fresh reads, whether the step
 * may write.
 */
async function runMoveStep(message, port) {
  await latchReady;
  if (batch === "running") throw new Error("batch-in-progress");
  if (readOnly === "running") throw new Error("read-only-in-progress");
  if (moveStep === "running") throw new Error("move-run-in-progress");
  // A step outlives one worker event, so it runs only while the options page holds its port open.
  if (!port || !ports.has(port)) throw new Error("options-page-required");
  moveStep = "running";
  runPort = port;
  abortReason = null;
  aborted = new Promise((resolve) => (wakeAbort = resolve));
  const release = clock.repeat(KEEP_ALIVE_MS, () =>
    Promise.resolve()
      .then(() => chrome.runtime.getPlatformInfo())
      .catch(() => {}),
  );
  try {
    return await moveRun.run({
      step: message?.step,
      confirmation: message?.confirmation,
      baseline: message?.baseline,
      stagedBaseline: message?.stagedBaseline,
    });
  } finally {
    release();
    moveStep = "idle";
  }
}
const post = (port, message) => {
  try {
    port.postMessage(message);
  } catch {
    // The page has gone; the result stays available through the status command.
  }
};
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== OPTIONS_PORT) return port.disconnect();
  ports.add(port);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (port === runPort) abort("options-page-closed");
  });
  port.onMessage.addListener((message) => {
    // The options page pings while it is open; each ping is an event that keeps this worker alive.
    if (message?.type === "ping") return post(port, { type: "pong" });
    if (message?.type === "run-read-only")
      return void runReadOnly(message, port).then(
        (result) => post(port, { type: "read-only-result", result }),
        (error) => post(port, { type: "read-only-result", result: refused(error) }),
      );
    if (message?.type === "run-move-step")
      return void runMoveStep(message, port).then(
        (result) => post(port, { type: "move-step-result", result }),
        (error) => post(port, { type: "move-step-result", result: moveRun.refusal(error) }),
      );
    if (message?.type !== "run-batch") return;
    runBatch(message, port).then(
      (result) => post(port, { type: "batch-result", result }),
      (error) => post(port, { type: "batch-result", result: refused(error) }),
    );
  });
});
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    await latchReady;
    if (message?.type === "start") return sendResponse(await start());
    if (message?.type === "stop") return sendResponse(await stop());
    // A batch needs the options page's open port; a one-off message cannot keep the worker alive for it.
    if (message?.type === "run-batch" || message?.type === "run-read-only" || message?.type === "run-move-step")
      return sendResponse({ state: "stopped", reason: "options-page-required" });
    if (message?.type === "receipt") return sendResponse({ receipt });
    if (message?.type === "read-only-receipt") return sendResponse({ receipt: readOnlyReceipt });
    if (message?.type === "move-receipt") return sendResponse({ receipt: await moveRun.receipt() });
    if (message?.type === "status")
      return sendResponse({
        state: attached ? "capturing" : "stopped",
        batch,
        hops: receipt?.hops.length || 0,
        pageForms: receipt?.pageOrigin.forms.length || 0,
        optionsPage: ports.size ? "connected" : "absent",
        ...(stopRecord ? { stop: stopRecord } : {}),
        readOnly,
        ...(readOnlyStop ? { readOnlyStop } : {}),
        moveToLive: await moveRun.status(),
      });
    return sendResponse({ state: "stopped", reason: "unknown-command" });
  })().catch((error) => sendResponse(refused(error)));
  return true;
});
