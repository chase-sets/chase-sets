import { describe, expect, it } from "vitest";
import { collectSealedProducts, type SealedFetch } from "../../../domain/extension/sealed-products/collector";
import { reduceSealedProducts } from "../../../domain/extension/sealed-products/reducer";
import { parseTcgplayerSealedProductObservationPost } from "../../../domain/extension/sealed-products/contract";
import { buildTcgplayerAutomationSourceObservationPayload } from "../../../../source-observations/api/providers/tcgplayer/adapter";
import { tcgplayerMtgSealedProductProviderProfile } from "../../../../source-observations/api/providers/tcgplayer/profiles";
import { tcgplayerMtgSealedProductSourceObservationMappingContract } from "../../../../source-observations/api/providers/tcgplayer/executable-mapping-contract";
import { requireCatalogProviderSourceObservation } from "../../../../source-observations/api/promotion/provider-source-observation-normalizer";
import { detail, product, response, selection } from "./fixture";

const observedAt = "2026-12-16T00:00:00.000Z";

// Synthetic values in the value-free shape TCGplayer returned for a Magic
// search on 2026-12-19: summaries carry sealed:false and productTypeId:0;
// the Sealed Products facet identifies which detail requests to make.
function observedSummary(productId: number, sealed: boolean): Record<string, unknown> {
  const { rarityName: _rarity, ...rest } = product(productId, sealed);
  return { ...rest, customAttributes: { number: null, releaseDate: "2000-01-01", cardType: null } };
}
const observedPage = (summaries = [observedSummary(1, true)]) => ({
  errors: [],
  results: [
    {
      totalResults: summaries.length,
      resultId: "synthetic",
      aggregations: {
        productTypeName: [
          { value: "Cards", urlValue: "cards", count: Math.max(0, summaries.length - 1), isActive: false },
          {
            value: "Sealed Products",
            urlValue: "sealed-products",
            count: Math.min(1, summaries.length),
            isActive: false,
          },
        ],
      },
      results: summaries,
    },
  ],
});
// A sealed Lorcana detail returned a null customAttributes.gtin on 2026-12-22.
const rarityVariants = [
  ["absent", undefined],
  ["null", null],
] as const;
function observedDetail(productId: number, rarity: null | undefined): Record<string, unknown> {
  const { rarityName: _rarity, ...rest } = detail();
  return {
    ...rest,
    ...(rarity === undefined ? {} : { rarityName: rarity }),
    productId,
    customAttributes: { ...rest.customAttributes, number: null, cardType: null },
  };
}
const fetchFor =
  (search: unknown, body: (productId: number) => unknown): SealedFetch =>
  async (request) =>
    response(
      request.endpoint === "search"
        ? request.productTypeName
          ? observedPage([
              (search as { results: { results: Record<string, unknown>[] }[] }).results[0]!.results.at(-1)!,
            ])
          : search
        : body(request.productId),
    );

async function collect(search: unknown, body: (productId: number) => unknown = (id) => observedDetail(id, undefined)) {
  return collectSealedProducts({ selection: selection(), request: fetchFor(search, body) });
}

describe("observed sealed shape", () => {
  it("collects a search page without rarity and with a null number and card type", async () => {
    const { receipt, details } = await collect(observedPage([observedSummary(1, false), observedSummary(2, true)]));
    expect(receipt.verdict).toBe("complete");
    expect(receipt.shape).toBeUndefined();
    expect(receipt.requests.map((request) => request.code)).toEqual([undefined, undefined, undefined]);
    expect(details.map((entry) => (entry as { productId: number }).productId)).toEqual([2]);
  });

  it("collects a search page whose products lack every custom attribute", async () => {
    const summary = {
      ...observedSummary(1, true),
      customAttributes: { number: null, releaseDate: null, cardType: null },
    };
    const { receipt, details } = await collect(observedPage([summary]));
    expect(receipt.verdict).toBe("complete");
    expect(details).toHaveLength(1);
  });

  it.each(rarityVariants)("posts a detail with %s rarity as not provided, never guessed", async (_name, rarity) => {
    const { details } = await collect(observedPage(), (id) => observedDetail(id, rarity));
    const posts = reduceSealedProducts(details, selection(), observedAt);
    expect(posts).toHaveLength(1);
    expect(parseTcgplayerSealedProductObservationPost(posts![0]).ok).toBe(true);
    const posted = posts![0]!.products[0]!;
    expect(posted).not.toHaveProperty("rarityName");
    expect(posted.customAttributes).toEqual({ releaseDate: detail().customAttributes.releaseDate });
    expect(posted.productId).toBe(1);
    expect(posted.skus).toEqual(detail().skus);
  });

  it("posts every attribute the provider returns as null as not provided", async () => {
    const attributes = ["number", "releaseDate", "cardType", "detailNote", "barcode", "gtin", "upc", "packCount"];
    const nulls = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, null]));
    const body = {
      ...detail(),
      ...nulls(["rarityName", "barcode", "gtin", "upc", "formattedAttributes"]),
      customAttributes: nulls(attributes),
    };
    const reduce = (change: object) =>
      reduceSealedProducts([{ productId: body.productId, body: { ...body, ...change } }], selection(), observedAt);
    const posts = reduce({});
    expect(posts).toHaveLength(1);
    expect(parseTcgplayerSealedProductObservationPost(posts![0]).ok).toBe(true);
    expect(posts![0]!.products[0]!.customAttributes).toEqual({});
    expect(JSON.stringify(posts)).not.toContain("null");
    expect(reduce({ formattedAttributes: { Artist: null } })![0]!.products[0]!.formattedAttributes).toEqual({});
    const supplied = { barcode: "0123456789012", gtin: "0123456789012", upc: "012345678901", packCount: 24 };
    expect(reduce({ customAttributes: supplied })![0]!.products[0]!.customAttributes).toEqual(supplied);
  });

  it("normalizes the posted Magic product without a rarity, number or card type", async () => {
    const { details } = await collect(observedPage(), (id) => observedDetail(id, null));
    const posted = reduceSealedProducts(details, selection(), observedAt)![0]!.products[0]!;
    const payload = buildTcgplayerAutomationSourceObservationPayload({
      detail: posted,
      externalReferenceRules: tcgplayerMtgSealedProductProviderProfile.externalReferenceExtractionRules.rules,
      selectedOptionMapping: tcgplayerMtgSealedProductProviderProfile.selectedOptionMapping,
    });
    const stored = JSON.parse(JSON.stringify(payload));
    expect(stored).not.toHaveProperty("rarityName");
    expect(stored.customAttributes).not.toHaveProperty("number");
    expect(stored.customAttributes).not.toHaveProperty("cardType");
    expect(stored.catalogHashMaterial).not.toHaveProperty("rarityName");
    expect(stored.catalogHashMaterial).not.toHaveProperty("number");
    expect(stored.catalogHashMaterial).not.toHaveProperty("cardType");
    expect(stored.mergeIdentity.collectorNumber).toBeNull();
    const observation = requireCatalogProviderSourceObservation({
      contract: tcgplayerMtgSealedProductSourceObservationMappingContract,
      payload: stored,
      observedAt,
    });
    expect(observation.normalized).toMatchObject({
      kind: "magic-sealed-product",
      tcg: "magic",
      name: posted.productName,
      setName: posted.setName,
    });
    for (const key of ["rarity", "rarityName", "cardNumber", "collectorNumber", "cardType"])
      expect(observation.normalized).not.toHaveProperty(key);
  });

  it("keeps a supplied rarity, number and card type exactly", async () => {
    // Synthetic values chosen so no default or guessed value can match them.
    const supplied = {
      rarityName: "Synthetic Promo Rarity",
      number: "SYN-042",
      cardType: ["Synthetic Type A", "Synthetic Type B"],
    };
    const attributes = { number: supplied.number, releaseDate: "2000-01-01", cardType: supplied.cardType };
    const search = observedPage([
      { ...observedSummary(1, true), rarityName: supplied.rarityName, customAttributes: attributes },
    ]);
    const { receipt, details } = await collect(search, (id) => ({
      ...observedDetail(id, undefined),
      rarityName: supplied.rarityName,
      customAttributes: { ...detail().customAttributes, ...attributes },
    }));
    expect(receipt.verdict).toBe("complete");
    const posts = reduceSealedProducts(details, selection(), observedAt);
    expect(posts).toHaveLength(1);
    const parsed = parseTcgplayerSealedProductObservationPost(posts![0]);
    expect(parsed.ok).toBe(true);
    const posted = posts![0]!.products[0]!;
    expect(posted.rarityName).toBe(supplied.rarityName);
    expect(posted.customAttributes.number).toBe(supplied.number);
    expect(posted.customAttributes.cardType).toEqual(supplied.cardType);
    const payload = buildTcgplayerAutomationSourceObservationPayload({
      detail: posted,
      externalReferenceRules: tcgplayerMtgSealedProductProviderProfile.externalReferenceExtractionRules.rules,
      selectedOptionMapping: tcgplayerMtgSealedProductProviderProfile.selectedOptionMapping,
    });
    const stored = JSON.parse(JSON.stringify(payload));
    expect(stored.catalogHashMaterial).toMatchObject(supplied);
    expect(stored.mergeIdentity.collectorNumber).toBe(supplied.number);
  });
});

describe("malformed sealed responses stay rejected", () => {
  const withSummary = (change: Record<string, unknown>) => observedPage([{ ...observedSummary(1, true), ...change }]);
  const withoutProductId = () => {
    const { productId: _id, ...rest } = observedSummary(1, true);
    return observedPage([rest]);
  };
  it.each([
    ["a summary without a product id", withoutProductId(), "results[].results[].productId"],
    ["a numeric rarity", withSummary({ rarityName: 7 }), "results[].results[].rarityName"],
    ["a null rarity on search", withSummary({ rarityName: null }), "results[].results[].rarityName"],
    [
      "a numeric collector number",
      withSummary({ customAttributes: { number: 7, cardType: null } }),
      "results[].results[].customAttributes.number",
    ],
    [
      "a card type that is not a list",
      withSummary({ customAttributes: { number: null, cardType: "Sealed" } }),
      "results[].results[].customAttributes.cardType",
    ],
    [
      "a numeric release date",
      withSummary({ customAttributes: { number: null, releaseDate: 20260101, cardType: null } }),
      "results[].results[].customAttributes.releaseDate",
    ],
    ["a missing errors envelope", { results: observedPage().results }, "errors"],
    ["a provider error", { ...observedPage(), errors: ["synthetic"] }, "errors"],
    ["an empty results envelope", { errors: [], results: [] }, "results"],
    ["a list instead of an envelope", [observedPage()], "$"],
  ])("refuses a search page with %s", async (_name, body, path) => {
    const { receipt, details } = await collect(body);
    expect(receipt.verdict).toBe("unqualified");
    expect(details).toEqual([]);
    expect(receipt.requests.at(-1)?.code).toBe("invalid-response");
    expect(receipt.shape?.map((issue) => issue.path)).toContain(path);
  });

  const withDetail = (change: Record<string, unknown>) => () => ({ ...observedDetail(1, null), ...change });
  // The path is the detail schema's own rejection, or the Catalog post grammar's ("products[]." paths);
  // null means a guard that records no path (the provider error envelope) refuses it.
  it.each([
    [
      "a detail without a product id",
      () => {
        const { productId: _id, ...rest } = observedDetail(1, null);
        return rest;
      },
      "productId",
    ],
    ["a numeric rarity", withDetail({ rarityName: 7 }), "rarityName"],
    ["an empty rarity", withDetail({ rarityName: "" }), "products[].rarityName"],
    ["a numeric collector number", withDetail({ customAttributes: { number: 7 } }), "customAttributes.number"],
    [
      "a card type that is not a list",
      withDetail({ customAttributes: { cardType: "Sealed" } }),
      "customAttributes.cardType",
    ],
    [
      "an empty card type list",
      withDetail({ customAttributes: { cardType: [] } }),
      "products[].customAttributes.cardType",
    ],
    ["a numeric barcode", withDetail({ customAttributes: { gtin: 7 } }), "customAttributes.gtin"],
    ["an empty barcode", withDetail({ customAttributes: { gtin: "" } }), "products[].customAttributes.gtin"],
    ["a provider error", withDetail({ errors: ["synthetic"] }), null],
  ])("posts nothing for %s", async (_name, body, path) => {
    const shapes: string[][] = [];
    const posts = reduceSealedProducts([{ productId: 1, body: body() }], selection(), observedAt, (shape) =>
      shapes.push(shape.map((issue) => issue.path)),
    );
    expect(posts).toBeNull();
    expect(shapes).toEqual(path === null ? [] : [expect.arrayContaining([path])]);
  });

  it("names each distinct problem in the set once, in the order the products came", () => {
    const entry = (productId: number, change: Record<string, unknown> = {}) => ({
      productId,
      body: { ...observedDetail(productId, null), ...change },
    });
    const shapes: unknown[] = [];
    const entries = [
      entry(1, { customAttributes: { gtin: 7 } }),
      entry(2, { errors: ["synthetic"] }),
      entry(3, { customAttributes: { gtin: 8 } }),
      entry(4, { setName: "another set" }),
      entry(5, { rarityName: "a".repeat(257) }),
    ];
    expect(reduceSealedProducts(entries, selection(), observedAt, (shape) => shapes.push(shape))).toBeNull();
    expect(shapes).toEqual([
      [
        { stage: "detail", path: "customAttributes.gtin", issue: "invalid_type", received: "number" },
        { stage: "detail-identity", path: "setName", issue: "invalid_value", received: "string" },
        { stage: "post", path: "products[].rarityName", issue: "too_big", received: "string" },
      ],
    ]);
  });

  it("caps the problems one answer names at eight", () => {
    const { productId: _id, ...missing } = observedDetail(1, null);
    const shapes: unknown[][] = [];
    const entries = [
      { productId: 1, body: { skus: missing.skus } },
      { productId: 2, body: { ...observedDetail(2, null), rarityName: 7 } },
    ];
    expect(reduceSealedProducts(entries, selection(), observedAt, (shape) => shapes.push([...shape]))).toBeNull();
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toHaveLength(8);
  });

  it("keeps the shared post grammar free of null and empty values", () => {
    const valid = reduceSealedProducts([{ productId: 1, body: observedDetail(1, null) }], selection(), observedAt)![0]!;
    const posted = valid.products[0]!;
    const post = (change: Record<string, unknown>) =>
      parseTcgplayerSealedProductObservationPost({ ...valid, products: [{ ...posted, ...change }] }).ok;
    expect(post({})).toBe(true);
    expect(post({ rarityName: null })).toBe(false);
    expect(post({ rarityName: "" })).toBe(false);
    expect(post({ customAttributes: { number: null } })).toBe(false);
    expect(post({ customAttributes: { cardType: null } })).toBe(false);
    expect(post({ customAttributes: { cardType: [] } })).toBe(false);
  });
});
