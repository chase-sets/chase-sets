import { metrics, trace, type Span } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHonoObservabilityMiddleware, httpRouteLabel } from "./index";

/** Middleware is registered for every method, a route here for `GET`. */
const routes = (...paths: readonly string[]) =>
  paths.map((path) => ({ method: path.endsWith("*") ? "ALL" : "GET", path }));

describe("the route label of a request", () => {
  it("is the route's pattern, never the path that was asked for", () => {
    expect(httpRouteLabel(routes("*", "/api/marketplace/*", "/api/marketplace/items/:id"))).toBe(
      "/api/marketplace/items/:id",
    );
    expect(httpRouteLabel(routes("/health"))).toBe("/health");
  });

  it("names every parameter :id, as the native API host does for the same route", () => {
    expect(httpRouteLabel(routes("/*", "/api/collections/saved-lists/:listId/valuation"))).toBe(
      "/api/collections/saved-lists/:id/valuation",
    );
    expect(
      httpRouteLabel(routes("/api/catalog/blueprints/:id/components/:componentId", "/api/catalog/blueprints/:id/*")),
    ).toBe("/api/catalog/blueprints/:id/components/:id");
    expect(httpRouteLabel(routes("/files/:name{.+\\.png}", "/files/:name?"))).toBe("/files/:id");
  });

  it("takes the first route that answers when two patterns fit one path", () => {
    expect(httpRouteLabel(routes("/*", "/api/items/similar", "/api/items/:id"))).toBe("/api/items/similar");
  });

  it("is one fixed value when only middleware matched", () => {
    expect(httpRouteLabel(routes("*", "/api/*", "/api/marketplace/*"))).toBe("unmatched");
    expect(httpRouteLabel([])).toBe("unmatched");
  });

  it("is the pattern of a handler of one method that answers many paths", () => {
    expect(httpRouteLabel([...routes("*"), { method: "GET", path: "/catalog-assets/*" }])).toBe("/catalog-assets/*");
  });
});

describe("the request middleware", () => {
  const spans: { name: string; attributes: Record<string, unknown> }[] = [];
  const counted: unknown[] = [];
  const timed: unknown[] = [];
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeAll(() => {
    const span = {
      setAttribute: () => span,
      setStatus: () => span,
      recordException: () => undefined,
      end: () => undefined,
    } as unknown as Span;
    trace.setGlobalTracerProvider({
      getTracer: () =>
        ({
          startActiveSpan: (
            name: string,
            options: { attributes: Record<string, unknown> },
            work: (started: Span) => unknown,
          ) => {
            spans.push({ name, attributes: options.attributes });
            return work(span);
          },
        }) as never,
    });
    vi.spyOn(metrics, "getMeter").mockReturnValue({
      createCounter: () => ({ add: (_value: number, attributes?: unknown) => counted.push(attributes) }),
      createHistogram: () => ({ record: (_value: number, attributes?: unknown) => timed.push(attributes) }),
      createUpDownCounter: vi.fn(),
    } as never);
  });

  afterAll(() => {
    vi.restoreAllMocks();
    trace.disable();
  });

  const request = (path: string) => ({
    req: { raw: new Request(`https://api.example.test${path}`), method: "GET" },
    res: undefined as Response | undefined,
    matched: routes("/*", "/api/marketplace/*", "/api/marketplace/items/:id/similar"),
  });

  it("gives the span, the metrics and the log line the same route", async () => {
    const middleware = createHonoObservabilityMiddleware((c: ReturnType<typeof request>) => c.matched, logger);
    const context = request("/api/marketplace/items/charizard-base-set-4-102-holo-9f3a1c/similar");

    await middleware(context, async () => {
      context.res = new Response(null, { status: 200 });
    });

    const route = "/api/marketplace/items/:id/similar";
    expect(spans.at(-1)).toEqual({
      name: `HTTP GET ${route}`,
      attributes: expect.objectContaining({ "http.route": route }),
    });
    expect(counted.at(-1)).toEqual({ method: "GET", route, status_class: "2xx" });
    expect(timed.at(-1)).toEqual({ method: "GET", route, status_class: "2xx" });
    expect(logger.info).toHaveBeenLastCalledWith(
      "HTTP request completed.",
      expect.objectContaining({ type: "http.request.completed", route, status: 200 }),
    );
  });

  it("keeps the route when the request fails", async () => {
    const middleware = createHonoObservabilityMiddleware((c: ReturnType<typeof request>) => c.matched, logger);
    const failure = new Error("The handler failed.");

    await expect(
      middleware(request("/api/marketplace/items/lst_slab_0a1b2c3d/similar"), async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    const route = "/api/marketplace/items/:id/similar";
    expect(logger.error).toHaveBeenLastCalledWith(
      "Unhandled request error.",
      expect.objectContaining({ type: "http.request.error", route }),
    );
    expect(counted.at(-1)).toEqual({ method: "GET", route, status_class: "5xx" });
  });
});
