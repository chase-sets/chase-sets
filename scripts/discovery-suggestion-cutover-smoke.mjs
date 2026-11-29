import { isDeepStrictEqual, parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const suggestionPath = "/api/marketplace/items/suggest";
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
  if (!query || [...query].length > 80 || !expectedSlug) {
    throw new Error("Give a header search query of 1 to 80 characters and a known result slug.");
  }

  async function read(origin, path, method, status, label, inspect) {
    try {
      const response = await fetcher(new URL(path, origin), {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(4_000),
      });
      if (response.status !== status) {
        await response.body?.cancel();
        throw new Error("Unexpected status");
      }
      if (!inspect) {
        await response.body?.cancel();
        return;
      }
      return await inspect(response);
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
    const value = await response.json();
    if (!validSuggestions(value)) throw new Error("Invalid suggestion response");
    return value;
  }

  const path = suggestionPath + "?" + new URLSearchParams({ q: query });
  await read(incumbent, "/api/health/live", "GET", 200, "Incumbent platform API liveness");
  await read(candidate, "/health/ready", "GET", 200, "Candidate readiness");
  const current = await read(incumbent, path, "GET", 200, "Incumbent suggestion read", json);
  const replacement = await read(candidate, path, "GET", 200, "Candidate suggestion read", json);
  if (!current.items.some((item) => item.slug === expectedSlug)) {
    throw new Error("The known result was absent from the incumbent suggestions.");
  }
  if (!isDeepStrictEqual(current, replacement)) throw new Error("Suggestion fields or rank differ.");

  for (const [side, origin] of [
    ["Incumbent", incumbent],
    ["Candidate", candidate],
  ]) {
    const empty = await read(origin, suggestionPath + "?q=%20", "GET", 200, `${side} blank read`, json);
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
  await read(candidate, "/api/marketplace/items/bulk-cart-preview", "GET", 404, "Candidate neighboring route");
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
      },
    });
    const count = await smokeDiscoverySuggestionCutover({ ...values, expectedSlug: values["expected-slug"] });
    console.log(`Discovery suggestions matched (${count} results); blank, HEAD, readiness and neighbor checks passed.`);
  } catch (error) {
    console.error(error.code?.startsWith("ERR_PARSE_ARGS") ? "Invalid Discovery smoke arguments." : error.message);
    process.exitCode = 1;
  }
}
