// An extension service worker has no dynamic import, so the bundled product runtime is imported statically.
import * as product from "./product-runtime.js";

const HOST = "https://store.tcgplayer.com";
const READ_PATH = "/admin/pricing/downloadstagedinventoryexportcsv";
// Worker-origin reads use the exact path the product qualifies; page events are matched case-insensitively.
const WORKER_READ_PATH = "/Admin/Pricing/DownloadStagedInventoryExportCSV";
const PATHS = Object.freeze({
  initialize: "/admin/pricing/initializeexportcsv",
  upload: "/admin/pricing/uploadexportcsv",
  finalize: "/admin/pricing/finalizeexportcsv",
});
const phases = ["priorRead", "initialize", "upload", "finalize", "finalRead"];
const mutationHops = new Set(["initialize", "upload", "finalize"]);
const SPACING_MS = 60_000;
// Loopback harness seam for the integration tests. Nothing can set this global inside the shipped service
// worker, and only a literal 127.0.0.1 origin is admitted, which the manifest's host permissions never grant.
const harness = globalThis.__qualificationProbeHarness ?? null;
if (harness && !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(String(harness.origin)))
  throw new Error("harness-origin-refused");
const workerOrigin = harness ? harness.origin : HOST;
const clock = harness?.clock ?? {
  wall: () => Date.now(),
  monotonic: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
let target = null;
let attached = false;
let receipt = null;
let requests = new Map();
let lastWorkerStart = null;
// idle -> running -> complete | stopped. A worker runs one batch; STOP latches until the extension is reloaded.
let batch = "idle";
let stopRecord = null;
let mutationSent = false;
let lastHop = null;
const now = () => new Date(clock.wall()).toISOString();
const emptyReceipt = () => ({
  schemaVersion: 1,
  kind: "tcgplayer-staged-import-capture",
  providerBuild: "unknown",
  capturedAt: now(),
  pageOrigin: { host: "store.tcgplayer.com", forms: [] },
  hops: [],
  continuation: null,
  readbackHeader: null,
});
const normalizeKey = (key) => key.replace(/\[\d+\]/g, "[n]");
function closedShape(text, continuationKey = null) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = [];
  for (const key of Object.keys(value)) {
    const item = value[key];
    let closed;
    if (item === true || item === false || item === null) closed = { kind: "literal", value: item };
    else if (Array.isArray(item) && item.length === 0) closed = { kind: "empty-array" };
    else if (item === "") closed = { kind: "empty-string" };
    else if (
      continuationKey === key &&
      ((typeof item === "string" && item.length > 0 && item.length <= 128) || (Number.isSafeInteger(item) && item > 0))
    )
      closed = { kind: "continuation" };
    else return null;
    fields.push({ key, value: closed });
  }
  return { kind: "top-level", fields };
}
function continuationType(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return "positive-integer";
  if (/^[1-9]\d{0,15}$/.test(value)) return "positive-integer";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return "uuid";
  if (/^[A-Za-z0-9_-]{1,128}$/.test(value)) return "url-safe-token";
  return null;
}
function requestKeys(postData, contentType) {
  if (!mutationHops.has("initialize") || !/^(?:application\/x-www-form-urlencoded)(?:\s*;|$)/i.test(contentType || ""))
    throw new Error("mutation-content-type-refused");
  const keys = [];
  for (const [key] of new URLSearchParams(postData || "")) keys.push(normalizeKey(key));
  return [...new Set(keys)];
}
function addHop(hop) {
  if (!receipt) return;
  const index = receipt.hops.findIndex((item) => item.hop === hop.hop);
  if (index >= 0) receipt.hops.splice(index, 1, hop);
  else receipt.hops.push(hop);
}
function phaseFor(url) {
  const parsed = new URL(url);
  if (parsed.origin !== HOST) return null;
  const path = parsed.pathname.toLowerCase();
  if (path === READ_PATH) return receipt?.hops.some((hop) => hop.hop === "priorRead") ? "finalRead" : "priorRead";
  return Object.entries(PATHS).find(([, candidate]) => candidate === path)?.[0] ?? null;
}
async function capturePageResponse(requestId, record, params) {
  const response = params.response || {};
  const contentType = String(response.mimeType || "unknown");
  // CSV bodies are intentionally never fetched through CDP; only status, MIME and encoded bytes survive.
  let shape = null;
  if (contentType.toLowerCase() === "application/json") {
    try {
      const body = await chrome.debugger.sendCommand(target, "Network.getResponseBody", { requestId });
      shape = closedShape(body?.body || "");
    } catch {}
  }
  record.response = { status: Number(response.status), contentType, shape };
}
async function onEvent(source, method, params) {
  if (!attached || !target || source.tabId !== target.tabId) return;
  if (method === "Network.requestWillBeSent") {
    const hop = phaseFor(params.request?.url || "");
    if (!hop) return;
    const contentType = params.request?.headers?.["Content-Type"] || params.request?.headers?.["content-type"] || "";
    const fields = mutationHops.has(hop) ? requestKeys(params.request?.postData, contentType) : [];
    const record = { hop, fields, startedAt: now(), startedMono: Number(params.timestamp || 0) };
    requests.set(params.requestId, record);
    if (mutationHops.has(hop)) receipt.pageOrigin.forms.push({ hop, fields });
    return;
  }
  const record = requests.get(params.requestId);
  if (!record) return;
  if (method === "Network.responseReceived") record.responseParams = params;
  if (method === "Network.loadingFinished") {
    if (record.responseParams) await capturePageResponse(params.requestId, record, record.responseParams);
    const durationMs =
      record.startedMono && params.timestamp
        ? Math.max(0, Math.round((params.timestamp - record.startedMono) * 1000))
        : 0;
    addHop({
      hop: record.hop,
      fields: record.fields,
      status: record.response?.status ?? null,
      contentType: record.response?.contentType ?? null,
      byteSize: Number(params.encodedDataLength || 0),
      shape: record.response?.shape ?? null,
      durationMs,
      startedAt: record.startedAt,
      completedAt: now(),
    });
    requests.delete(params.requestId);
  }
}
chrome.debugger.onEvent.addListener(onEvent);
chrome.debugger.onDetach.addListener((source) => {
  if (target && source.tabId === target.tabId) attached = false;
});
async function start() {
  if (attached) return { state: "capturing" };
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs[0];
  if (!tab?.id || !tab.url || new URL(tab.url).origin !== HOST)
    return { state: "stopped", reason: "active-store-tab-required" };
  target = { tabId: tab.id };
  receipt = emptyReceipt();
  await chrome.debugger.attach(target, "1.3");
  await chrome.debugger.sendCommand(target, "Network.enable", {
    maxTotalBufferSize: 1_000_000,
    maxResourceBufferSize: 256_000,
  });
  attached = true;
  return { state: "capturing", tabId: tab.id };
}
async function stop() {
  if (target && attached) await chrome.debugger.detach(target).catch(() => {});
  attached = false;
  requests.clear();
  return { state: "stopped" };
}
function minorPrice(value) {
  if (!/^\d+(?:\.\d{1,4})?$/.test(value) || /[^0]/.test((value.split(".")[1] || "").slice(2)))
    throw new Error("price-invalid");
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0").slice(0, 2));
}
function price(minor) {
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}
function selectedRows(rows) {
  const eligible = rows.filter(
    (row) =>
      /^\d+$/.test(row["TCGplayer Id"] || "") &&
      Number(row["Total Quantity"]) >= 2 &&
      /^\d+$/.test(row["Total Quantity"] || "") &&
      (() => {
        try {
          minorPrice(row["TCG Marketplace Price"]);
          return true;
        } catch {
          return false;
        }
      })(),
  );
  const preferred = ["8527463", "8527473"]
    .map((id) => eligible.find((row) => row["TCGplayer Id"] === id))
    .filter(Boolean);
  return preferred.length === 2 ? preferred : eligible.slice(0, 2);
}
async function workerRequest(phase, body) {
  const read = phase === "priorRead" || phase === "finalRead";
  // The floor separates every worker-origin start, reads included. A timer that wakes early waits again.
  while (lastWorkerStart !== null) {
    const wait = lastWorkerStart + SPACING_MS - clock.monotonic();
    if (wait <= 0) break;
    await clock.sleep(wait);
  }
  const started = clock.monotonic();
  const startedAt = now();
  lastWorkerStart = started;
  lastHop = phase;
  if (!read) mutationSent = true;
  let response, forProduct, bytes;
  try {
    response = await fetch(`${workerOrigin}${read ? WORKER_READ_PATH : PATHS[phase]}`, {
      method: read ? "GET" : "POST",
      ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/x-www-form-urlencoded" } }),
      credentials: "include",
      redirect: "error",
    });
    // The product matcher reads the body itself, so it gets its own copy before this one is consumed.
    forProduct = read ? null : response.clone();
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    // A refused redirect, a reset and a lost body all land here. The failure's own text never leaves.
    throw new Error(`${phase}-transport-failed`);
  }
  const durationMs = Math.max(0, Math.round(clock.monotonic() - started));
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase() || "unknown";
  const hop = (shape) => ({
    hop: phase,
    fields: [],
    status: response.status,
    contentType,
    byteSize: bytes.byteLength,
    shape,
    durationMs,
    startedAt,
    completedAt: now(),
  });
  if (read) {
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("");
    return { response, text: new TextDecoder().decode(bytes), digest, hop: hop(null) };
  }
  try {
    const text = new TextDecoder().decode(bytes);
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("ack-json-refused");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("ack-top-level-refused");
    const entries = Object.entries(raw);
    const strings = entries.filter(([, value]) => typeof value === "string" && value !== "");
    if (phase !== "initialize" && strings.length) throw new Error("ack-string-refused");
    // Initialize hands back one continuation: a non-empty string or, as the product matcher admits, a positive integer.
    const carriers =
      phase === "initialize"
        ? [...strings, ...entries.filter(([, value]) => Number.isSafeInteger(value) && value > 0)]
        : [];
    if (phase === "initialize" && carriers.length !== 1) throw new Error("continuation-not-unique");
    const field = carriers[0]?.[0] ?? null;
    const continuation = field === null ? null : String(carriers[0][1]);
    const shape = closedShape(text, field);
    if (!shape) throw new Error("ack-shape-refused");
    const candidate = {
      status: response.status,
      contentType: "application/json",
      maxBytes: 65_536,
      fields: shape.fields,
    };
    try {
      await product.acknowledge(
        forProduct,
        candidate,
        (continuation && continuationType(continuation)) || "url-safe-token",
      );
    } catch {
      throw new Error("product-acknowledgement-refused");
    }
    return {
      response,
      continuation,
      continuationField: field,
      continuationType: continuation ? continuationType(continuation) : null,
      hop: hop(shape),
    };
  } finally {
    // An acknowledgement refused before the product matcher ran leaves that copy unread.
    forProduct.body?.cancel().catch(() => {});
  }
}
async function sendBatch() {
  const r0 = await workerRequest("priorRead");
  if (r0.response.status !== 200 || r0.hop.contentType !== "text/csv") throw new Error("readback-refused");
  const readbackHeader = r0.text.slice(0, r0.text.indexOf("\n")).replace(/\r$/, "").split(",");
  // The product parser must read the same header, or the batch stops here, before any mutation.
  const parsed = product.parseTcgplayerStagedImportReadback(r0.text, { expectedHeader: readbackHeader });
  const rowsFromProduct = parsed.rows.map((row) => ({
    ...row.marketColumns,
    ...row.sellerColumns,
    "TCGplayer Id": row.id,
  }));
  const rows = selectedRows(rowsFromProduct);
  if (rows.length !== 2) throw new Error("two-eligible-rows-required");
  const composed = rows.map((row) => ({
    ...row,
    "Add to Quantity": "-1",
    "TCG Marketplace Price": price(minorPrice(row["TCG Marketplace Price"]) + 1),
  }));
  const filename = `founder-${clock.wall()}.csv`;
  const initialEnvelope = product.buildTcgplayerStagedImportEnvelope({
    classification: product.founderClassification,
    composedRows: composed,
    continuation: { stagedPricingUploadId: "pending", batchFileName: filename },
  });
  const init = await workerRequest("initialize", initialEnvelope.initialize);
  if (init.response.status !== 200 || !init.continuation || !init.continuationType)
    throw new Error("initialize-refused");
  const envelope = product.buildTcgplayerStagedImportEnvelope({
    classification: product.founderClassification,
    composedRows: composed,
    continuation: { stagedPricingUploadId: init.continuation, batchFileName: filename },
  });
  const upload = await workerRequest("upload", envelope.upload);
  if (upload.response.status !== 200) throw new Error("upload-refused");
  const finalize = await workerRequest("finalize", envelope.finalize);
  if (finalize.response.status !== 200) throw new Error("finalize-refused");
  const r4 = await workerRequest("finalRead");
  if (r4.response.status !== 200) throw new Error("final-read-refused");
  receipt.hops = [r0.hop, init.hop, upload.hop, finalize.hop, r4.hop];
  receipt.readbackHeader = readbackHeader;
  receipt.readbackDigest = { priorRead: r0.digest, finalRead: r4.digest };
  receipt.continuation = { field: init.continuationField, type: init.continuationType };
  receipt.providerBuild = "worker-origin-observed";
  return { state: "batch-complete", receipt };
}
async function runBatch() {
  if (batch === "stopped") return stopRecord;
  if (batch === "running") throw new Error("batch-in-progress");
  if (batch === "complete") throw new Error("batch-already-run");
  if (!attached || !receipt) throw new Error("probe-not-attached");
  batch = "running";
  try {
    const result = await sendBatch();
    batch = "complete";
    return result;
  } catch (error) {
    // From the first request on, any refusal or loss latches STOP: no rerun, no retry, no later hop.
    const reason = String(error?.message || "");
    batch = "stopped";
    stopRecord = Object.freeze({
      state: "stopped",
      reason: /^[a-z][A-Za-z0-9-]{0,63}$/.test(reason) ? reason : "batch-failed",
      lastHop,
      outcome: mutationSent ? "outcome-unknown" : "refused",
      mutationSent: mutationSent ? "yes" : "no",
      stop: "latched",
    });
    return stopRecord;
  }
}
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "start") return sendResponse(await start());
    if (message?.type === "stop") return sendResponse(await stop());
    if (message?.type === "run-batch") return sendResponse(await runBatch());
    if (message?.type === "receipt") return sendResponse({ receipt });
    if (message?.type === "status")
      return sendResponse({ state: attached ? "capturing" : "stopped", hops: receipt?.hops.length || 0 });
    return sendResponse({ state: "stopped", reason: "unknown-command" });
  })().catch((error) => sendResponse({ state: "stopped", reason: String(error?.message || error) }));
  return true;
});
