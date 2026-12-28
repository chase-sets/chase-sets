import { z } from "zod";
import { sealedProductLines, sealedRequestMaxProducts } from "./contract";
import { isSealedRequestResult, sealedRequestFailure, type SealedRequestResult } from "./request-result";
import {
  describeSealedShape,
  sealedSearchIdentityKeys,
  sealedShapeKind,
  type SealedShapeIssue,
} from "./response-shape";

export { sealedProductLines } from "./contract";
export type SealedSelection = { productLineId: number; setId: number; setName: string };
export type SealedRequest =
  | {
      endpoint: "search";
      productLineId: number;
      setName: string;
      from: number;
      includeProductLine: boolean;
      productTypeName?: string;
    }
  | { endpoint: "detail"; productId: number };
export type SealedFetch = (request: SealedRequest) => Promise<SealedRequestResult>;
export type SealedReceipt = {
  requests: {
    endpoint: "search" | "detail";
    status: number | null;
    contentClass: "json" | "non-json" | "unknown";
    bytes: number;
    code?: SealedRequestResult["code"];
  }[];
  totalResults: number | null;
  pages: number;
  summaries: number;
  sealedCandidates: number;
  sealedDetails: number;
  posts: number;
  catalog: { recorded: number; changed: number; unchanged: number; candidateCount: number; exclusions: number };
  verdict: "complete" | "incomplete" | "unqualified";
  // Value-free schema diagnostics for a rejected search page; never provider values.
  shape?: SealedShapeIssue[];
};
export const newSealedReceipt = (): SealedReceipt => ({
  requests: [],
  totalResults: null,
  pages: 0,
  summaries: 0,
  sealedCandidates: 0,
  sealedDetails: 0,
  posts: 0,
  catalog: { recorded: 0, changed: 0, unchanged: 0, candidateCount: 0, exclusions: 0 },
  verdict: "incomplete",
});
const id = z.number().int().min(1).max(2_147_483_647);
const maxFacetValues = 32;
const summary = z.object({
  productId: id,
  productName: z.string(),
  productLineId: id,
  productLineName: z.string(),
  productTypeId: z.number().int().nonnegative().max(2_147_483_647).optional(),
  setId: id,
  setName: z.string(),
  setUrlName: z.string(),
  // Sealed search results omit rarity and send null for a custom attribute a product lacks.
  rarityName: z.string().optional(),
  sealed: z.boolean(),
  productStatusId: id,
  customAttributes: z.object({
    number: z.string().nullish(),
    releaseDate: z.string().nullish(),
    cardType: z.array(z.string()).nullish(),
  }),
});
const aggregation = z.object({
  productTypeName: z
    .array(
      z.object({
        value: z.string().min(1).max(256),
        count: z.number().int().nonnegative(),
        urlValue: z.string(),
        isActive: z.boolean(),
      }),
    )
    .max(maxFacetValues)
    .optional(),
});
const search = z.object({
  errors: z.array(z.unknown()).length(0),
  results: z
    .array(
      z.object({
        results: z.array(summary).max(24),
        totalResults: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        resultId: z.string(),
        aggregations: aggregation.optional(),
      }),
    )
    .length(1),
});
// Exported so tests can bind the shape path allowlist to this schema.
export { search as sealedSearchResponse };
export const sealedCollectionLimits = {
  maxPages: 500,
  maxFacetValues,
  maxProducts: sealedRequestMaxProducts,
  maxDetailBytes: 16 * 1024 * 1024,
} as const;
export function validSealedSelection(selection: SealedSelection): boolean {
  return (
    sealedProductLines().some((line) => line.id === selection.productLineId) &&
    id.safeParse(selection.setId).success &&
    typeof selection.setName === "string" &&
    selection.setName.length > 0 &&
    selection.setName.length <= 512
  );
}
/** Sends one provider request and notes on the receipt how it went. Null is a request that did not succeed. */
export function createSealedReceiptRequest(fetchSealed: SealedFetch, receipt: SealedReceipt, publish = () => {}) {
  return async (request: SealedRequest) => {
    let result: SealedRequestResult;
    try {
      const response = await fetchSealed(request);
      result = isSealedRequestResult(response) ? response : sealedRequestFailure("invalid-response");
    } catch {
      result = sealedRequestFailure("unavailable");
    }
    const httpSuccess = result.status !== null && result.status >= 200 && result.status < 300;
    const success = result.ok && httpSuccess && result.contentClass === "json";
    const code = success
      ? undefined
      : (result.code ??
        (result.status === null
          ? "unavailable"
          : !httpSuccess
            ? "http-not-success"
            : result.contentClass === "non-json"
              ? "non-json"
              : "invalid-response"));
    receipt.requests.push({
      endpoint: request.endpoint,
      status: result.status,
      contentClass: result.contentClass,
      bytes: result.bytes,
      ...(code === undefined ? {} : { code }),
    });
    publish();
    return success ? result : null;
  };
}
export async function collectSealedProducts(input: {
  selection: SealedSelection;
  request: SealedFetch;
  onReceipt?: (receipt: SealedReceipt) => void;
}) {
  const receipt = newSealedReceipt();
  const publish = () => input.onReceipt?.(structuredClone(receipt));
  const details: unknown[] = [];
  let detailBytes = 0;
  const line = sealedProductLines().find((line) => line.id === input.selection.productLineId);
  if (!validSealedSelection(input.selection) || !line) {
    receipt.verdict = "unqualified";
    publish();
    return { receipt, details };
  }
  const request = createSealedReceiptRequest(input.request, receipt, publish);
  let sawSearchHits = false;
  let sawExactSet = false;
  // Which identity fields some hit matched, and one hit's JSON kinds, for a value-free refusal.
  const expected = {
    productLineId: line.id,
    productLineName: line.name,
    setId: input.selection.setId,
    setName: input.selection.setName,
  };
  const matched = new Set<(typeof sealedSearchIdentityKeys)[number]>();
  let firstHit: Record<(typeof sealedSearchIdentityKeys)[number], unknown> | undefined;
  for (const includeProductLine of [true, false]) {
    const unique = new Set<number>();
    const candidates = new Set<number>();
    let facetValues: { value: string; count: number }[] | undefined;
    let total: number | null = null;
    for (;;) {
      if (receipt.pages >= sealedCollectionLimits.maxPages) {
        publish();
        return { receipt, details };
      }
      const result = await request({
        endpoint: "search",
        productLineId: line.id,
        setName: input.selection.setName,
        from: 0,
        includeProductLine,
      });
      if (!result) {
        receipt.verdict = "unqualified";
        publish();
        return { receipt, details };
      }
      const parsed = search.safeParse(result.body);
      if (!parsed.success) {
        receipt.requests.at(-1)!.code = "invalid-response";
        receipt.shape = describeSealedShape("search", result.body, parsed.error);
        receipt.verdict = "unqualified";
        publish();
        return { receipt, details };
      }
      const page = parsed.data.results[0]!;
      const facets = page.aggregations?.productTypeName;
      if (!facets) {
        receipt.requests.at(-1)!.code = "invalid-response";
        receipt.shape = [
          {
            stage: "search",
            path: "results[].aggregations.productTypeName",
            issue: "invalid_value",
            received: sealedShapeKind(page.aggregations?.productTypeName),
          },
        ];
        receipt.verdict = "unqualified";
        publish();
        return { receipt, details };
      }
      const facetTotal = facets.reduce((sum, facet) => sum + facet.count, 0);
      if (facetTotal !== page.totalResults && !(page.totalResults === 0 && facets.length === 0)) {
        receipt.requests.at(-1)!.code = "invalid-response";
        receipt.shape = [
          {
            stage: "search",
            path: "results[].aggregations.productTypeName",
            issue: "invalid_value",
            received: "array",
          },
        ];
        receipt.verdict = "unqualified";
        publish();
        return { receipt, details };
      }
      facetValues = facets
        .filter(({ value }) => value !== "Cards")
        .filter((facet, index, values) => values.findIndex(({ value }) => value === facet.value) === index)
        .map(({ value, count }) => ({ value, count }));
      receipt.pages++;
      if (total === null) {
        total = page.totalResults;
        receipt.totalResults = total;
      }
      if (page.totalResults !== total || total > sealedCollectionLimits.maxProducts) {
        publish();
        return { receipt, details };
      }
      if (page.results.length !== Math.min(24, total)) {
        publish();
        return { receipt, details };
      }
      for (const product of page.results) {
        sawSearchHits = true;
        firstHit ??= product;
        for (const key of sealedSearchIdentityKeys) if (product[key] === expected[key]) matched.add(key);
        unique.add(product.productId);
        if (
          product.productLineId === line.id &&
          product.productLineName === line.name &&
          product.setId === input.selection.setId &&
          product.setName === input.selection.setName
        ) {
          sawExactSet = true;
        }
      }
      receipt.summaries = unique.size;
      publish();
      break;
    }
    for (const facet of facetValues ?? []) {
      const filtered = new Set<number>();
      let filteredTotal: number | null = null;
      for (let filteredPage = 0; ; filteredPage++) {
        if (receipt.pages >= sealedCollectionLimits.maxPages) {
          publish();
          return { receipt, details };
        }
        const result = await request({
          endpoint: "search",
          productLineId: line.id,
          setName: input.selection.setName,
          from: filteredPage * 24,
          includeProductLine,
          productTypeName: facet.value,
        });
        if (!result) {
          receipt.verdict = "unqualified";
          publish();
          return { receipt, details };
        }
        const parsed = search.safeParse(result.body);
        if (!parsed.success) {
          receipt.requests.at(-1)!.code = "invalid-response";
          receipt.shape = describeSealedShape("search", result.body, parsed.error);
          receipt.verdict = "unqualified";
          publish();
          return { receipt, details };
        }
        const page = parsed.data.results[0]!;
        receipt.pages++;
        filteredTotal ??= page.totalResults;
        if (filteredPage === 0 && filteredTotal !== facet.count) {
          receipt.requests.at(-1)!.code = "invalid-response";
          receipt.shape = [
            {
              stage: "search",
              path: "results[].totalResults",
              issue: "invalid_value",
              received: "number",
            },
          ];
          receipt.verdict = "unqualified";
          publish();
          return { receipt, details };
        }
        if (page.totalResults !== filteredTotal || filteredTotal > sealedCollectionLimits.maxProducts) {
          publish();
          return { receipt, details };
        }
        const previous = filtered.size;
        for (const product of page.results) {
          sawSearchHits = true;
          firstHit ??= product;
          for (const key of sealedSearchIdentityKeys) if (product[key] === expected[key]) matched.add(key);
          filtered.add(product.productId);
          unique.add(product.productId);
          if (
            product.productLineId === line.id &&
            product.productLineName === line.name &&
            product.setId === input.selection.setId &&
            product.setName === input.selection.setName
          ) {
            sawExactSet = true;
            candidates.add(product.productId);
          }
        }
        receipt.summaries = unique.size;
        publish();
        if (
          filtered.size - previous !== page.results.length ||
          filtered.size > filteredTotal ||
          (filtered.size < filteredTotal && (page.results.length < 24 || previous === filtered.size))
        )
          return { receipt, details };
        if (filtered.size === filteredTotal) break;
      }
    }
    receipt.sealedCandidates = candidates.size;
    if (candidates.size === 0 && includeProductLine) continue;
    if (sawSearchHits && !sawExactSet) {
      const neverMatched = sealedSearchIdentityKeys.filter((key) => !matched.has(key));
      // Each field some hit matched on its own, but never all four together: name the hit, not a field.
      receipt.shape = neverMatched.length
        ? neverMatched.map((key) => ({
            stage: "search-match" as const,
            path: `results[].results[].${key}`,
            issue: "invalid_value" as const,
            received: sealedShapeKind(firstHit?.[key]),
          }))
        : [{ stage: "search-match", path: "results[].results[]", issue: "invalid_value", received: "object" }];
      receipt.verdict = "unqualified";
      publish();
      return { receipt, details };
    }
    for (const productId of candidates) {
      const result = await request({ endpoint: "detail", productId });
      if (!result) {
        receipt.verdict = "unqualified";
        publish();
        return { receipt, details: [] };
      }
      detailBytes += result.bytes;
      if (detailBytes > sealedCollectionLimits.maxDetailBytes) {
        publish();
        return { receipt, details: [] };
      }
      // Identity and shape are checked by the reducer after the response receipt is emitted.
      details.push({ productId, body: result.body });
    }
    receipt.verdict = "complete";
    publish();
    return { receipt, details };
  }
  return { receipt, details };
}
