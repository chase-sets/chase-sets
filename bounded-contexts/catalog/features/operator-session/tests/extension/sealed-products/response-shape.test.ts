import { expect, it, vi } from "vitest";
import { collectSealedProducts, type SealedFetch } from "../../../domain/extension/sealed-products/collector";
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

// A search page that differs from the collector schema only by nullable attributes.
const nullablePage = () => {
  const body = page(0, 2);
  const products = body.results[0]!.results as Record<string, unknown>[];
  products[0] = { ...products[0], productName: secret, customAttributes: { number: null, cardType: null } };
  products[1] = { ...products[1], rarityName: null };
  return body;
};

it("describes a rejected search page by schema path and JSON kind only", async () => {
  const { receipt, details } = await collectSealedProducts({
    selection: selection(),
    request: async () => response(nullablePage()),
  });
  expect(receipt.verdict).toBe("unqualified");
  expect(details).toEqual([]);
  expect(receipt.requests.at(-1)?.code).toBe("invalid-response");
  expect(receipt.shape).toEqual([
    { stage: "search", path: "results.*.results.*.customAttributes.number", issue: "invalid_type", received: "null" },
    { stage: "search", path: "results.*.results.*.customAttributes.cardType", issue: "invalid_type", received: "null" },
    { stage: "search", path: "results.*.results.*.rarityName", issue: "invalid_type", received: "null" },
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
  await createSealedObservationDispatcher(async () => response(nullablePage()))(offer(), send, () => true);
  expect(send).toHaveBeenCalledOnce();
  const [body] = send.mock.calls[0]!;
  expect(body).not.toContain(secret);
  const answer = parseSealedAnswer(JSON.parse(body), null);
  expect(answer).toMatchObject({
    kind: "failure",
    code: "provider-response-unqualified",
    endpointCode: "invalid-response",
    responseShape: [
      { stage: "search", path: "results.*.results.*.customAttributes.number", received: "null" },
      { stage: "search", path: "results.*.results.*.customAttributes.cardType", received: "null" },
      { stage: "search", path: "results.*.results.*.rarityName", received: "null" },
    ],
  });
});

it("uploads the detail shape when a product detail fails the provider schema", async () => {
  const send = upload();
  const fetch: SealedFetch = async (request) =>
    response(
      request.endpoint === "search"
        ? page(0, 1)
        : { ...detail(), productId: request.productId, productName: secret, rarityName: null },
    );
  await createSealedObservationDispatcher(fetch)(offer(), send, () => true);
  const [body] = send.mock.calls[0]!;
  expect(body).not.toContain(secret);
  expect(JSON.parse(body)).toEqual({
    kind: "failure",
    code: "provider-response-unqualified",
    endpointCode: null,
    responseShape: [{ stage: "detail", path: "rarityName", issue: "invalid_type", received: "null" }],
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
    { responseShape: [{ stage: "search", path: "rarityName", issue: "anything", received: "null" }] },
  ],
  [
    "an extra field",
    { responseShape: [{ stage: "search", path: "rarityName", issue: "custom", received: "null", value: "x" }] },
  ],
  [
    "nine issues",
    { responseShape: Array(9).fill({ stage: "search", path: "rarityName", issue: "custom", received: "null" }) },
  ],
])("Catalog refuses a failure answer with %s", (_name, change) => {
  const base = {
    kind: "failure",
    code: "provider-response-unqualified",
    endpointCode: "invalid-response",
    responseShape: [{ stage: "search", path: "rarityName", issue: "invalid_type", received: "null" }],
  };
  expect(parseSealedAnswer(base, null)).not.toBeNull();
  expect(parseSealedAnswer({ ...base, ...change }, null)).toBeNull();
});
