import { describe, expect, it, vi } from "vitest";
import {
  collectSealedProducts,
  sealedProductLines,
  sealedCollectionLimits,
  type SealedFetch,
} from "../../../domain/extension/sealed-products/collector";
import { page, response, selection, detail } from "./fixture";
describe("sealed product collector", () => {
  it("names each bound product line as the provider reports it", () => {
    // Observed on the live search and product detail endpoints on 2026-12-19.
    expect(Object.fromEntries(sealedProductLines().map((line) => [line.id, line.name]))).toEqual({
      1: "Magic: The Gathering",
      3: "Pokemon",
      71: "Disney Lorcana",
    });
  });

  it("retains the endpoint's fixed failure code without copying a response body", async () => {
    const request = vi.fn<SealedFetch>(async () =>
      response(
        { diagnostic: "Never include this provider data" },
        {
          ok: false,
          status: null,
          contentClass: "unknown",
          bytes: 0,
          code: "network-error",
        },
      ),
    );
    const { receipt } = await collectSealedProducts({ selection: selection(), request });
    expect(receipt).toMatchObject({
      verdict: "unqualified",
      pages: 0,
      posts: 0,
      requests: [{ endpoint: "search", status: null, contentClass: "unknown", bytes: 0, code: "network-error" }],
    });
    expect(JSON.stringify(receipt)).not.toContain("Never include this provider data");
    expect(request).toHaveBeenCalledOnce();
  });

  it("uses the sealed facet to find a product without sweeping card pages", async () => {
    const request = vi.fn<SealedFetch>(async (request) =>
      response(
        request.endpoint === "search"
          ? request.productTypeName
            ? page(request.from, 1, 1)
            : page(request.from, 49)
          : { ...detail(), productId: request.productId },
      ),
    );
    const { receipt, details } = await collectSealedProducts({ selection: selection(), request });
    expect(receipt).toMatchObject({
      verdict: "complete",
      totalResults: 49,
      pages: 2,
      summaries: 24,
      sealedCandidates: 1,
    });
    expect(details).toHaveLength(1);
    expect(request.mock.calls.map(([request]) => request.endpoint)).toEqual(["search", "search", "detail"]);
    expect(
      request.mock.calls
        .map(([request]) => (request.endpoint === "search" ? request.productTypeName : undefined))
        .filter((value) => value !== undefined),
    ).toEqual(["Sealed Products"]);
    expect(
      request.mock.calls.some(([request]) => request.endpoint === "search" && request.productTypeName === "Cards"),
    ).toBe(false);
    expect(JSON.stringify(receipt)).not.toContain(selection().setName);
    expect(receipt.requests.map((request) => Object.keys(request))).toEqual(
      Array(3).fill(["endpoint", "status", "contentClass", "bytes"]),
    );
  });
  it.each([
    "missing",
    "short",
    "duplicate",
    "partial-duplicate",
    "drift",
    "cap",
    "errors",
    "type",
    "http",
    "non-json",
    "not-ok",
  ])("never completes the %s bypass mutant with a sealed product still unread", async (mutation) => {
    const request = vi.fn<SealedFetch>(async (request) => {
      if (request.endpoint !== "search") throw new Error("detail-must-not-run");
      if (!request.productTypeName) return response(page(0, 49));
      const body = page(request.from, 49, 49);
      body.results[0]!.aggregations!.productTypeName = [
        { value: "Sealed Products", urlValue: "sealed-products", count: 49, isActive: false },
      ];
      if (mutation === "missing") throw new Error("missing");
      if (mutation === "short" && request.from === 24) body.results[0]!.results.pop();
      if (mutation === "duplicate" && request.from === 24)
        body.results[0]!.results[0] = page(0, 49, 49).results[0]!.results[0]!;
      if (mutation === "partial-duplicate" && request.from === 24)
        body.results[0]!.results[0] = page(0, 49, 49).results[0]!.results[0]!;
      if (mutation === "drift") body.results[0]!.totalResults++;
      if (mutation === "errors") return response({ ...body, errors: ["private"] });
      if (mutation === "type") return response({ errors: [], results: [{ ...body.results[0], totalResults: "49" }] });
      return response(
        body,
        mutation === "http"
          ? { status: 500 }
          : mutation === "non-json"
            ? { contentClass: "non-json" }
            : mutation === "not-ok"
              ? { ok: false }
              : {},
      );
    });
    const result = await collectSealedProducts({ selection: selection(), request });
    expect(result.receipt.verdict).not.toBe("complete");
    expect(result.details).toEqual([]);
    expect(request.mock.calls.every(([request]) => request.endpoint === "search")).toBe(true);
  });
  it("uses the salvage fallback only after a reconciled empty scoped search", async () => {
    const request = vi.fn<SealedFetch>(async (request) =>
      response(
        request.endpoint === "search" ? page(0, request.includeProductLine ? 0 : 1) : { ...detail(), productId: 1 },
      ),
    );
    const result = await collectSealedProducts({ selection: selection(), request });
    expect(result.receipt.verdict).toBe("complete");
    expect(
      request.mock.calls.slice(0, 2).map(([request]) => request.endpoint === "search" && request.includeProductLine),
    ).toEqual([true, false]);
  });
  it("refuses a set when the provider omits the product-type facet", async () => {
    const { aggregations: _aggregations, ...resultPage } = page(0, 1).results[0]!;
    const body = { ...page(0, 1), results: [resultPage] };
    const result = await collectSealedProducts({ selection: selection(), request: async () => response(body) });
    expect(result.receipt.verdict).toBe("unqualified");
    expect(result.receipt.shape).toEqual([
      {
        stage: "search",
        path: "results[].aggregations.productTypeName",
        issue: "invalid_value",
        received: "missing",
      },
    ]);
  });
  it("refuses a facet list whose counts do not cover the unfiltered total", async () => {
    const body = page(0, 1);
    body.results[0]!.aggregations!.productTypeName![1]!.count = 0;
    const result = await collectSealedProducts({ selection: selection(), request: async () => response(body) });
    expect(result.receipt.verdict).toBe("unqualified");
    expect(result.receipt.shape?.[0]?.path).toBe("results[].aggregations.productTypeName");
  });
  it("refuses a nonempty unfiltered set with no product-type facets", async () => {
    const body = page(0, 1);
    body.results[0]!.aggregations!.productTypeName = [];
    const result = await collectSealedProducts({ selection: selection(), request: async () => response(body) });
    expect(result.receipt.verdict).toBe("unqualified");
    expect(result.details).toEqual([]);
  });
  it("refuses zero results with nonzero facet counts", async () => {
    const body = page(0, 0);
    body.results[0]!.aggregations!.productTypeName = [
      { value: "Sealed Products", urlValue: "sealed-products", count: 1, isActive: false },
    ];
    const result = await collectSealedProducts({ selection: selection(), request: async () => response(body) });
    expect(result.receipt.verdict).toBe("unqualified");
  });
  it("refuses when a filtered facet reports a different total than its facet count", async () => {
    const request = vi.fn<SealedFetch>(async (request) =>
      response(request.endpoint === "search" && request.productTypeName ? page(0, 2, 1) : page(0, 1)),
    );
    const result = await collectSealedProducts({ selection: selection(), request });
    expect(result.receipt.verdict).toBe("unqualified");
    expect(result.details).toEqual([]);
  });
  it("does not verify an empty set when search results only identify another set", async () => {
    const body = page(0, 1);
    body.results[0]!.results[0]!.setId = selection().setId + 1;
    const result = await collectSealedProducts({ selection: selection(), request: async () => response(body) });
    expect(result.receipt.verdict).toBe("unqualified");
    expect(result.details).toEqual([]);
  });
  it("stops at the page cap during facet paging", async () => {
    const request = vi.fn<SealedFetch>(async (request) => {
      if (request.endpoint !== "search") return response(null);
      const body = page(request.from, 12_000, 12_000);
      body.results[0]!.aggregations!.productTypeName = [
        { value: "Sealed Products", urlValue: "sealed-products", count: 12_000, isActive: false },
      ];
      return response(body);
    });
    expect((await collectSealedProducts({ selection: selection(), request })).receipt.verdict).toBe("incomplete");
    expect(request).toHaveBeenCalledTimes(500);
  });
  it("refuses an incomplete unfiltered page zero", async () => {
    const body = page(0, 300);
    body.results[0]!.results.splice(3);
    body.results[0]!.aggregations!.productTypeName = [
      { value: "Cards", urlValue: "cards", count: 300, isActive: false },
    ];
    const result = await collectSealedProducts({ selection: selection(), request: async () => response(body) });
    expect(result.receipt.verdict).toBe("incomplete");
    expect(result.details).toEqual([]);
  });
  it("never completes when retained detail bytes hit cap+1", async () => {
    const request = vi.fn<SealedFetch>(async (request) =>
      response(
        request.endpoint === "search" ? page(0, 1) : { ...detail(), productId: 1 },
        request.endpoint === "detail" ? { bytes: sealedCollectionLimits.maxDetailBytes + 1 } : {},
      ),
    );
    expect((await collectSealedProducts({ selection: selection(), request })).receipt.verdict).toBe("incomplete");
  });
  it.each([2, 68, 82])("refuses unsupported or unbound line %s without any request", async (productLineId) => {
    const request = vi.fn();
    expect(
      (await collectSealedProducts({ selection: { ...selection(), productLineId }, request })).receipt.verdict,
    ).toBe("unqualified");
    expect(request).not.toHaveBeenCalled();
    expect(sealedProductLines().map((line) => line.id)).toEqual([1, 3, 71]);
  });
  it.each([
    "productId",
    "productName",
    "productLineId",
    "productLineName",
    "productTypeId",
    "setId",
    "setName",
    "setUrlName",
    "rarityName",
    "sealed",
    "productStatusId",
    "customAttributes",
  ])("rejects ill-typed summary field %s", async (field) => {
    const body = page(0, 1);
    Object.assign(body.results[0]!.results[0]!, { [field]: null });
    const result = await collectSealedProducts({ selection: selection(), request: async () => response(body) });
    expect(result.receipt.verdict).toBe("unqualified");
  });
});
