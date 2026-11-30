import type { ListResponse } from "@chase-sets/http/responses";
import type { LoaderFunctionArgs } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as ownedCatalogItem from "../features/catalog-items/ui/routes/catalog-items-detail";
import * as ownedCatalogItems from "../features/catalog-items/ui/routes/catalog-items";
import * as ownedCoverage from "../features/provider-scope-mapping/ui/routes/scope-coverage-detail";
import * as ownedInbox from "../features/provider-scope-mapping/ui/routes/scope-coverage";
import * as ownedReferenceRecord from "../features/reference-data/ui/routes/reference-records-detail";
import * as ownedReferenceRecords from "../features/reference-data/ui/routes/reference-records";
import * as ownedReferenceType from "../features/reference-data/ui/routes/reference-types-detail";
import * as ownedReferenceTypes from "../features/reference-data/ui/routes/reference-types";
import * as catalogItem from "../routes/admin/catalog-items-detail";
import * as catalogItems from "../routes/admin/catalog-items";
import * as referenceRecord from "../routes/admin/reference-records-detail";
import * as referenceRecords from "../routes/admin/reference-records";
import * as referenceType from "../routes/admin/reference-types-detail";
import * as referenceTypes from "../routes/admin/reference-types";
import * as coverage from "../routes/admin/scope-coverage-detail";
import * as inbox from "../routes/admin/scope-coverage";
import {
  CatalogApiError,
  type CatalogItemDetail,
  type CatalogItemListItem,
  type ReferenceRecord,
  type ReferenceType,
  type ScopeCoverageMatrix,
  type UnmappedScopeInboxReadModel,
} from "../support/request-support/api-client";

const adminOrigin = "http://127.0.0.1";
const apiOrigin = "https://catalog-api.synthetic.invalid";
const forwardedHeaders = {
  authorization: "Bearer synthetic-record-scope-token",
  cookie: "session=synthetic-record-scope-session",
  origin: adminOrigin,
  "sec-fetch-site": "same-origin",
};
const unrelatedHeader = "x-synthetic-unrelated";
const generatedAt = "2026-01-01T00:00:00.000Z";
const forbidden = {
  body: { error: { code: "authorization_forbidden", message: "Synthetic read denied" } },
  status: 403,
};
const missing = { body: { error: { code: "not_found", message: "Synthetic record not found" } }, status: 404 };

const item: CatalogItemListItem = {
  catalog_item_id: "synthetic-item",
  language_code: "en",
  title: "Synthetic Item",
  title_i18n: { en: "Synthetic Item" },
  subtitle: null,
  subtitle_i18n: {},
  display_template_key: null,
  display_identity_hash: null,
  display_identity_resolved_at: null,
  blueprint: null,
  status: "draft",
  source_providers: [],
  tags: [],
  updated_at: generatedAt,
};
const itemDetail: CatalogItemDetail = {
  ...item,
  display_identity_publication: {
    status: "unavailable",
    reason_code: "display-identity-unavailable",
    missing_tokens: [],
    retryable: false,
  },
  description_i18n: {},
  description: "",
  field_values: [],
  categories: [],
  external_catalog_item_references: [],
  external_product_references: [],
  image_urls: [],
  product_asset_sets: [],
  image_fallback: null,
};
const type: ReferenceType = {
  reference_type_id: "synthetic-type",
  key: "synthetic-kind",
  name: "Synthetic Type",
  name_i18n: { en: "Synthetic Type" },
  description_i18n: {},
  description: "",
  attribute_keys: ["color"],
  status: "active",
  updated_at: generatedAt,
};
const record: ReferenceRecord = {
  reference_record_id: "synthetic-record",
  type_key: type.key,
  key: "synthetic-key",
  name: "Synthetic Record",
  name_i18n: { en: "Synthetic Record" },
  description_i18n: {},
  description: "",
  attributes: { color: "blue" },
  relationships: [],
  status: "active",
  updated_at: generatedAt,
};
const relatedRecord: ReferenceRecord = { ...record, reference_record_id: "synthetic-related", key: "related" };
const inboxBody: UnmappedScopeInboxReadModel = {
  schemaVersion: "catalog-scope-coverage-v1",
  generatedAt,
  groups: [],
  counts: { totalGroups: 0, totalCandidates: 0, highConfidenceCandidates: 0 },
};
const coverageBody: ScopeCoverageMatrix = {
  schemaVersion: "catalog-scope-coverage-v1",
  generatedAt,
  scopeRecordId: "synthetic/scope",
  scopeName: "Synthetic Scope",
  productDomain: "pokemon",
  scopeKind: "set",
  officialSetCode: null,
  releaseDate: null,
  lifecycleStatus: "draft",
  providers: [],
};

function list<T>(item: T, total = 1): ListResponse<T> {
  return { items: [item], count: 1, total };
}

function routeArgs(path: string, id?: string): LoaderFunctionArgs {
  const url = new URL("/catalog/" + path, adminOrigin);
  return {
    request: new Request(url, { headers: { ...forwardedHeaders, [unrelatedHeader]: "do-not-forward" } }),
    url,
    pattern: id === undefined ? url.pathname : url.pathname.replace(/\/[^/]+$/, "/:id"),
    params: id === undefined ? {} : { id },
    context: undefined,
  };
}

function metaArgs<Data>(data: Data, { url: { pathname, search, hash }, params }: LoaderFunctionArgs) {
  return {
    data,
    loaderData: data,
    location: { pathname, search, hash, state: null, key: "synthetic" },
    params,
    matches: [],
  };
}

type SyntheticRead = {
  path: string;
  query?: Record<string, string>;
  body: unknown;
  status?: number;
};

function statement(path: string, query: URLSearchParams): string {
  query.sort();
  return path + "?" + query.toString();
}

function stubReads(...reads: SyntheticRead[]) {
  const expected = new Map(
    reads.map((read) => [statement("/api/catalog" + read.path, new URLSearchParams(read.query)), read] as const),
  );
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(new Request(input, init).url);
    const key = statement(url.pathname, url.searchParams);
    const read = expected.get(key);
    if (url.origin !== apiOrigin || !read) throw new Error("Unexpected synthetic Catalog read: " + url.href);
    return Response.json(read.body, { status: read.status ?? 200 });
  });
  vi.stubGlobal("fetch", fetch);

  return () => {
    const actual = fetch.mock.calls.map(([input, init]) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      expect(url.origin).toBe(apiOrigin);
      expect(request.method).toBe("GET");
      expect(request.credentials).toBe("include");
      expect(request.body).toBeNull();
      for (const [name, value] of Object.entries(forwardedHeaders)) {
        expect(request.headers.get(name)).toBe(value);
      }
      expect(request.headers.get("Chase-Sets-Read-Target-Context")).toBe("catalog");
      expect(request.headers.has(unrelatedHeader)).toBe(false);
      return statement(url.pathname, url.searchParams);
    });
    expect(actual.sort()).toEqual([...expected.keys()].sort());
  };
}

async function expectForbidden(result: Promise<unknown>) {
  await expect(result).rejects.toBeInstanceOf(CatalogApiError);
  await expect(result).rejects.toMatchObject({ ...forbidden, message: forbidden.body.error.message });
}

const activeTypes = { path: "/reference-types", query: { limit: "500", status: "active" }, body: list(type) };
const relatedRecords = { path: "/reference-records", query: { limit: "500" }, body: list(relatedRecord) };
const coveragePath = "/provider-scope-mappings/coverage/synthetic%2Fscope";
const inboxPath = "/provider-scope-mappings/inbox";

beforeEach(() => {
  vi.stubEnv("CHASE_SETS_INTERNAL_API_ORIGIN", apiOrigin);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([
  ["catalog-items", catalogItems, ownedCatalogItems],
  ["catalog-items-detail", catalogItem, ownedCatalogItem],
  ["reference-types", referenceTypes, ownedReferenceTypes],
  ["reference-types-detail", referenceType, ownedReferenceType],
  ["reference-records", referenceRecords, ownedReferenceRecords],
  ["reference-records-detail", referenceRecord, ownedReferenceRecord],
  ["scope-coverage", inbox, ownedInbox],
  ["scope-coverage-detail", coverage, ownedCoverage],
] as const)("%s directly exports only the owned component, loader, and meta", (_name, publicRoute, ownedRoute) => {
  expect(Object.keys(publicRoute).sort()).toEqual(["default", "loader", "meta"]);
  expect(publicRoute.default).toBe(ownedRoute.default);
  expect(publicRoute.loader).toBe(ownedRoute.loader);
  expect(publicRoute.meta).toBe(ownedRoute.meta);
});

it("loads Catalog Items with trimmed filters and one-based URL pagination", async () => {
  const body = list(item, 120);
  const checkReads = stubReads({
    path: "/items",
    query: { search: "Synthetic Item", status: "draft", hasImages: "false", limit: "50", offset: "100" },
    body,
  });
  const args = routeArgs("catalog-items?search=%20Synthetic+Item%20&status=draft&hasImages=false&page=3&ignored=value");
  const result = await catalogItems.loader(args);

  expect(result.data).toEqual(body);
  expect(result.query).toMatchObject({
    search: "Synthetic Item",
    status: "draft",
    hasImages: "false",
    page: 2,
    pageSize: 50,
  });
  expect(catalogItems.meta(metaArgs(result, args))).toEqual([{ title: "Catalog Items | Catalog Admin" }]);
  checkReads();
});

it("loads Reference Types with their own list query", async () => {
  const body = list(type, 60);
  const checkReads = stubReads({
    path: "/reference-types",
    query: { search: "Synthetic Type", status: "active", limit: "50", offset: "50" },
    body,
  });
  const args = routeArgs("reference-types?search=Synthetic+Type&status=%20active%20&page=2");
  const result = await referenceTypes.loader(args);

  expect(result.data).toEqual(body);
  expect(result.query).toMatchObject({ search: "Synthetic Type", status: "active", page: 1, pageSize: 50 });
  expect(referenceTypes.meta(metaArgs(result, args))).toEqual([{ title: "Reference Types | Catalog Admin" }]);
  checkReads();
});

it.each([
  ["catalog-items", "/items", catalogItems.loader],
  ["reference-types", "/reference-types", referenceTypes.loader],
] as const)("%s propagates the API denial with its body and status", async (route, path, load) => {
  const checkReads = stubReads({ path, query: { limit: "50", offset: "0" }, ...forbidden });
  await expectForbidden(load(routeArgs(route)));
  checkReads();
});

it("uses the Catalog Item route parameter and keeps the detail and missing titles", async () => {
  const id = item.catalog_item_id;
  const path = "/items/" + id;
  const args = routeArgs("catalog-items/url-id?id=query-id", id);
  const checkReads = stubReads({ path, body: itemDetail });
  const result = await catalogItem.loader(args);

  expect(result).toEqual({ id, data: itemDetail });
  expect(catalogItem.meta(metaArgs(result, args))).toEqual([{ title: "Synthetic Item | Catalog Admin" }]);
  checkReads();

  const checkMissing = stubReads({ path, ...missing });
  const fallback = await catalogItem.loader(args);
  expect(fallback).toEqual({ id, data: null });
  expect(catalogItem.meta(metaArgs(fallback, args))).toEqual([{ title: "Catalog Item | Catalog Admin" }]);
  checkMissing();
});

it("uses the Reference Type route parameter and keeps the detail and missing titles", async () => {
  const id = type.reference_type_id;
  const path = "/reference-types/" + id;
  const args = routeArgs("reference-types/url-id?id=query-id", id);
  const checkReads = stubReads({ path, body: type });
  const result = await referenceType.loader(args);

  expect(result).toEqual({ id, data: type });
  expect(referenceType.meta(metaArgs(result, args))).toEqual([{ title: "Synthetic Type | Catalog Admin" }]);
  checkReads();

  const checkMissing = stubReads({ path, ...missing });
  const fallback = await referenceType.loader(args);
  expect(fallback).toEqual({ id, data: null });
  expect(referenceType.meta(metaArgs(fallback, args))).toEqual([{ title: "Reference Type | Catalog Admin" }]);
  checkMissing();
});

it("loads filtered Reference Records separately from both auxiliary lists", async () => {
  const body = list(record, 80);
  const checkReads = stubReads(
    {
      path: "/reference-records",
      query: { typeKey: type.key, attributeKey: "color", attributeValue: "blue", limit: "50", offset: "50" },
      body,
    },
    activeTypes,
    relatedRecords,
  );
  const args = routeArgs("reference-records?typeKey=synthetic-kind&attributeKey=color&attributeValue=+blue+&page=2");
  const result = await referenceRecords.loader(args);

  expect(result).toMatchObject({
    data: body,
    query: { typeKey: type.key, attributeKey: "color", attributeValue: "blue", page: 1, pageSize: 50 },
    referenceTypes: [type],
    referenceRecords: [relatedRecord],
  });
  expect(referenceRecords.meta(metaArgs(result, args))).toEqual([{ title: "Reference Records | Catalog Admin" }]);
  checkReads();
});

it("rejects the Reference Records list if an auxiliary read is denied", async () => {
  const checkReads = stubReads(
    { path: "/reference-records", query: { limit: "50", offset: "0" }, body: list(record) },
    { ...activeTypes, ...forbidden },
    relatedRecords,
  );
  await expectForbidden(referenceRecords.loader(routeArgs("reference-records")));
  checkReads();
});

const recordId = record.reference_record_id;
const recordRead = { path: "/reference-records/" + recordId, body: record };

it("loads the requested Reference Record with both auxiliary lists", async () => {
  const checkReads = stubReads(recordRead, activeTypes, relatedRecords);
  const args = routeArgs("reference-records/url-id?id=query-id", recordId);
  const result = await referenceRecord.loader(args);

  expect(result).toEqual({ id: recordId, data: record, referenceTypes: [type], referenceRecords: [relatedRecord] });
  expect(referenceRecord.meta(metaArgs(result, args))).toEqual([{ title: "Synthetic Record | Catalog Admin" }]);
  checkReads();
});

it.each(["record", "types", "related records"] as const)(
  "keeps the successful auxiliary lists when the Reference Record detail loader cannot read %s",
  async (failedRead) => {
    const checkReads = stubReads(
      failedRead === "record" ? { ...recordRead, ...missing } : recordRead,
      failedRead === "types" ? { ...activeTypes, ...forbidden } : activeTypes,
      failedRead === "related records" ? { ...relatedRecords, ...forbidden } : relatedRecords,
    );
    const args = routeArgs("reference-records/url-id", recordId);
    const result = await referenceRecord.loader(args);

    expect(result).toEqual({
      id: recordId,
      data: null,
      referenceTypes: failedRead === "types" ? [] : [type],
      referenceRecords: failedRead === "related records" ? [] : [relatedRecord],
    });
    expect(referenceRecord.meta(metaArgs(result, args))).toEqual([{ title: "Reference Record | Catalog Admin" }]);
    checkReads();
  },
);

it.each([
  ["?productDomain=%20pokemon%20&limit=33", "pokemon"],
  ["?productDomain=%20%20", null],
  ["", null],
] as const)("normalizes the Scope Coverage inbox query %j", async (search, productDomain) => {
  const checkReads = stubReads({
    path: inboxPath,
    query: productDomain ? { productDomain } : {},
    body: inboxBody,
  });
  const args = routeArgs("scope-coverage" + search);
  const result = await inbox.loader(args);

  expect(result).toEqual({ data: inboxBody, productDomain });
  expect(inbox.meta(metaArgs(result, args))).toEqual([{ title: "Unmapped Scope Inbox | Catalog Admin" }]);
  checkReads();
});

it("propagates the Scope Coverage inbox denial rather than providing an empty inbox", async () => {
  const checkReads = stubReads({ path: inboxPath, query: { productDomain: "pokemon" }, ...forbidden });
  await expectForbidden(inbox.loader(routeArgs("scope-coverage?productDomain=%20pokemon%20")));
  checkReads();
});

it("encodes the Scope Coverage route parameter and keeps the detail and missing titles", async () => {
  const checkReads = stubReads({ path: coveragePath, body: coverageBody });
  const scopeRecordId = coverageBody.scopeRecordId;
  const args = routeArgs("scope-coverage/url-id?id=query-id&productDomain=magic", scopeRecordId);
  const result = await coverage.loader(args);

  expect(result).toEqual({ scopeRecordId, data: coverageBody });
  expect(coverage.meta(metaArgs(result, args))).toEqual([{ title: "Synthetic Scope | Catalog Admin" }]);
  checkReads();

  const checkMissing = stubReads({ path: coveragePath, ...missing });
  const fallback = await coverage.loader(args);
  expect(fallback).toEqual({ scopeRecordId, data: null });
  expect(coverage.meta(metaArgs(fallback, args))).toEqual([{ title: "Scope Coverage | Catalog Admin" }]);
  checkMissing();
});
