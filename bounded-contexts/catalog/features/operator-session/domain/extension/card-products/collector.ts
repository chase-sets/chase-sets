import {
  createSealedReceiptRequest,
  newSealedReceipt,
  sealedCollectionLimits,
  sealedSearchResponse,
  type SealedFetch,
  type SealedReceipt,
  type SealedSelection,
} from "../sealed-products/collector";
import { describeSealedShape, type SealedShapeIssue } from "../sealed-products/response-shape";
import {
  parseTcgplayerCardProductObservationPost,
  tcgplayerCardProductObservationLimits,
  type TcgplayerCardProduct,
  type TcgplayerCardProductObservationPost,
} from "./contract";

const pageSize = 24;

/**
 * Reads the names, numbers and rarities of one set's cards from TCGplayer's set search. The search
 * already names each product exactly, so no product page is opened and no price is read.
 */
export async function collectCardProducts(input: { selection: SealedSelection; request: SealedFetch }): Promise<{
  receipt: SealedReceipt;
  products: readonly TcgplayerCardProduct[];
}> {
  const { selection } = input;
  const receipt = newSealedReceipt();
  const request = createSealedReceiptRequest(input.request, receipt);
  const stop = (verdict: "incomplete" | "unqualified", issue?: SealedShapeIssue) => {
    receipt.verdict = verdict;
    if (issue) {
      receipt.requests.at(-1)!.code = "invalid-response";
      receipt.shape = [issue];
    }
    return { receipt, products: [] };
  };
  const seen = new Set<number>();
  const products: TcgplayerCardProduct[] = [];
  let total: number | null = null;
  while (total === null || seen.size < total) {
    const result = await request({
      endpoint: "search",
      productLineId: selection.productLineId,
      setName: selection.setName,
      from: receipt.pages * pageSize,
      // Another game can have a set of this name; its products are dropped by their product line id.
      includeProductLine: false,
      productTypeName: "Cards",
    });
    if (!result) return stop("unqualified");
    const parsed = sealedSearchResponse.safeParse(result.body);
    if (!parsed.success) {
      receipt.requests.at(-1)!.code = "invalid-response";
      receipt.shape = describeSealedShape("search", result.body, parsed.error);
      return stop("unqualified");
    }
    const page = parsed.data.results[0]!;
    receipt.pages++;
    total ??= page.totalResults;
    receipt.totalResults = total;
    // A set asked for its cards always has some, so none means the search no longer reads as expected.
    if (total === 0)
      return stop("unqualified", {
        stage: "search",
        path: "results[].totalResults",
        issue: "invalid_value",
        received: "number",
      });
    if (page.totalResults !== total || total > sealedCollectionLimits.maxProducts) return stop("incomplete");
    const before = seen.size;
    for (const product of page.results) {
      seen.add(product.productId);
      if (
        product.productLineId !== selection.productLineId ||
        product.setId !== selection.setId ||
        product.setName !== selection.setName ||
        product.sealed
      )
        continue;
      const number = product.customAttributes.number?.trim();
      const rarityName = product.rarityName?.trim();
      products.push({
        productId: product.productId,
        productName: product.productName.trim(),
        ...(number ? { number } : {}),
        ...(rarityName ? { rarityName } : {}),
      });
    }
    receipt.summaries = seen.size;
    // A repeated or missing product means the pages shifted while they were read.
    if (seen.size - before !== page.results.length || (seen.size < total && page.results.length < pageSize))
      return stop("incomplete");
  }
  if (products.length === 0)
    return stop("unqualified", {
      stage: "search-match",
      path: "results[].results[]",
      issue: "invalid_value",
      received: "object",
    });
  receipt.verdict = "complete";
  return { receipt, products };
}

/** The bounded posts that carry a set's cards, or null when a card does not fit the closed grammar. */
export function cardProductPosts(
  products: readonly TcgplayerCardProduct[],
  selection: SealedSelection,
  observedAt: string,
): TcgplayerCardProductObservationPost[] | null {
  const { maxPostBytes, maxProducts } = tcgplayerCardProductObservationLimits;
  const posts: TcgplayerCardProductObservationPost[] = [];
  for (let start = 0; start < products.length; start += maxProducts) {
    const post = parseTcgplayerCardProductObservationPost({
      contractVersion: 1,
      kind: "card-products",
      observedAt,
      productLineId: selection.productLineId,
      setId: selection.setId,
      setName: selection.setName,
      products: products.slice(start, start + maxProducts),
    });
    if (!post || new TextEncoder().encode(JSON.stringify(post)).byteLength > maxPostBytes) return null;
    posts.push(post);
  }
  return posts;
}
