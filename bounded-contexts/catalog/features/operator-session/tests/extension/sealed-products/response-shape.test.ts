import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  collectSealedProducts,
  sealedSearchResponse,
  type SealedFetch,
} from "../../../domain/extension/sealed-products/collector";
import { sealedDetailResponse } from "../../../domain/extension/sealed-products/reducer";
import {
  describeSealedShape,
  sealedShapePaths,
  sealedShapeUnlistedPath,
} from "../../../domain/extension/sealed-products/response-shape";
import { createSealedObservationDispatcher } from "../../../domain/extension/sealed-products/request";
import { parseSealedAnswer } from "../../../domain/extension/sealed-products/answer-contract";
import { detail, page, response, selection } from "./fixture";

const secret = "Provider text that must stay in the browser";
const offer = () => ({
  kind: "sealed-products" as const,
  requestId: "synthetic",
  productLineId: selection().productLineId,
  setNameId: selection().setId,
  searchName: selection().setName,
  expiresAt: new Date(Date.now() + 240_000).toISOString(),
});
const upload = () => vi.fn<(body: string, index?: number) => Promise<boolean>>().mockResolvedValue(true);

// A search page that differs from the collector schema only by mistyped attributes.
const malformedPage = () => {
  const body = page(0, 2);
  const products = body.results[0]!.results as Record<string, unknown>[];
  products[0] = { ...products[0], productName: secret, customAttributes: { number: 7, cardType: "Sealed" } };
  products[1] = { ...products[1], rarityName: null };
  return body;
};

it("describes a rejected search page by schema path and JSON kind only", async () => {
  const { receipt, details } = await collectSealedProducts({
    selection: selection(),
    request: async () => response(malformedPage()),
  });
  expect(receipt.verdict).toBe("unqualified");
  expect(details).toEqual([]);
  expect(receipt.requests.at(-1)?.code).toBe("invalid-response");
  expect(receipt.shape).toEqual([
    { stage: "search", path: "results[].results[].customAttributes.number", issue: "invalid_type", received: "number" },
    {
      stage: "search",
      path: "results[].results[].customAttributes.cardType",
      issue: "invalid_type",
      received: "string",
    },
    { stage: "search", path: "results[].results[].rarityName", issue: "invalid_type", received: "null" },
  ]);
  expect(JSON.stringify(receipt)).not.toContain(secret);
});

it("keeps the shape absent for a valid page and caps distinct issues at eight", async () => {
  const valid = await collectSealedProducts({
    selection: selection(),
    request: async (request) =>
      response(request.endpoint === "search" ? page(0, 1) : { ...detail(), productId: request.productId }),
  });
  expect(valid.receipt.verdict).toBe("complete");
  expect(valid.receipt.shape).toBeUndefined();
  const body = page(0, 1);
  body.results[0]!.results[0] = { productId: 1 } as never;
  const broken = await collectSealedProducts({ selection: selection(), request: async () => response(body) });
  expect(broken.receipt.shape).toHaveLength(8);
  expect(broken.receipt.shape!.every((issue) => issue.received === "missing")).toBe(true);
});

it("uploads the search shape with the unqualified failure and Catalog accepts it", async () => {
  const send = upload();
  await createSealedObservationDispatcher(async () => response(malformedPage()))(offer(), send, () => true);
  expect(send).toHaveBeenCalledOnce();
  const [body] = send.mock.calls[0]!;
  expect(body).not.toContain(secret);
  const answer = parseSealedAnswer(JSON.parse(body), null);
  expect(answer).toMatchObject({
    kind: "failure",
    code: "provider-response-unqualified",
    endpointCode: "invalid-response",
    responseShape: [
      { stage: "search", path: "results[].results[].customAttributes.number", received: "number" },
      { stage: "search", path: "results[].results[].customAttributes.cardType", received: "string" },
      { stage: "search", path: "results[].results[].rarityName", received: "null" },
    ],
  });
});

it("uploads the detail shape when a product detail fails the provider schema", async () => {
  const send = upload();
  const fetch: SealedFetch = async (request) =>
    response(
      request.endpoint === "search"
        ? page(0, 1)
        : { ...detail(), productId: request.productId, productName: secret, rarityName: 7 },
    );
  await createSealedObservationDispatcher(fetch)(offer(), send, () => true);
  const [body] = send.mock.calls[0]!;
  expect(body).not.toContain(secret);
  expect(JSON.parse(body)).toEqual({
    kind: "failure",
    code: "provider-response-unqualified",
    endpointCode: null,
    responseShape: [{ stage: "detail", path: "rarityName", issue: "invalid_type", received: "number" }],
  });
  expect(parseSealedAnswer(JSON.parse(body), null)).not.toBeNull();
});

it("omits the shape for failures that are not schema rejections", async () => {
  const send = upload();
  await createSealedObservationDispatcher(async () => response(page(0, 1), { status: 500 }))(offer(), send, () => true);
  expect(JSON.parse(send.mock.calls[0]![0])).toEqual({
    kind: "failure",
    code: "provider-request-failed",
    endpointCode: "http-not-success",
  });
});

it.each([
  ["another failure code", { code: "provider-request-failed" }],
  ["an empty shape", { responseShape: [] }],
  [
    "a value in the path",
    { responseShape: [{ stage: "search", path: "results.Time Spiral", issue: "custom", received: "string" }] },
  ],
  [
    "an open issue code",
    {
      responseShape: [{ stage: "search", path: "results[].results[].rarityName", issue: "anything", received: "null" }],
    },
  ],
  [
    "an extra field",
    {
      responseShape: [
        { stage: "search", path: "results[].results[].rarityName", issue: "custom", received: "null", value: "x" },
      ],
    },
  ],
  [
    "nine issues",
    {
      responseShape: Array(9).fill({
        stage: "search",
        path: "results[].results[].rarityName",
        issue: "custom",
        received: "null",
      }),
    },
  ],
])("Catalog refuses a failure answer with %s", (_name, change) => {
  const base = {
    kind: "failure",
    code: "provider-response-unqualified",
    endpointCode: "invalid-response",
    responseShape: [
      { stage: "search", path: "results[].results[].rarityName", issue: "invalid_type", received: "null" },
    ],
  };
  expect(parseSealedAnswer(base, null)).not.toBeNull();
  expect(parseSealedAnswer({ ...base, ...change }, null)).toBeNull();
});

// Every path a schema can report, in the allowlist's notation.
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

it.each([
  ["search", sealedSearchResponse],
  ["detail", sealedDetailResponse],
] as const)("lists exactly the %s schema's paths", (stage, schema) => {
  expect([...sealedShapePaths[stage]].sort()).toEqual([...new Set(schemaPaths(schema))].sort());
});

// Keys a provider (or a looser schema) could choose; none may be recorded as text.
const chosenKeys: [string, PropertyKey[]][] = [
  ["a numeric key", ["results", "87654321"]],
  ["a SKU-like key", ["SKU12345"]],
  ["an account-like key", ["seller", "SyntheticAccount999"]],
  ["a price split across keys", ["price", "19", "99"]],
  ["a fractional index", ["price", 19.99]],
  ["a 160-letter token", ["A".repeat(160)]],
];

it.each(chosenKeys)("collapses %s to the unlisted marker", (_name, path) => {
  const error = new z.ZodError([{ code: "custom", path, message: "synthetic", input: undefined }]);
  for (const stage of ["search", "detail"] as const)
    expect(describeSealedShape(stage, {}, error)).toEqual([
      { stage, path: sealedShapeUnlistedPath, issue: "custom", received: "missing" },
    ]);
});

it("never records record keys a looser schema would report", () => {
  const loose = z.object({ results: z.record(z.string(), z.object({ sku: z.string() })) });
  const body = { results: { "87654321": { sku: 1 }, SKU12345: { sku: 2 } } };
  const parsed = loose.safeParse(body);
  expect(parsed.success).toBe(false);
  const shape = describeSealedShape("search", body, parsed.error!);
  expect(shape).toEqual([
    { stage: "search", path: sealedShapeUnlistedPath, issue: "invalid_type", received: "number" },
  ]);
  expect(JSON.stringify(shape)).not.toMatch(/87654321|SKU12345/);
});

const failureWith = (entry: Record<string, unknown>) => ({
  kind: "failure",
  code: "provider-response-unqualified",
  endpointCode: "invalid-response",
  responseShape: [
    { stage: "search", path: "results[].results[].rarityName", issue: "invalid_type", received: "null", ...entry },
  ],
});

it.each(chosenKeys.map(([name, path]) => [name, path.map(String).join(".")] as const))(
  "Catalog refuses %s as a recorded path",
  (_name, path) => {
    expect(parseSealedAnswer(failureWith({ path }), null)).toBeNull();
    expect(parseSealedAnswer(failureWith({ stage: "detail", path }), null)).toBeNull();
  },
);

it("Catalog accepts the unlisted marker and listed paths only for their own stage", () => {
  expect(parseSealedAnswer(failureWith({ path: sealedShapeUnlistedPath }), null)).not.toBeNull();
  expect(parseSealedAnswer(failureWith({ stage: "detail", path: "skus[].sku" }), null)).not.toBeNull();
  expect(parseSealedAnswer(failureWith({ stage: "search", path: "skus[].sku" }), null)).toBeNull();
  expect(parseSealedAnswer(failureWith({ stage: "detail", path: "results[].resultId" }), null)).toBeNull();
});

it.each([
  ["an unknown stage", { stage: "settle", path: sealedShapeUnlistedPath }],
  ["an unknown received kind", { received: "Time Spiral" }],
  ["a bigint received kind", { received: "bigint" }],
])("Catalog refuses %s", (_name, entry) => {
  expect(parseSealedAnswer(failureWith(entry), null)).toBeNull();
});

it("drops the shape when the request stops being current during a malformed response", async () => {
  const send = upload();
  let live = true;
  await createSealedObservationDispatcher(async () => {
    live = false;
    return response(malformedPage());
  })(offer(), send, () => live);
  expect(send).toHaveBeenCalledOnce();
  const answer = JSON.parse(send.mock.calls[0]![0]);
  expect(answer).toEqual({
    kind: "failure",
    code: "provider-collection-incomplete",
    endpointCode: "invalid-response",
  });
  expect(parseSealedAnswer(answer, null)).not.toBeNull();
});
