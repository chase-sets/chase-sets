import { expect, it, vi } from "vitest";
import { parseSealedAnswer } from "../../../domain/extension/sealed-products/answer-contract";
import { isSealedRequestMessage } from "../../../domain/extension/sealed-products/bridge";
import type { SealedRequest } from "../../../domain/extension/sealed-products/collector";
import { createSealedObservationDispatcher } from "../../../domain/extension/sealed-products/request";
import { page, product, response } from "../sealed-products/fixture";

const set = { productLineId: 68, setId: 3188, setName: "Romance Dawn" };
const offer = () => ({
  kind: "card-products" as const,
  requestId: "synthetic",
  productLineId: set.productLineId,
  setNameId: set.setId,
  searchName: set.setName,
  expiresAt: new Date(Date.now() + 240_000).toISOString(),
});
const card = (productId: number, overrides: object = {}) => ({
  ...product(productId),
  ...set,
  productName: `Synthetic card ${productId}`,
  rarityName: "Rare",
  customAttributes: { number: `OP01-${String(productId).padStart(3, "0")}` },
  marketPrice: 10,
  ...overrides,
});
const cards = (from: number, total: number, override: (id: number) => object = () => ({})) => {
  const answer = page(from, total, 0);
  return {
    ...answer,
    results: [
      {
        ...answer.results[0]!,
        results: Array.from({ length: Math.min(24, total - from) }, (_, index) =>
          card(from + index + 1, override(from + index + 1)),
        ),
      },
    ],
  };
};
const uploads = () => vi.fn<(body: string, index?: number) => Promise<boolean>>().mockResolvedValue(true);

it("names every card of the set from its search pages, and opens no product and sends no price", async () => {
  const requests: SealedRequest[] = [];
  const upload = uploads();
  await createSealedObservationDispatcher(async (request) => {
    requests.push(request);
    if (request.endpoint !== "search") throw new Error("a card request opens no product");
    return response(cards(request.from, 30));
  })(offer(), upload, () => true);
  expect(requests).toEqual(
    [0, 24].map((from) => ({
      endpoint: "search",
      productLineId: 68,
      setName: "Romance Dawn",
      from,
      includeProductLine: false,
      productTypeName: "Cards",
    })),
  );
  // The page the requests run in accepts exactly these.
  for (const request of requests)
    expect(isSealedRequestMessage({ action: "fetch-sealed-products", request })).toBe(true);
  expect(upload).toHaveBeenCalledTimes(2);
  const [part, index] = upload.mock.calls[0]!;
  expect(part).not.toMatch(/price|sku/i);
  const parsed = parseSealedAnswer(JSON.parse(part), String(index));
  expect(parsed).toMatchObject({ kind: "part", partIndex: 0, post: { kind: "card-products", ...set } });
  expect(JSON.parse(part).products).toHaveLength(30);
  expect(JSON.parse(part).products[0]).toEqual({
    productId: 1,
    productName: "Synthetic card 1",
    number: "OP01-001",
    rarityName: "Rare",
  });
  expect(JSON.parse(upload.mock.calls[1]![0])).toMatchObject({ kind: "complete", productCount: 30 });
});

it("leaves out products of another set, another game or in a box", async () => {
  const upload = uploads();
  await createSealedObservationDispatcher(async () =>
    response(
      cards(0, 4, (id) =>
        id === 1 ? { setId: 9 } : id === 2 ? { productLineId: 1 } : id === 3 ? { sealed: true } : {},
      ),
    ),
  )(offer(), upload, () => true);
  expect(JSON.parse(upload.mock.calls[0]![0]).products.map((entry: { productId: number }) => entry.productId)).toEqual([
    4,
  ]);
});

it.each([
  ["the set search has no cards", () => cards(0, 0), "provider-response-unqualified"],
  ["no card is in the set", () => cards(0, 2, () => ({ setId: 9 })), "provider-response-unqualified"],
  ["a page repeats a card", () => cards(0, 30, () => ({ productId: 1 })), "provider-collection-incomplete"],
])("fails instead of answering a part of the set when %s", async (_, answer, code) => {
  const upload = uploads();
  await createSealedObservationDispatcher(async () => response(answer()))(offer(), upload, () => true);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(JSON.parse(upload.mock.calls[0]![0])).toMatchObject({ kind: "failure", code });
});
