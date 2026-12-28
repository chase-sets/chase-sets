import type { OperatorObservationRequest } from "../protocol";
import { cardProductPosts, collectCardProducts } from "../card-products/collector";
import { collectSealedProducts, type SealedFetch, type SealedSelection } from "./collector";
import { sealedAnswerLimits, type SealedAnswer, type SetProductsPost } from "./answer-contract";
import { reduceSealedProducts } from "./reducer";
import { sealedRequestFailure } from "./request-result";
import type { SealedShapeIssue } from "./response-shape";

export type SealedAnswerUpload = (body: string, partIndex?: number) => Promise<boolean>;

async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type ReducedProducts = Readonly<{ posts: readonly SetProductsPost[] | null; shape?: SealedShapeIssue[] }>;

async function collectSealed(selection: SealedSelection, request: SealedFetch) {
  const { receipt, details } = await collectSealedProducts({ selection, request });
  return {
    receipt,
    reduce: (observedAt: string): ReducedProducts => {
      let shape: SealedShapeIssue[] | undefined;
      const posts = reduceSealedProducts(details, selection, observedAt, (issues) => {
        shape = issues;
      });
      return { posts, ...(shape ? { shape } : {}) };
    },
  };
}

async function collectCards(selection: SealedSelection, request: SealedFetch) {
  const { receipt, products } = await collectCardProducts({ selection, request });
  return {
    receipt,
    reduce: (observedAt: string): ReducedProducts => ({ posts: cardProductPosts(products, selection, observedAt) }),
  };
}

export function createSealedObservationDispatcher(fetchSealed: SealedFetch) {
  return async (request: OperatorObservationRequest, upload: SealedAnswerUpload, current: () => boolean) => {
    if (request.kind !== "sealed-products" && request.kind !== "card-products") return;
    const selection = { productLineId: request.productLineId, setId: request.setNameId, setName: request.searchName };
    const stopAt = Math.min(Date.now() + 4 * 60_000, Date.parse(request.expiresAt) - 20_000);
    const collect = request.kind === "card-products" ? collectCards : collectSealed;
    const { receipt, reduce } = await collect(selection, (input) =>
      current() && Date.now() < stopAt ? fetchSealed(input) : Promise.resolve(sealedRequestFailure("timeout")),
    );
    const reduced = receipt.verdict === "complete" && Date.now() < stopAt ? reduce(new Date().toISOString()) : null;
    const posts = reduced?.posts;
    const responseShape = receipt.shape ?? reduced?.shape;
    const endpointCode = receipt.requests.at(-1)?.code ?? null;
    const incomplete = !current() || Date.now() >= stopAt || receipt.verdict === "incomplete";
    const uploadFailure = (code: Extract<SealedAnswer, { kind: "failure" }>["code"]) =>
      upload(
        JSON.stringify({
          kind: "failure",
          code,
          endpointCode,
          ...(code === "provider-response-unqualified" && responseShape?.length ? { responseShape } : {}),
        }),
      );
    if (!posts) {
      await uploadFailure(
        incomplete
          ? "provider-collection-incomplete"
          : endpointCode && endpointCode !== "invalid-response"
            ? "provider-request-failed"
            : "provider-response-unqualified",
      );
      return;
    }
    const bodies = posts.map((post) => JSON.stringify(post));
    const bytes = bodies.map((body) => new TextEncoder().encode(body));
    if (
      bodies.length > sealedAnswerLimits.maxParts ||
      bytes.reduce((sum, body) => sum + body.byteLength, 0) > sealedAnswerLimits.maxBytes
    ) {
      await uploadFailure("provider-collection-incomplete");
      return;
    }
    const partDigests = await Promise.all(bytes.map(sha256));
    for (const [index, body] of bodies.entries()) if (!(await upload(body, index))) return;
    await upload(
      JSON.stringify({
        kind: "complete",
        partDigests,
        productCount: posts.reduce((count, post) => count + post.products.length, 0),
        verifiedEmpty: posts.length === 0,
      }),
    );
  };
}
