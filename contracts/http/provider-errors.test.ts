import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderAdapterError,
  ProviderDefinitiveRefusalError,
  ProviderIdempotencyConflictError,
  ProviderTimeoutError,
  requestProviderJson,
} from "./provider-errors";

const closers: Array<() => void> = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
  vi.unstubAllGlobals();
});

async function provider(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("bounded provider requests", () => {
  it.each([
    ["never answers", () => undefined],
    [
      "stalls in the middle of its answer",
      (_request, response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.write('{"id":');
      },
    ],
    [
      "stalls in the middle of a refusal",
      (_request, response) => {
        response.writeHead(402, { "Content-Type": "application/json" });
        response.write('{"error":');
      },
    ],
  ] satisfies [string, RequestListener][])("gives up on a provider that %s", async (_case, listener) => {
    const url = await provider(listener);

    const error = await requestProviderJson(50, url, { method: "POST" }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderTimeoutError);
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error).toMatchObject({ category: "provider_unavailable", code: "provider_timeout" });
    // Callers read a status as an answer from the provider, and there was none.
    expect((error as ProviderAdapterError).providerStatus).toBeUndefined();
  });

  it("returns the answer and its body, or null for a body that is not JSON", async () => {
    const url = await provider((request, response) => {
      response.writeHead(request.url === "/json" ? 200 : 502);
      response.end(request.url === "/json" ? '{"id":"obj_1"}' : "<html>");
    });

    const json = await requestProviderJson(5_000, `${url}/json`, {});
    expect([json.response.status, json.body]).toEqual([200, { id: "obj_1" }]);
    const text = await requestProviderJson(5_000, `${url}/text`, {});
    expect([text.response.status, text.body]).toEqual([502, null]);
  });

  it("reports a caller's own cancellation as that, not as a timeout", async () => {
    const url = await provider(() => undefined);
    const caller = new AbortController();
    const reason = new Error("The page was closed.");

    const request = requestProviderJson(5_000, url, { signal: caller.signal });
    caller.abort(reason);

    await expect(request).rejects.toBe(reason);
  });

  it("sends before it first yields and leaves no timer behind", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}));
      vi.stubGlobal("fetch", fetch);

      const request = requestProviderJson(5_000, "https://provider.test", {});
      expect(fetch).toHaveBeenCalledOnce();
      await request;

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an idempotency key the provider holds for another request", () => {
  it("is its own kind of provider error, apart from a refusal of the request", () => {
    const conflict = ProviderAdapterError.idempotencyConflict("The key was first used with other contents.", 400);

    expect(conflict).toBeInstanceOf(ProviderIdempotencyConflictError);
    expect(conflict).not.toBeInstanceOf(ProviderDefinitiveRefusalError);
    expect(conflict).toMatchObject({
      category: "provider_declined",
      providerStatus: 400,
      providerCode: "idempotency_conflict",
      message: "The key was first used with other contents.",
    });
  });
});
