import { expect, it, vi } from "vitest";
import { z } from "zod";
import { collectSealedProducts, type SealedFetch } from "../../../domain/extension/sealed-products/collector";
import { tcgplayerSealedProductObservationPostSchema } from "../../../domain/extension/sealed-products/contract";
import { reduceSealedProducts } from "../../../domain/extension/sealed-products/reducer";
import { sealedShapePaths, type SealedShapeIssue } from "../../../domain/extension/sealed-products/response-shape";
import { createSealedObservationDispatcher } from "../../../domain/extension/sealed-products/request";
import { parseSealedAnswer } from "../../../domain/extension/sealed-products/answer-contract";
import { detail, page, response, selection } from "./fixture";

// Schema-valid responses that a later check refuses must say which check, by path and JSON kind only.
const secret = "Provider text that must stay in the browser";
const offer = () => ({
  kind: "sealed-products" as const,
  requestId: "synthetic",
  productLineId: selection().productLineId,
  setNameId: selection().setId,
  searchName: selection().setName,
  expiresAt: new Date(Date.now() + 240_000).toISOString(),
});
const searchWith = (...changes: Record<string, unknown>[]) => {
  const body = page(0, changes.length);
  body.results[0]!.aggregations!.productTypeName = [
    { value: "Sealed Products", urlValue: "sealed-products", count: changes.length, isActive: false },
  ];
  const products = body.results[0]!.results as Record<string, unknown>[];
  changes.forEach((change, index) => Object.assign(products[index]!, change));
  return body;
};
const fetchWith =
  (search: unknown, detailChange: Record<string, unknown> = {}): SealedFetch =>
  async (request) =>
    response(request.endpoint === "search" ? search : { ...detail(), productId: request.productId, ...detailChange });
async function uploaded(fetch: SealedFetch) {
  const send = vi.fn<(body: string, index?: number) => Promise<boolean>>().mockResolvedValue(true);
  await createSealedObservationDispatcher(fetch)(offer(), send, () => true);
  expect(send).toHaveBeenCalledOnce();
  const [body] = send.mock.calls[0]!;
  expect(body).not.toContain(secret);
  expect(parseSealedAnswer(JSON.parse(body), null)).not.toBeNull();
  return JSON.parse(body) as { code: string; endpointCode: string | null; responseShape?: SealedShapeIssue[] };
}
const reduced = (change: Record<string, unknown>) => {
  let shape: SealedShapeIssue[] | undefined;
  const posts = reduceSealedProducts(
    [{ productId: detail().productId, body: { ...detail(), ...change } }],
    selection(),
    "2026-12-16T00:00:00.000Z",
    (issues) => {
      shape = issues;
    },
  );
  return { posts, shape };
};

it("names each identity field no search hit matched", async () => {
  const search = searchWith({ setId: selection().setId + 1, setName: secret });
  const { receipt } = await collectSealedProducts({ selection: selection(), request: fetchWith(search) });
  expect(receipt.verdict).toBe("unqualified");
  expect(receipt.requests.at(-1)?.code).toBeUndefined();
  const shape = [
    { stage: "search-match", path: "results[].results[].setId", issue: "invalid_value", received: "number" },
    { stage: "search-match", path: "results[].results[].setName", issue: "invalid_value", received: "string" },
  ];
  expect(receipt.shape).toEqual(shape);
  expect(await uploaded(fetchWith(search))).toEqual({
    kind: "failure",
    code: "provider-response-unqualified",
    endpointCode: null,
    responseShape: shape,
  });
});

it("names the hit, not a field, when every field matched separately but never together", async () => {
  const search = searchWith({ setName: secret }, { setId: selection().setId + 1 });
  const { receipt } = await collectSealedProducts({ selection: selection(), request: fetchWith(search) });
  expect(receipt.verdict).toBe("unqualified");
  expect(receipt.shape).toEqual([
    { stage: "search-match", path: "results[].results[]", issue: "invalid_value", received: "object" },
  ]);
});

it("names each identity field a product detail got wrong", async () => {
  const change = { setId: selection().setId + 1, productLineName: secret };
  expect(reduced(change)).toEqual({
    posts: null,
    shape: [
      { stage: "detail-identity", path: "productLineName", issue: "invalid_value", received: "string" },
      { stage: "detail-identity", path: "setId", issue: "invalid_value", received: "number" },
    ],
  });
  const answer = await uploaded(fetchWith(page(0, 1), change));
  expect(answer.responseShape).toEqual(reduced(change).shape);
  expect(reduced({ productId: detail().productId + 1 }).shape).toEqual([
    { stage: "detail-identity", path: "productId", issue: "invalid_value", received: "number" },
  ]);
});

it.each([
  ["a description over 256 characters", { detailNote: "x".repeat(300) }, "customAttributes.detailNote", "too_big"],
  [
    "a description with a line break",
    { detailNote: `${secret}\nline` },
    "customAttributes.detailNote",
    "invalid_format",
  ],
  ["an empty barcode", { gtin: "" }, "customAttributes.gtin", "too_small"],
  ["a lettered barcode", { upc: "UPC-SECRET" }, "customAttributes.upc", "invalid_format"],
])("names the Catalog contract field that refused %s", async (_name, attributes, path, issue) => {
  const change = { customAttributes: { ...detail().customAttributes, ...attributes } };
  const { posts, shape } = reduced(change);
  expect(posts).toBeNull();
  expect(shape).toContainEqual({ stage: "post", path: `products[].${path}`, issue, received: "string" });
  expect(shape!.every((entry) => entry.stage === "post" && entry.path === `products[].${path}`)).toBe(true);
  const answer = await uploaded(fetchWith(page(0, 1), change));
  expect(answer).toMatchObject({ code: "provider-response-unqualified", endpointCode: null });
  expect(answer.responseShape).toEqual(shape);
});

it("keeps the shape absent for a qualifying collection", async () => {
  expect(reduced({}).shape).toBeUndefined();
  const { receipt } = await collectSealedProducts({ selection: selection(), request: fetchWith(page(0, 1)) });
  expect(receipt).toMatchObject({ verdict: "complete" });
  expect(receipt.shape).toBeUndefined();
});

function schemaPaths(schema: z.ZodType, path = ""): string[] {
  const here = path || "$";
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable)
    return schemaPaths(schema.unwrap() as z.ZodType, path);
  if (schema instanceof z.ZodArray) return [here, ...schemaPaths(schema.element as z.ZodType, `${path}[]`)];
  if (schema instanceof z.ZodObject)
    return [
      here,
      ...Object.entries(schema.shape).flatMap(([key, child]) =>
        schemaPaths(child as z.ZodType, path ? `${path}.${key}` : key),
      ),
    ];
  return [here];
}

it("lists exactly the Catalog post contract's paths and only identity paths for the match checks", () => {
  expect([...sealedShapePaths.post].sort()).toEqual(
    [...new Set(schemaPaths(tcgplayerSealedProductObservationPostSchema))].sort(),
  );
  expect(sealedShapePaths["search-match"]).toEqual([
    "results[].results[]",
    "results[].results[].productLineId",
    "results[].results[].productLineName",
    "results[].results[].setId",
    "results[].results[].setName",
  ]);
  expect(sealedShapePaths["detail-identity"]).toEqual([
    "productId",
    "productLineId",
    "productLineName",
    "setId",
    "setName",
  ]);
});

it.each([
  ["search-match", "results[].resultId"],
  ["detail-identity", "skus[].sku"],
  ["post", "rarityName"],
  ["post", "products[].Time Spiral"],
])("Catalog refuses a %s path outside its own list (%s)", (stage, path) => {
  const answer = (entry: Record<string, unknown>) => ({
    kind: "failure",
    code: "provider-response-unqualified",
    endpointCode: null,
    responseShape: [
      { stage, path: sealedShapePaths[stage as "post"][1], issue: "invalid_value", received: "string", ...entry },
    ],
  });
  expect(parseSealedAnswer(answer({}), null)).not.toBeNull();
  expect(parseSealedAnswer(answer({ path }), null)).toBeNull();
});
