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
  sealedShapeLimits,
  type SealedShapeIssue,
} from "./response-shape";

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const identifier = z.number().int().min(1).max(2_147_483_647);
// The provider shape is checked independently before the closed Catalog grammar.
// Object schemas deliberately project only catalog facts, dropping prices at every depth.
// The provider sends an attribute a product lacks either as null or not at all; both mean not provided.
const providerDetail = z.object({
  productTypeName: z.string(),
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
    releaseDate: z.string().nullish(),
    cardType: z.array(z.string()).nullish(),
    detailNote: z.string().nullish(),
    barcode: z.string().nullish(),
    gtin: z.string().nullish(),
    upc: z.string().nullish(),
    packCount: z.union([identifier, z.string()]).nullish(),
  }),
  barcode: z.string().nullish(),
  gtin: z.string().nullish(),
  upc: z.string().nullish(),
  formattedAttributes: z.object({ Artist: z.string().nullish() }).nullish(),
  skus: z
    .array(z.object({ sku: identifier, condition: z.string(), variant: z.string(), language: z.string() }))
    .min(1)
    .max(limits.maxSkus),
});
// Exported so tests can bind the shape path allowlist to this schema.
export { providerDetail as sealedDetailResponse };

type Provided<T> = { [K in keyof T as null extends T[K] ? never : K]: T[K] } & {
  [K in keyof T as null extends T[K] ? K : never]?: NonNullable<T[K]>;
};
// Leaves out what the provider did not provide, so it is omitted and never guessed.
const provided = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry != null)) as Provided<T>;

export function reduceSealedProducts(
  details: unknown[],
  selection: SealedSelection,
  observedAt: string,
  onShape?: (shape: SealedShapeIssue[]) => void,
): TcgplayerSealedProductObservationPost[] | null {
  if (!validSealedSelection(selection)) return null;
  const products: TcgplayerSealedProductDetail[] = [];
  // One answer names every distinct problem in the set, so a refusal does not hide the next one.
  const refused = new Map<string, SealedShapeIssue>();
  let unreadable = false;
  const refuse = (shape: readonly SealedShapeIssue[]) => {
    for (const issue of shape)
      if (refused.size < sealedShapeLimits.maxIssues) refused.set(Object.values(issue).join("|"), issue);
  };
  for (const entry of details) {
    if (
      !object(entry) ||
      !object(entry.body) ||
      (Object.hasOwn(entry.body, "errors") && (!Array.isArray(entry.body.errors) || entry.body.errors.length !== 0))
    ) {
      unreadable = true;
      continue;
    }
    const decoded = providerDetail.safeParse(entry.body);
    if (!decoded.success) {
      refuse(describeSealedShape("detail", entry.body, decoded.error));
      continue;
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
      refuse(
        mismatched.map((key) => ({
          stage: "detail-identity",
          path: key,
          issue: "invalid_value",
          received: sealedShapeKind(body[key]),
        })),
      );
      continue;
    }
    const reduced = {
      ...provided(body),
      customAttributes: provided(body.customAttributes),
      ...(body.formattedAttributes ? { formattedAttributes: provided(body.formattedAttributes) } : {}),
      // Validate single-card detail fields too, but never post them.
      sealed: true,
    };
    const candidate = { contractVersion: 1, observedAt, products: [reduced] };
    const parsed = tcgplayerSealedProductObservationPostSchema.safeParse(candidate);
    if (!parsed.success) {
      refuse(describeSealedShape("post", candidate, parsed.error));
      continue;
    }
    if (body.sealed) products.push(parsed.data.products[0]!);
  }
  if (refused.size) onShape?.([...refused.values()]);
  if (refused.size || unreadable) return null;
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
