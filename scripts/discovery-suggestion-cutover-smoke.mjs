import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const suggestionPath = "/api/marketplace/items/suggest";
const neighborPath = "/api/marketplace/items/bulk-cart-preview";
const expectedFields = ["catalogItemId", "category", "slug", "subtitle", "title"];
const requestTimeoutMs = 4_000;
const maxHeadBytes = 16_384;
const maxContentLength = (1n << 64n) - 1n;
const jsonContentType = /^application\/json(?:\s*;|$)/i;

function loopbackOrigin(address) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(address ?? "")?.[1];
  if (!port || Number(port) > 65535) throw new Error("Use an explicit HTTP loopback origin and port.");
  return `http://127.0.0.1:${port}`;
}

function validSuggestions(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.keys(value).sort().join(",") === "count,items" &&
    Array.isArray(value.items) &&
    value.count === value.items.length &&
    value.items.every(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        isDeepStrictEqual(Object.keys(item).sort(), expectedFields) &&
        typeof item.catalogItemId === "string" &&
        typeof item.title === "string" &&
        typeof item.slug === "string" &&
        [item.subtitle, item.category].every((field) => field === null || typeof field === "string"),
    )
  );
}

// Fetch strips HEAD payloads. Read until EOF on a dedicated connection so bytes
// arriving after the header block cannot pass as a bodyless response.
function readWireHead(url, { headers, signal, origin }) {
  const target = new URL(loopbackOrigin(origin));
  if (url.origin !== target.origin) throw new Error("Invalid HEAD destination");
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(target.port || "80") });
    let pending = Buffer.alloc(0);
    let complete = false;
    function finish(valid) {
      signal.removeEventListener("abort", abort);
      socket.destroy();
      if (valid) resolve();
      else reject(new Error("Invalid wire HEAD response"));
    }
    const abort = () => finish(false);
    signal.addEventListener("abort", abort, { once: true });
    socket.on("error", abort);
    socket.once("close", abort);
    socket.once("connect", () => {
      const trace = headers ? `traceparent: ${headers.traceparent}\r\n` : "";
      socket.write(
        `HEAD ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n${trace}\r\n`,
      );
    });
    socket.on("data", (chunk) => {
      if (complete || pending.length + chunk.length > maxHeadBytes) return finish(false);
      pending = Buffer.concat([pending, chunk]);
      const headerEnd = pending.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      if (headerEnd + 4 !== pending.length) return finish(false);
      const [statusLine, ...headerLines] = pending.subarray(0, headerEnd).toString("latin1").split("\r\n");
      if (!/^HTTP\/1\.1 200(?: [\t\x20-\x7e\x80-\xff]*)?$/.test(statusLine)) return finish(false);
      const contentTypes = [];
      let hasContentLength = false;
      let hasTransferEncoding = false;
      for (const line of headerLines) {
        const field = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([\t\x20-\x7e\x80-\xff]*)$/.exec(line);
        if (!field) return finish(false);
        const name = field[1].toLowerCase();
        const value = field[2].replace(/[ \t]+$/, "");
        if (name === "content-type") contentTypes.push(value);
        if (name === "content-length") {
          if (hasContentLength || !/^[0-9]+$/.test(value) || BigInt(value) > maxContentLength) return finish(false);
          hasContentLength = true;
        }
        if (name === "transfer-encoding") hasTransferEncoding = true;
      }
      if (hasContentLength && hasTransferEncoding) return finish(false);
      if (contentTypes.length !== 1 || !jsonContentType.test(contentTypes[0])) return finish(false);
      pending = null;
      complete = true;
    });
    socket.once("end", () => finish(complete));
    if (signal.aborted) abort();
  });
}

export async function smokeDiscoverySuggestionCutover(options, fetcher = fetch, head = readWireHead) {
  const incumbent = loopbackOrigin(options.incumbent);
  const candidate = loopbackOrigin(options.candidate);
  if (incumbent === candidate) throw new Error("Give the incumbent and candidate different loopback ports.");
  const query = options.query?.trim();
  const expectedSlug = options.expectedSlug?.trim();
  const setCodeQuery = options.setCodeQuery?.trim();
  const setCodeExpectedSlug = options.setCodeExpectedSlug?.trim();
  if (!query || [...query].length > 80 || !expectedSlug) {
    throw new Error("Give a header search query of 1 to 80 characters and a known result slug.");
  }
  if (
    !setCodeQuery ||
    setCodeQuery === query ||
    [...setCodeQuery].length > 80 ||
    !/^\p{L}[\p{L}\p{M}]*\s+\p{N}+\p{L}?(?:\/\p{N}+)?$/u.test(setCodeQuery) ||
    !setCodeExpectedSlug
  ) {
    throw new Error("Give a distinct alphabetic set code with collector number and a known result slug.");
  }

  async function read(origin, path, method, status, label, inspect) {
    const traceId =
      options.recordTrace && path.startsWith(suggestionPath + "?") ? randomUUID().replaceAll("-", "") : null;
    const startedAt = traceId ? performance.now() : 0;
    try {
      const url = new URL(path, origin);
      const signal = AbortSignal.timeout(requestTimeoutMs);
      const headers = traceId
        ? { traceparent: `00-${traceId}-${randomUUID().replaceAll("-", "").slice(0, 16)}-01` }
        : undefined;
      const receipt = () => {
        if (traceId)
          options.recordTrace({ label, method, traceId, elapsedMs: Math.round(performance.now() - startedAt) });
      };
      if (method === "HEAD") {
        await head(url, { method, redirect: "error", signal, headers, origin });
        receipt();
        return;
      }
      const response = await fetcher(url, { method, redirect: "error", signal, headers });
      if (response.status !== status) {
        await response.body?.cancel();
        throw new Error("Unexpected status");
      }
      if (!inspect) {
        await response.body?.cancel();
        return;
      }
      const result = await inspect(response);
      receipt();
      return result;
    } catch {
      // Do not echo URLs, query terms, response data, or transport error details.
      throw new Error(`${label} failed.`);
    }
  }

  async function json(response) {
    if (!jsonContentType.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      throw new Error("Unexpected media type");
    }
    return response.json();
  }

  async function suggestions(response) {
    const value = await json(response);
    if (!validSuggestions(value)) throw new Error("Invalid suggestion response");
    return value;
  }

  const path = suggestionPath + "?" + new URLSearchParams({ q: query });
  await read(incumbent, "/api/health/live", "GET", 200, "Incumbent platform API liveness");
  await read(candidate, "/health/ready", "GET", 200, "Candidate readiness");
  const current = await read(incumbent, path, "GET", 200, "Incumbent suggestion read", suggestions);
  const replacement = await read(candidate, path, "GET", 200, "Candidate suggestion read", suggestions);
  if (!current.items.some((item) => item.slug === expectedSlug)) {
    throw new Error("The known result was absent from the incumbent suggestions.");
  }
  if (!isDeepStrictEqual(current, replacement)) throw new Error("Suggestion fields or rank differ.");
  if (current.count < 2) throw new Error("Use a query with at least two incumbent suggestions to test the limit.");

  const limitedPath = suggestionPath + "?" + new URLSearchParams({ q: query, limit: "1" });
  // A typed backend adapter must not stringify this parsed Number as "1e+21":
  // a downstream decimal-prefix parser reads that as one, not the default cap.
  const cappedPath = suggestionPath + "?" + new URLSearchParams({ q: query, limit: "1000000000000000000000" });
  // The incumbent prefers a literal name over an earlier encoded alias, then
  // chooses the first literal occurrence rather than the last. Blank decoys
  // make either wrong choice visible without depending on another catalog row.
  const repeatedQuery = new URLSearchParams([
    ["q", query],
    ["q", " "],
  ]);
  const ambiguousPath = suggestionPath + "?%71=%20&" + repeatedQuery;
  for (const [side, origin] of [
    ["Incumbent", incumbent],
    ["Candidate", candidate],
  ]) {
    const limited = await read(origin, limitedPath, "GET", 200, `${side} limited read`, suggestions);
    if (!isDeepStrictEqual(limited, { items: current.items.slice(0, 1), count: 1 })) {
      throw new Error(`${side} limit did not preserve the first ranked result.`);
    }
    const capped = await read(origin, cappedPath, "GET", 200, `${side} capped read`, suggestions);
    if (!isDeepStrictEqual(capped, current)) throw new Error(`${side} large limit did not cap at the default.`);
    const ambiguous = await read(origin, ambiguousPath, "GET", 200, `${side} query precedence`, suggestions);
    if (!isDeepStrictEqual(ambiguous, current)) {
      throw new Error(`${side} query precedence did not preserve the first literal search.`);
    }
    const empty = await read(origin, suggestionPath + "?q=%20", "GET", 200, `${side} blank read`, suggestions);
    if (empty.count !== 0) throw new Error(`${side} blank read was not empty.`);
    await read(origin, path, "HEAD", 200, `${side} HEAD`);
  }
  const neighbor = neighborPath + "?" + new URLSearchParams({ search: query });
  await read(incumbent, neighbor, "GET", 200, "Incumbent neighboring route", async (response) => {
    const preview = await json(response);
    if (!Array.isArray(preview?.lines) || !Array.isArray(preview?.skippedItems)) {
      throw new Error("Invalid bulk-cart preview response");
    }
  });
  await read(candidate, neighbor, "GET", 404, "Candidate neighboring route");

  const setCodePath = suggestionPath + "?" + new URLSearchParams({ q: setCodeQuery });
  const currentSetCode = await read(incumbent, setCodePath, "GET", 200, "Incumbent set-code read", suggestions);
  const replacementSetCode = await read(candidate, setCodePath, "GET", 200, "Candidate set-code read", suggestions);
  if (!currentSetCode.items.some((item) => item.slug === setCodeExpectedSlug)) {
    throw new Error("The known set-code result was absent from the incumbent suggestions.");
  }
  if (!isDeepStrictEqual(currentSetCode, replacementSetCode))
    throw new Error("Set-code suggestion fields or rank differ.");
  return current.count;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({
      options: {
        incumbent: { type: "string" },
        candidate: { type: "string" },
        query: { type: "string" },
        "expected-slug": { type: "string" },
        "set-code-query": { type: "string" },
        "set-code-expected-slug": { type: "string" },
        "trace-receipts": { type: "boolean", default: false },
      },
    });
    const receipts = [];
    const count = await smokeDiscoverySuggestionCutover({
      ...values,
      expectedSlug: values["expected-slug"],
      setCodeQuery: values["set-code-query"],
      setCodeExpectedSlug: values["set-code-expected-slug"],
      recordTrace: values["trace-receipts"] ? (receipt) => receipts.push(receipt) : undefined,
    });
    console.log(
      `Discovery suggestions matched (${count} header results); set-code, limit, query precedence, blank, HEAD and boundary checks passed.`,
    );
    for (const receipt of receipts) console.log("Discovery suggestion trace " + JSON.stringify(receipt));
  } catch (error) {
    console.error(error.code?.startsWith("ERR_PARSE_ARGS") ? "Invalid Discovery smoke arguments." : error.message);
    process.exitCode = 1;
  }
}
