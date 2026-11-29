import { randomUUID } from "node:crypto";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const suggestionPath = "/api/marketplace/items/suggest";
const neighborPath = "/api/marketplace/items/bulk-cart-preview";
const expectedFields = ["catalogItemId", "category", "slug", "subtitle", "title"];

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

export async function smokeDiscoverySuggestionCutover(options, fetcher = fetch) {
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
      const response = await fetcher(new URL(path, origin), {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(4_000),
        ...(traceId
          ? { headers: { traceparent: `00-${traceId}-${randomUUID().replaceAll("-", "").slice(0, 16)}-01` } }
          : {}),
      });
      if (response.status !== status) {
        await response.body?.cancel();
        throw new Error("Unexpected status");
      }
      if (!inspect) {
        await response.body?.cancel();
        return;
      }
      const result = await inspect(response);
      if (traceId)
        options.recordTrace({ label, method, traceId, elapsedMs: Math.round(performance.now() - startedAt) });
      return result;
    } catch {
      // Do not echo URLs, query terms, response data, or transport error details.
      throw new Error(`${label} failed.`);
    }
  }

  async function json(response) {
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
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
    await read(origin, path, "HEAD", 200, `${side} HEAD`, async (response) => {
      if (
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "") ||
        (await response.text()) !== ""
      ) {
        throw new Error("Invalid HEAD response");
      }
    });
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
