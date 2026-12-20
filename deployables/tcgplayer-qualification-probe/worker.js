const HOST = "https://store.tcgplayer.com";
const READ_PATH = "/admin/pricing/downloadstagedinventoryexportcsv";
const PATHS = Object.freeze({
  initialize: "/admin/pricing/initializeexportcsv",
  upload: "/admin/pricing/uploadexportcsv",
  finalize: "/admin/pricing/finalizeexportcsv",
});
const phases = new Set(["priorRead", "initialize", "upload", "finalize", "finalRead"]);
let target = null;
let attached = false;
let receipt = null;
const requests = new Map();
const now = () => new Date().toISOString();
const phaseFor = (raw) => {
  const path = new URL(raw).pathname.toLowerCase();
  if (path === READ_PATH) return receipt?.hops.some((hop) => hop.hop === "priorRead") ? "finalRead" : "priorRead";
  for (const [phase, candidate] of Object.entries(PATHS)) if (path === candidate) return phase;
  return null;
};
const closedValue = (value, key) => {
  if (value === true || value === false || value === null) return { kind: "literal", value };
  if (Array.isArray(value) && value.length === 0) return { kind: "empty-array" };
  if (value === "") return { kind: "empty-string" };
  if (typeof value === "string" && /(?:upload|continuation|batch|file|id)/i.test(key) && value.length <= 128)
    return { kind: "continuation" };
  return null;
};
const closedShape = (text) => {
  try {
    const value = JSON.parse(text);
    const primitive = closedValue(value, "");
    if (primitive) return { kind: "top-level", fields: [{ key: "$", value: primitive }] };
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const fields = [];
    for (const key of Object.keys(value)) {
      const item = closedValue(value[key], key);
      if (!item) return null;
      fields.push({ key, value: item });
    }
    return { kind: "top-level", fields };
  } catch {
    return null;
  }
};
const requestKeys = (postData) => {
  if (typeof postData !== "string" || postData.length > 1_000_000) return [];
  const keys = new Set();
  try {
    for (const [key] of new URLSearchParams(postData)) if (key && key.length <= 256) keys.add(key);
  } catch {}
  return [...keys];
};
const initializeReceipt = (build = "unknown") => ({
  schemaVersion: 1,
  kind: "tcgplayer-staged-import-capture",
  providerBuild: build,
  capturedAt: now(),
  pageOrigin: { host: "store.tcgplayer.com", forms: [] },
  hops: [],
  continuation: null,
  readbackHeader: null,
});
function addHop(hop) {
  if (!receipt || !phases.has(hop.hop)) return;
  const old = receipt.hops.findIndex((candidate) => candidate.hop === hop.hop);
  if (old >= 0) receipt.hops.splice(old, 1, hop);
  else receipt.hops.push(hop);
}
async function captureResponse(requestId, record, params) {
  let shape = null;
  try {
    const body = await chrome.debugger.sendCommand(target, "Network.getResponseBody", { requestId });
    shape = closedShape(body?.body ?? "");
  } catch {}
  const response = params.response ?? {};
  const header = {
    status: Number(response.status),
    contentType: String(response.mimeType || "unknown"),
    byteSize: 0,
    fields: shape?.fields ?? null,
  };
  record.response = header;
  record.shape = shape;
}
async function onEvent(source, method, params) {
  if (!attached || !target || source.tabId !== target.tabId) return;
  if (method === "Network.requestWillBeSent") {
    const hop = phaseFor(params.request?.url ?? "");
    if (!hop) return;
    const fields = requestKeys(params.request?.postData);
    const record = { hop, startedAt: now(), fields };
    requests.set(params.requestId, record);
    if (["initialize", "upload", "finalize"].includes(hop)) receipt.pageOrigin.forms.push({ hop, fields });
    return;
  }
  const record = requests.get(params.requestId);
  if (!record) return;
  if (method === "Network.responseReceived") record.responseParams = params;
  if (method === "Network.loadingFinished") {
    if (record.responseParams) await captureResponse(params.requestId, record, record.responseParams);
    const finishedAt = now();
    addHop({
      hop: record.hop,
      fields: record.fields,
      status: record.response?.status ?? null,
      contentType: record.response?.contentType ?? null,
      byteSize: Number(params.encodedDataLength ?? 0),
      shape: record.shape,
      startedAt: record.startedAt,
      completedAt: finishedAt,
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
  if (!tab?.id || !tab.url || !tab.url.startsWith(`${HOST}/`))
    return { state: "stopped", reason: "active-store-tab-required" };
  target = { tabId: tab.id };
  receipt = initializeReceipt();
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
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "start") return sendResponse(await start());
    if (message?.type === "stop") return sendResponse(await stop());
    if (message?.type === "receipt") return sendResponse({ receipt });
    if (message?.type === "status")
      return sendResponse({ state: attached ? "capturing" : "stopped", hops: receipt?.hops.length ?? 0 });
    return sendResponse({ state: "stopped", reason: "unknown-command" });
  })().catch((error) => sendResponse({ state: "stopped", reason: String(error?.message ?? error) }));
  return true;
});
