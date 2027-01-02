import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { connectorTransport } from "../src/adapters/connector-transport";
import {
  assertHarnessOrigins,
  connectorHostRegistry,
  platformOrigin,
  portalOrigin,
} from "../__tests__/harness/origins";
import { connectorViteConfig } from "../vite.config";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("connector-transport-origin-allowlist", () => {
  it("rechecks the optional browser grant at dispatch and refuses bearer headers, omitted cookies and redirects", async () => {
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    const contains = vi.fn(async () => false);
    vi.stubGlobal("chrome", { permissions: { contains } });
    const request = connectorTransport({
      platformOrigin,
      hostRegistry: [
        {
          origin: portalOrigin,
          optional: "order-history",
          endpoint: "orders",
          capture: "https://example.invalid/capture",
        },
      ],
      permissionRegistry: ["identity", "storage", "alarms"],
    });
    const read = () =>
      new Request(portalOrigin + "/orders/SHOP-42?api-version=2.0", { redirect: "error", credentials: "include" });
    await expect(request(read())).rejects.toThrow("connector-transport-origin-refused");
    contains.mockResolvedValue(true);
    await request(read());
    expect(network).toHaveBeenCalledOnce();
    network.mockClear();
    await request(
      new Request(portalOrigin + "/orders/SHOP-42/tracking?api-version=2.0", {
        method: "POST",
        redirect: "error",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ carrier: "USPS", trackingNumber: "9400" }),
      }),
    );
    expect(network).toHaveBeenCalledOnce();
    network.mockClear();
    const letter = (path: string, init: RequestInit = {}) =>
      new Request(portalOrigin + path, { method: "POST", redirect: "error", credentials: "include", ...init });
    await request(letter("/orders/SHOP-42/ship-no-tracking?api-version=2.0"));
    expect(network).toHaveBeenCalledOnce();
    network.mockClear();
    for (const refused of [
      letter("/orders/SHOP-42/ship-no-tracking"),
      letter("/orders/SHOP-42/ship-no-tracking?api-version=2.0", { body: "{}" }),
      letter("/orders/SHOP-42/ship-no-tracking?api-version=2.0", { method: "GET" }),
      letter("/orders/SHOP-42/ship-no-tracking/again?api-version=2.0"),
      letter("/orders/SHOP-42/cancel?api-version=2.0"),
    ])
      await expect(request(refused)).rejects.toThrow("connector-transport-origin-refused");
    expect(network).not.toHaveBeenCalled();
    for (const path of [
      "/orders/search?api-version=2.0",
      "/orders/SHOP-42?api-version=3.0",
      "/orders/SHOP-42/cancel?api-version=2.0",
      "/account/auth-detail?api-version=1.0",
    ]) {
      await expect(
        request(new Request(portalOrigin + path, { redirect: "error", credentials: "include" })),
      ).rejects.toThrow("connector-transport-origin-refused");
    }
    await expect(request(new Request(read(), { method: "POST" }))).rejects.toThrow(
      "connector-transport-origin-refused",
    );
    for (const init of [
      { headers: { authorization: "synthetic" } },
      { credentials: "omit" },
      { redirect: "follow" },
    ] as const)
      await expect(request(new Request(read(), init))).rejects.toThrow("connector-transport-origin-refused");
    contains.mockResolvedValue(false);
    await expect(request(read())).rejects.toThrow("connector-transport-origin-refused");
    expect(network).not.toHaveBeenCalled();
  });
  it("reads only product detail by id, without the seller's session, while the grant holds", async () => {
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    const contains = vi.fn(async () => true);
    vi.stubGlobal("chrome", { permissions: { contains } });
    const request = connectorTransport({
      platformOrigin,
      hostRegistry: [
        {
          origin: portalOrigin,
          optional: "sku-resolution",
          endpoint: "product-details",
          capture: "https://example.invalid/capture",
        },
      ],
      permissionRegistry: ["identity", "storage", "alarms"],
    });
    const read = (path = "/v2/product/610001/details") =>
      new Request(portalOrigin + path, { redirect: "error", credentials: "omit" });
    await request(read());
    expect(network).toHaveBeenCalledOnce();
    network.mockClear();
    for (const path of [
      "/v2/product/610001/details?mpfev=1",
      "/v2/product/0/details",
      "/v2/product/610001/listings",
      "/v1/product/610001/listings",
      "/v1/search/request",
    ])
      await expect(request(read(path))).rejects.toThrow("connector-transport-origin-refused");
    for (const init of [
      { method: "POST", body: "{}" },
      { credentials: "include" },
      { headers: { authorization: "synthetic" } },
      { redirect: "follow" },
    ] as const)
      await expect(request(new Request(read(), init))).rejects.toThrow("connector-transport-origin-refused");
    contains.mockResolvedValue(false);
    await expect(request(read())).rejects.toThrow("connector-transport-origin-refused");
    expect(network).not.toHaveBeenCalled();
  });
  it("asks the caller's last check after the browser permission check, directly before fetch", async () => {
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    let checked = false;
    const contains = vi.fn(async () => {
      checked = true;
      return true;
    });
    vi.stubGlobal("chrome", { permissions: { contains } });
    const request = connectorTransport({
      platformOrigin,
      hostRegistry: [
        {
          origin: portalOrigin,
          optional: "sku-resolution",
          endpoint: "product-details",
          capture: "https://example.invalid/capture",
        },
      ],
      permissionRegistry: ["identity", "storage", "alarms"],
    });
    const read = () =>
      new Request(portalOrigin + "/v2/product/610001/details", { redirect: "error", credentials: "omit" });
    // A deadline that passes while the permission check is awaited refuses the request.
    const beforeSend = vi.fn(() => !checked);
    await expect(request(read(), { beforeSend })).rejects.toThrow("connector-transport-request-expired");
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(network).not.toHaveBeenCalled();
    // An asynchronous refusal is awaited, not taken for a truthy promise.
    await expect(request(read(), { beforeSend: async () => false })).rejects.toThrow(
      "connector-transport-request-expired",
    );
    expect(network).not.toHaveBeenCalled();
    await request(read(), { beforeSend: () => true });
    expect(network).toHaveBeenCalledOnce();
  });
  it("reads market prices only through their registered endpoints, and only sales with the TCGplayer session", async () => {
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    vi.stubGlobal("chrome", { permissions: { contains: vi.fn(async () => true) } });
    const sales = "https://sales.example";
    const shared = "https://shared.example";
    const capture = "https://example.invalid/capture";
    const request = connectorTransport({
      platformOrigin,
      hostRegistry: [
        { origin: sales, optional: "market-evidence", endpoint: "latest-sales", capture },
        // One origin serving two purposes answers each purpose's own endpoint.
        { origin: shared, optional: "order-history", endpoint: "seller", capture },
        { origin: shared, optional: "market-evidence", endpoint: "listings", capture },
      ],
      permissionRegistry: ["identity", "storage", "alarms"],
    });
    const post = (url: string, init: RequestInit = {}) =>
      new Request(url, {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        headers: { "content-type": "application/json" },
        body: "{}",
        ...init,
      });
    const signedIn: RequestInit = { credentials: "include" };
    await request(post(sales + "/v2/product/101/latestsales", signedIn));
    await request(post(shared + "/v1/product/101/listings"));
    await request(
      new Request(shared + "/account/auth-detail?api-version=1.0", { redirect: "error", credentials: "include" }),
    );
    expect(network).toHaveBeenCalledTimes(3);
    network.mockClear();
    // Each may see that it was redirected, but none follows it.
    await request(post(sales + "/v2/product/101/latestsales", { ...signedIn, redirect: "manual" }));
    await request(post(shared + "/v1/product/101/listings", { redirect: "manual" }));
    await request(
      new Request(shared + "/account/auth-detail?api-version=1.0", { redirect: "manual", credentials: "include" }),
    );
    expect(network).toHaveBeenCalledTimes(3);
    network.mockClear();
    for (const refused of [
      post(sales + "/v2/product/101/latestsales", { ...signedIn, redirect: "follow" }),
      post(sales + "/v2/product/101/latestsales"),
      post(sales + "/v2/product/101/latestsales?mpfev=1", signedIn),
      post(sales + "/v2/product/0/latestsales", signedIn),
      post(sales + "/v2/product/101/details", signedIn),
      post(sales + "/v1/product/101/listings", signedIn),
      post(sales + "/v2/product/101/latestsales", { ...signedIn, headers: { "content-type": "text/plain" } }),
      new Request(sales + "/v2/product/101/latestsales", { redirect: "error", ...signedIn }),
      post(shared + "/v1/product/101/listings", { credentials: "include" }),
      post(shared + "/v2/product/101/latestsales", signedIn),
      new Request(shared + "/account/auth-detail?api-version=1.0", { redirect: "error", credentials: "omit" }),
    ])
      await expect(request(refused)).rejects.toThrow("connector-transport-origin-refused");
    expect(network).not.toHaveBeenCalled();
  });
  it("serves card details and market listings from the one product host, each through its own endpoint", async () => {
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    vi.stubGlobal("chrome", { permissions: { contains: vi.fn(async () => true) } });
    const capture = "https://example.invalid/capture";
    const request = connectorTransport({
      platformOrigin,
      hostRegistry: [
        { origin: portalOrigin, optional: "sku-resolution", endpoint: "product-details", capture },
        { origin: portalOrigin, optional: "market-evidence", endpoint: "listings", capture },
      ],
      permissionRegistry: ["identity", "storage", "alarms"],
    });
    const listings = (init: RequestInit = {}) =>
      new Request(portalOrigin + "/v1/product/101/listings", {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        headers: { "content-type": "application/json" },
        body: "{}",
        ...init,
      });
    await request(new Request(portalOrigin + "/v2/product/101/details", { redirect: "error", credentials: "omit" }));
    await request(listings());
    expect(network).toHaveBeenCalledTimes(2);
    network.mockClear();
    for (const refused of [
      new Request(portalOrigin + "/v2/product/101/details", { redirect: "error", credentials: "include" }),
      new Request(portalOrigin + "/v2/product/101/details", { redirect: "manual", credentials: "omit" }),
      new Request(portalOrigin + "/v2/product/101/details", { method: "POST", redirect: "error", credentials: "omit" }),
      listings({ method: "GET", body: null }),
      listings({ credentials: "include" }),
    ])
      await expect(request(refused)).rejects.toThrow("connector-transport-origin-refused");
    expect(network).not.toHaveBeenCalled();
  });
  it("uses exactly the manifest origins and refuses before fetch, including redirects", async () => {
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    const input = {
      platformOrigin,
      hostRegistry: connectorHostRegistry,
      permissionRegistry: ["identity", "storage", "alarms"],
    };
    const request = connectorTransport(input);
    await request(new Request(`${portalOrigin}/portal/mutate`, { redirect: "error" }));
    expect(network).toHaveBeenCalledOnce();
    network.mockClear();
    for (const url of ["https://tcgplayer.com", "http://127.0.0.1:26176", "http://127.0.0.1.invalid:26175"])
      await expect(request(new Request(url, { redirect: "error" }))).rejects.toThrow(
        "connector-transport-origin-refused",
      );
    await expect(request(new Request(portalOrigin))).rejects.toThrow("connector-transport-origin-refused");
    await expect(
      connectorTransport({ ...input, hostRegistry: [] })(new Request(portalOrigin, { redirect: "error" })),
    ).rejects.toThrow("connector-transport-origin-refused");
    expect(network).not.toHaveBeenCalled();
  });
  it("manual redirect cannot broaden the registered host, URL or method fence; follow stays refused", async () => {
    const network = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", network);
    const input = {
      platformOrigin,
      hostRegistry: connectorHostRegistry,
      permissionRegistry: ["identity", "storage", "alarms"],
    };
    const request = connectorTransport(input);
    const exportUrl = `${portalOrigin}/Admin/Pricing/DownloadMyExportCSV?type=Pricing`;
    await request(new Request(exportUrl, { redirect: "manual", credentials: "include" }));
    expect(network).toHaveBeenCalledOnce();
    network.mockClear();
    for (const [url, init] of [
      [`${portalOrigin}/Admin/Pricing/DownloadMyExportCSV?type=Staged`, { redirect: "manual" }],
      [`${portalOrigin}/admin/pricing`, { redirect: "manual" }],
      [exportUrl, { redirect: "manual", method: "POST", body: "{}" }],
      [`${platformOrigin}/Admin/Pricing/DownloadMyExportCSV?type=Pricing`, { redirect: "manual" }],
      ["https://store.tcgplayer.com/Admin/Pricing/DownloadMyExportCSV?type=Pricing", { redirect: "manual" }],
      [exportUrl, { redirect: "follow" }],
      [exportUrl, {}],
    ] as const)
      await expect(request(new Request(url, init))).rejects.toThrow("connector-transport-origin-refused");
    expect(network).not.toHaveBeenCalled();
  });
  it("rejects planted real/non-loopback origins before harness build or network", () => {
    for (const origin of [
      "https://tcgplayer.com",
      "https://synthetic.invalid",
      "http://localhost:26175",
      "http://127.0.0.1:26176",
    ])
      expect(() => assertHarnessOrigins(platformOrigin, [{ origin }])).toThrow("connector-harness-origin-refused");
    vi.stubEnv("VITE_PLATFORM_API_URL", "https://tcgplayer.com");
    expect(() => connectorViteConfig("harness")).toThrow("connector-harness-origin-refused");
  });
  it("an allowlist-bypass mutant fails the isolated observer zero-network witness", async () => {
    let calls = 0;
    const observer = createServer((_request, response) => {
      calls++;
      response.end("{}");
    });
    await new Promise<void>((resolve) => observer.listen(0, "127.0.0.1", resolve));
    try {
      const address = observer.address();
      if (!address || typeof address === "string") throw new Error("observer-address-missing");
      const input = new Request(`http://127.0.0.1:${address.port}`, { redirect: "error" });
      const candidate = connectorTransport({
        platformOrigin,
        hostRegistry: connectorHostRegistry,
        permissionRegistry: ["identity", "storage", "alarms"],
      });
      await expect(candidate(input)).rejects.toThrow("connector-transport-origin-refused");
      expect(calls).toBe(0);
      const bypass = (request: Request) => fetch(request);
      await bypass(input);
      expect(() => expect(calls).toBe(0)).toThrow();
    } finally {
      observer.closeAllConnections();
      await new Promise<void>((resolve) => observer.close(() => resolve()));
    }
  });
});
