const HOST = "https://store.tcgplayer.com";
const READ_PATH = "/admin/pricing/downloadstagedinventoryexportcsv";
const PATHS = Object.freeze({
  initialize: "/admin/pricing/initializeexportcsv",
  upload: "/admin/pricing/uploadexportcsv",
  finalize: "/admin/pricing/finalizeexportcsv",
});
const phases = ["priorRead", "initialize", "upload", "finalize", "finalRead"];
const mutationHops = new Set(["initialize", "upload", "finalize"]);
const SPACING_MS = 60_000;
let target = null;
let attached = false;
let receipt = null;
let requests = new Map();
let lastWorkerStart = 0;
const now = () => new Date().toISOString();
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
    else if (continuationKey === key && typeof item === "string" && item.length > 0 && item.length <= 128)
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
function parseCsv(text) {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\\r?\\n/)
    .filter(Boolean);
  const parse = (line) => {
    const cells = [];
    let cell = "",
      quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"' && quoted && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = !quoted;
      else if (c === "," && !quoted) {
        cells.push(cell);
        cell = "";
      } else cell += c;
    }
    if (quoted) throw new Error("csv-quote");
    cells.push(cell);
    return cells;
  };
  if (!lines.length) throw new Error("readback-empty");
  const header = parse(lines[0]);
  const rows = lines.slice(1).map((line) => {
    const cells = parse(line);
    if (cells.length !== header.length) throw new Error("readback-width");
    return Object.fromEntries(header.map((key, i) => [key, cells[i]]));
  });
  return { header, rows };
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
function bodyFor(kind, rows, continuation, filename) {
  const params = new URLSearchParams();
  const fields =
    kind === "initialize"
      ? ["filename", "type"]
      : kind === "upload"
        ? [
            "data[n][Id]",
            "data[n][ProductConditionId]",
            "data[n][CategoryName]",
            "data[n][SetName]",
            "data[n][ProductName]",
            "data[n][ConditionName]",
            "data[n][AddToQuantity]",
            "data[n][MyPrice]",
            "data[n][ProOnlineStoreReserveQuantity]",
            "data[n][ProOnlineStorePrice]",
            "data[n][Number]",
            "data[n][isPriceValid]",
            "stagedPricingUploadId",
            "fileName",
            "type",
          ]
        : ["stagedPricingUploadId", "productCount", "type"];
  for (const [index, row] of rows.entries())
    for (const field of fields.filter((key) => key.includes("[n]"))) {
      const key = field.replace("[n]", `[${index}]`);
      const source = {
        "data[n][Id]": row["TCGplayer Id"],
        "data[n][ProductConditionId]": row["ProductConditionId"] || row["Condition"],
        "data[n][CategoryName]": row["CategoryName"] || row["Product Line"],
        "data[n][SetName]": row["SetName"] || row["Set Name"],
        "data[n][ProductName]": row["ProductName"] || row["Product Name"],
        "data[n][ConditionName]": row["ConditionName"] || row["Condition"],
        "data[n][AddToQuantity]": row["Add to Quantity"],
        "data[n][MyPrice]": row["TCG Marketplace Price"],
        "data[n][ProOnlineStoreReserveQuantity]": "",
        "data[n][ProOnlineStorePrice]": "",
        "data[n][Number]": row.Number,
        "data[n][isPriceValid]": "true",
      }[field];
      if (typeof source !== "string") throw new Error("row-field-missing");
      params.append(key, source);
    }
  for (const field of fields.filter((key) => !key.includes("[n]")))
    params.append(
      field,
      field === "filename" || field === "fileName"
        ? filename
        : field === "type"
          ? "csv"
          : field === "stagedPricingUploadId"
            ? continuation
            : String(rows.length),
    );
  return params.toString();
}
async function workerRequest(phase, body, continuationField = null) {
  const started = performance.now();
  const response = await fetch(`${HOST}${phase === "priorRead" || phase === "finalRead" ? READ_PATH : PATHS[phase]}`, {
    method: phase === "priorRead" || phase === "finalRead" ? "GET" : "POST",
    ...(body === undefined ? {} : { body, headers: { "Content-Type": "application/x-www-form-urlencoded" } }),
    credentials: "include",
    redirect: "error",
  });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const durationMs = Math.max(0, Math.round(performance.now() - started));
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase() || "unknown";
  if (phase === "priorRead" || phase === "finalRead") {
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("");
    return {
      response,
      text: new TextDecoder().decode(bytes),
      hop: {
        hop: phase,
        fields: [],
        status: response.status,
        contentType,
        byteSize: bytes.byteLength,
        shape: null,
        digest,
        durationMs,
        startedAt: now(),
        completedAt: now(),
      },
    };
  }
  const text = new TextDecoder().decode(bytes);
  const raw = JSON.parse(text);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("ack-top-level-refused");
  const values = Object.values(raw);
  const strings = Object.entries(raw).filter(([, value]) => typeof value === "string" && value !== "");
  if (phase !== "initialize" && strings.length) throw new Error("ack-string-refused");
  if (phase === "initialize" && strings.length !== 1) throw new Error("continuation-not-unique");
  const field = strings[0]?.[0] || null;
  const shape = closedShape(text, field);
  if (!shape) throw new Error("ack-shape-refused");
  const continuation = strings[0]?.[1];
  return {
    response,
    continuation,
    continuationField: field,
    continuationType: continuation ? continuationType(continuation) : null,
    hop: {
      hop: phase,
      fields: [],
      status: response.status,
      contentType,
      byteSize: bytes.byteLength,
      shape,
      durationMs,
      startedAt: now(),
      completedAt: now(),
    },
  };
}
async function runBatch() {
  if (!attached || !receipt) throw new Error("probe-not-attached");
  const r0 = await workerRequest("priorRead");
  if (r0.response.status !== 200 || r0.hop.contentType !== "text/csv") throw new Error("readback-refused");
  const readback = parseCsv(r0.text);
  const rows = selectedRows(readback.rows);
  if (rows.length !== 2) throw new Error("two-eligible-rows-required");
  const composed = rows.map((row) => ({
    ...row,
    "Add to Quantity": "-1",
    "TCG Marketplace Price": price(minorPrice(row["TCG Marketplace Price"]) + 1),
  }));
  const filename = `founder-${Date.now()}.csv`;
  const init = await workerRequest("initialize", bodyFor("initialize", composed, "pending", filename));
  if (init.response.status !== 200 || !init.continuation || !init.continuationType)
    throw new Error("initialize-refused");
  const upload = await workerRequest("upload", bodyFor("upload", composed, init.continuation, filename));
  if (upload.response.status !== 200) throw new Error("upload-refused");
  await new Promise((resolve) => setTimeout(resolve, SPACING_MS));
  const finalize = await workerRequest("finalize", bodyFor("finalize", composed, init.continuation, filename));
  if (finalize.response.status !== 200) throw new Error("finalize-refused");
  await new Promise((resolve) => setTimeout(resolve, SPACING_MS));
  const r4 = await workerRequest("finalRead");
  if (r4.response.status !== 200) throw new Error("final-read-refused");
  receipt.hops = [r0.hop, init.hop, upload.hop, finalize.hop, r4.hop];
  receipt.readbackHeader = readback.header;
  receipt.readbackDigest = { priorRead: r0.hop.digest, finalRead: r4.hop.digest };
  receipt.continuation = { field: init.continuationField, type: init.continuationType };
  receipt.providerBuild = "worker-origin-observed";
  return { state: "batch-complete", receipt };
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
