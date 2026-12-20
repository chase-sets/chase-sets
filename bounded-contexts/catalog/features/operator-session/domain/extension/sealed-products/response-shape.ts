import type { z } from "zod";

// A closed, value-free description of why a provider response failed one of the
// collector's own schemas. Each path is one of a fixed per-stage set written from
// those schemas (array positions become "[]"); anything else, including keys the
// provider chose, becomes the fixed "unlisted" marker. Values are reduced to their
// JSON kind, so no provider text, identifiers or prices leave the browser.
// "search" and "detail" are provider schema rejections. The other stages name the
// later checks that refuse a schema-valid response: no search hit matched the
// requested line and set exactly ("search-match"), a detail named another product,
// line or set ("detail-identity"), or a reduced product failed the shared Catalog
// post contract ("post").
export const sealedShapeStages = ["search", "detail", "search-match", "detail-identity", "post"] as const;
export const sealedShapeKinds = ["missing", "null", "string", "number", "boolean", "array", "object"] as const;
export const sealedShapeIssueCodes = [
  "invalid_type",
  "too_big",
  "too_small",
  "invalid_format",
  "not_multiple_of",
  "unrecognized_keys",
  "invalid_union",
  "invalid_key",
  "invalid_element",
  "invalid_value",
  "custom",
] as const;
export const sealedShapeLimits = { maxIssues: 8 } as const;
export const sealedShapeUnlistedPath = "unlisted";

const summary = "results[].results[]";
const searchPaths = [
  "$",
  "errors",
  "errors[]",
  "results",
  "results[]",
  "results[].results",
  summary,
  "results[].aggregations",
  "results[].aggregations.productTypeName",
  "results[].aggregations.productTypeName[]",
  "results[].aggregations.productTypeName[].value",
  "results[].aggregations.productTypeName[].count",
  "results[].aggregations.productTypeName[].urlValue",
  "results[].aggregations.productTypeName[].isActive",
  ...[
    "productId",
    "productName",
    "productLineId",
    "productLineName",
    "productTypeId",
    "setId",
    "setName",
    "setUrlName",
    "rarityName",
    "sealed",
    "productStatusId",
    "customAttributes",
    "customAttributes.number",
    "customAttributes.releaseDate",
    "customAttributes.cardType",
    "customAttributes.cardType[]",
  ].map((key) => `${summary}.${key}`),
  "results[].totalResults",
  "results[].resultId",
] as const;
const detailPaths = [
  "$",
  "productTypeName",
  "rarityName",
  "sealed",
  "productName",
  "setId",
  "setCode",
  "productId",
  "setName",
  "productLineId",
  "productStatusId",
  "productLineName",
  "customAttributes",
  "customAttributes.number",
  "customAttributes.releaseDate",
  "customAttributes.cardType",
  "customAttributes.cardType[]",
  "customAttributes.detailNote",
  "customAttributes.barcode",
  "customAttributes.gtin",
  "customAttributes.upc",
  "customAttributes.packCount",
  "barcode",
  "gtin",
  "upc",
  "formattedAttributes",
  "formattedAttributes.Artist",
  "skus",
  "skus[]",
  "skus[].sku",
  "skus[].condition",
  "skus[].variant",
  "skus[].language",
] as const;
const identityKeys = ["productLineId", "productLineName", "setId", "setName"] as const;
export const sealedSearchIdentityKeys = identityKeys;
export const sealedDetailIdentityKeys = ["productId", ...identityKeys] as const;
export const sealedShapePaths: Readonly<Record<SealedShapeStage, readonly string[]>> = {
  search: searchPaths,
  detail: detailPaths,
  "search-match": [summary, ...identityKeys.map((key) => `${summary}.${key}`)],
  "detail-identity": sealedDetailIdentityKeys,
  post: [
    "$",
    "contractVersion",
    "observedAt",
    "products",
    "products[]",
    ...detailPaths.filter((path) => path !== "$").map((path) => `products[].${path}`),
  ],
};

export type SealedShapeStage = (typeof sealedShapeStages)[number];
export type SealedShapeIssue = Readonly<{
  stage: SealedShapeStage;
  path: string;
  issue: (typeof sealedShapeIssueCodes)[number];
  received: (typeof sealedShapeKinds)[number];
}>;

export function isSealedShapePath(stage: SealedShapeStage, path: string): boolean {
  return path === sealedShapeUnlistedPath || sealedShapePaths[stage].includes(path);
}

function listedPath(stage: SealedShapeStage, path: readonly PropertyKey[]): string {
  let text = "";
  for (const segment of path) {
    if (typeof segment === "number") text += "[]";
    else if (typeof segment === "string") text += text ? `.${segment}` : segment;
    else return sealedShapeUnlistedPath;
  }
  text ||= "$";
  return sealedShapePaths[stage].includes(text) ? text : sealedShapeUnlistedPath;
}

function kindAt(body: unknown, path: readonly PropertyKey[]): SealedShapeIssue["received"] {
  let value = body;
  for (const segment of path) {
    if (typeof value !== "object" || value === null || typeof segment === "symbol" || !Object.hasOwn(value, segment))
      return "missing";
    value = (value as Record<PropertyKey, unknown>)[segment];
  }
  return sealedShapeKind(value);
}

// The JSON kind of a value, never the value itself.
export function sealedShapeKind(value: unknown): SealedShapeIssue["received"] {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const kind = typeof value;
  return kind === "string" || kind === "number" || kind === "boolean" || kind === "object" ? kind : "missing";
}

export function describeSealedShape(stage: SealedShapeStage, body: unknown, error: z.ZodError): SealedShapeIssue[] {
  const issues = new Map<string, SealedShapeIssue>();
  for (const issue of error.issues) {
    if (issues.size >= sealedShapeLimits.maxIssues) break;
    const code = (sealedShapeIssueCodes as readonly string[]).includes(issue.code)
      ? (issue.code as SealedShapeIssue["issue"])
      : "custom";
    const entry: SealedShapeIssue = {
      stage,
      path: listedPath(stage, issue.path),
      issue: code,
      received: kindAt(body, issue.path),
    };
    issues.set(`${entry.stage}|${entry.path}|${entry.issue}|${entry.received}`, entry);
  }
  return [...issues.values()];
}
