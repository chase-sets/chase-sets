import { z } from "zod";
import {
  parseTcgplayerSealedProductObservationPost,
  tcgplayerSealedProductObservationPostSchema,
  tcgplayerSealedProductObservationLimits as limits,
  type TcgplayerSealedProductDetail,
  type TcgplayerSealedProductObservationPost,
} from "./contract";
import { sealedProductLines, validSealedSelection, type SealedSelection } from "./collector";
import {
  describeSealedShape,
  sealedDetailIdentityKeys,
  sealedShapeKind,
  type SealedShapeIssue,
} from "./response-shape";

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const identifier = z.number().int().min(1).max(2_147_483_647);
// The provider shape is checked independently before the closed Catalog grammar.
// Object schemas deliberately project only catalog facts, dropping prices at every depth.
const providerDetail = z.object({
  productTypeName: z.string(),
  // Sealed products may lack these; absent or null means not provided.
  rarityName: z.string().nullish(),
  sealed: z.boolean(),
  productName: z.string(),
  setId: identifier,
  setCode: z.string(),
  productId: identifier,
  setName: z.string(),
  productLineId: identifier,
  productStatusId: identifier,
  productLineName: z.string(),
  customAttributes: z.object({
    number: z.string().nullish(),
    releaseDate: z.string().optional(),
    cardType: z.array(z.string()).nullish(),
    detailNote: z.string().optional(),
    barcode: z.string().optional(),
    gtin: z.string().optional(),
    upc: z.string().optional(),
    packCount: z.union([identifier, z.string()]).optional(),
  }),
  barcode: z.string().optional(),
  gtin: z.string().optional(),
  upc: z.string().optional(),
  formattedAttributes: z.object({ Artist: z.string().optional() }).optional(),
  skus: z
    .array(z.object({ sku: identifier, condition: z.string(), variant: z.string(), language: z.string() }))
    .min(1)
    .max(limits.maxSkus),
});
// Exported so tests can bind the shape path allowlist to this schema.
export { providerDetail as sealedDetailResponse };
export function reduceSealedProducts(
  details: unknown[],
  selection: SealedSelection,
  observedAt: string,
  onShape?: (shape: SealedShapeIssue[]) => void,
): TcgplayerSealedProductObservationPost[] | null {
  if (!validSealedSelection(selection)) return null;
  const products: TcgplayerSealedProductDetail[] = [];
  for (const entry of details) {
    if (!object(entry) || !object(entry.body)) return null;
    if (Object.hasOwn(entry.body, "errors") && (!Array.isArray(entry.body.errors) || entry.body.errors.length !== 0))
      return null;
    const decoded = providerDetail.safeParse(entry.body);
    if (!decoded.success) {
      onShape?.(describeSealedShape("detail", entry.body, decoded.error));
      return null;
    }
    const body = decoded.data;
    const expected = {
      productId: entry.productId,
      productLineId: selection.productLineId,
      productLineName: sealedProductLines().find((line) => line.id === selection.productLineId)?.name,
      setId: selection.setId,
      setName: selection.setName,
    };
    const mismatched = sealedDetailIdentityKeys.filter((key) => body[key] !== expected[key]);
    if (mismatched.length) {
      onShape?.(
        mismatched.map((key) => ({
          stage: "detail-identity",
          path: key,
          issue: "invalid_value",
          received: sealedShapeKind(body[key]),
        })),
      );
      return null;
    }
    // A missing rarity, number or card type is omitted, never guessed.
    const { rarityName, customAttributes, ...rest } = body;
    const { number, cardType, ...attributes } = customAttributes;
    const reduced = {
      ...rest,
      ...(rarityName == null ? {} : { rarityName }),
      customAttributes: {
        ...attributes,
        ...(number == null ? {} : { number }),
        ...(cardType == null ? {} : { cardType }),
      },
      // Validate single-card detail fields too, but never post them.
      sealed: true,
    };
    const candidate = { contractVersion: 1, observedAt, products: [reduced] };
    const parsed = tcgplayerSealedProductObservationPostSchema.safeParse(candidate);
    if (!parsed.success) {
      onShape?.(describeSealedShape("post", candidate, parsed.error));
      return null;
    }
    if (body.sealed) products.push(parsed.data.products[0]!);
  }
  if (new Set(products.map((product) => product.productId)).size !== products.length) return null;
  const posts: TcgplayerSealedProductObservationPost[] = [];
  for (const product of products) {
    let post = posts.at(-1);
    if (
      !post ||
      post.products.length === limits.maxProducts ||
      new TextEncoder().encode(JSON.stringify({ ...post, products: [...post.products, product] })).byteLength >
        limits.maxPostBytes
    ) {
      post = { contractVersion: 1, observedAt, products: [] };
      posts.push(post);
    }
    post.products.push(product);
    if (
      !parseTcgplayerSealedProductObservationPost(post).ok ||
      new TextEncoder().encode(JSON.stringify(post)).byteLength > limits.maxPostBytes
    )
      return null;
  }
  return posts;
}
