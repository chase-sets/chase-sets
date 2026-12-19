import {
  isSealedRequestMessage,
  sealedProductLines,
  type SealedFetch,
  type SealedRequest,
} from "@chase-sets/catalog/client";

const setNamesUrl = "https://mpapi.tcgplayer.com/v2/Catalog/SetNames";
const json = (value: string | null) =>
  /^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json$/.test(value?.toLowerCase().split(";", 1)[0].trim() ?? "");
type Result = {
  ok: boolean;
  status: number | null;
  contentClass: "json" | "non-json" | "unknown";
  bytes: number;
  body: unknown;
  code?:
    | "invalid-product-line-id"
    | "http-not-success"
    | "non-json"
    | "body-cap-exceeded"
    | "timeout"
    | "network-error";
};
async function endpoint(url: string, init: RequestInit, fetcher: typeof fetch): Promise<Result> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    let response: Response;
    try {
      response = await fetcher(url, {
        ...init,
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
      });
    } catch {
      return {
        ok: false,
        status: null,
        contentClass: "unknown",
        bytes: 0,
        body: null,
        code: controller.signal.aborted ? "timeout" : "network-error",
      };
    }
    const contentClass = json(response.headers.get("content-type")) ? "json" : "non-json";
    const text = await response.text();
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > 4 * 1024 * 1024)
      return { ok: false, status: response.status, contentClass, bytes, body: null, code: "body-cap-exceeded" };
    if (!response.ok || contentClass !== "json")
      return {
        ok: false,
        status: response.status,
        contentClass,
        bytes,
        body: null,
        code: response.ok ? "non-json" : "http-not-success",
      };
    try {
      return { ok: true, status: response.status, contentClass, bytes, body: JSON.parse(text) };
    } catch {
      return { ok: false, status: response.status, contentClass, bytes, body: null, code: "non-json" };
    }
  } finally {
    clearTimeout(timer);
  }
}
export function fetchTcgplayerSetNames(productLineId: string, fetcher: typeof fetch): Promise<Result> {
  if (!/^\d+$/.test(productLineId))
    return Promise.resolve({
      ok: false,
      status: null,
      contentClass: "unknown",
      bytes: 0,
      body: null,
      code: "invalid-product-line-id",
    });
  return endpoint(`${setNamesUrl}?categoryId=${encodeURIComponent(productLineId)}`, { method: "GET" }, fetcher);
}
export function createTcgplayerSealedFetch(fetcher: typeof fetch): SealedFetch {
  let queue: Promise<unknown> = Promise.resolve();
  let nextRequestAt = 0;
  return (request: SealedRequest) => {
    const result = queue.then(async () => {
      if (!isSealedRequestMessage({ action: "fetch-sealed-products", request }))
        return { ok: false, status: null, contentClass: "unknown" as const, bytes: 0, body: null };
      const wait = nextRequestAt - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        const host = "https://mp-search-api.tcgplayer.com";
        if (request.endpoint === "detail")
          return endpoint(`${host}/v2/product/${request.productId}/details`, { method: "GET" }, fetcher);
        const line = sealedProductLines().find((item) => item.id === request.productLineId);
        if (!line) return { ok: false, status: null, contentClass: "unknown" as const, bytes: 0, body: null };
        return endpoint(
          `${host}/v1/search/request`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              from: request.from,
              size: 24,
              filters: {
                term: {
                  ...(request.includeProductLine ? { productLineName: [line.name] } : {}),
                  setName: [request.setName],
                },
              },
              sort: { field: "product-sorting-name", order: "asc" },
            }),
          },
          fetcher,
        );
      } finally {
        nextRequestAt = Date.now() + 1_000;
      }
    });
    queue = result.catch(() => undefined);
    return result;
  };
}
export function createPlatformKeepAlive(ping: () => Promise<unknown>) {
  let holders = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  return () => {
    holders += 1;
    timer ??= setInterval(() => void ping().catch(() => undefined), 20_000);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--holders === 0) {
        clearInterval(timer);
        timer = undefined;
      }
    };
  };
}
