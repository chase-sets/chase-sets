import type { ListResponse } from "@chase-sets/http/responses";
import { localizedTextMapFromEnglish } from "@chase-sets/localization";
import type { LoaderFunctionArgs } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import * as publicList from "../../../../routes/admin/dimensions";
import * as publicDetail from "../../../../routes/admin/dimensions-detail";
import { CatalogApiError } from "../../../../support/request-support/api-client";
import type { Dimension, DimensionDetail } from "../contracts";
import * as ownedList from "./dimensions";
import * as ownedDetail from "./dimensions-detail";

const origin = "http://127.0.0.1";
const forwardedHeaders = {
  authorization: "Bearer synthetic-dimensions-token",
  cookie: "session=synthetic-dimensions-session",
  origin,
  "sec-fetch-site": "same-origin",
};
const dimension: Dimension = {
  dimension_id: "synthetic-dimension",
  key: "synthetic",
  name_i18n: localizedTextMapFromEnglish("Synthetic Dimension"),
  name: "Synthetic Dimension",
  description_i18n: localizedTextMapFromEnglish("Synthetic test data"),
  description: "Synthetic test data",
  value_kind: "ordered",
  option_matching: "or-better",
  status: "active",
  updated_at: "2026-01-01T00:00:00.000Z",
};
const listBody: ListResponse<Dimension> = { items: [dimension], count: 1, total: 101 };
const detailBody: DimensionDetail = { ...dimension, options: [] };

function routeArgs(path: string, params: LoaderFunctionArgs["params"] = {}): LoaderFunctionArgs {
  const url = new URL(path, origin);
  return {
    request: new Request(url, { headers: forwardedHeaders }),
    url,
    pattern: params.id ? "/catalog/dimensions/:id" : "/catalog/dimensions",
    params,
    context: undefined,
  };
}

function stubFetch(body: unknown, status = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function readWireRequest(fetch: ReturnType<typeof stubFetch>) {
  expect(fetch).toHaveBeenCalledTimes(1);
  const [input, init] = fetch.mock.calls[0]!;
  const request = new Request(input, init);
  expect(request.method).toBe("GET");
  expect(request.credentials).toBe("include");
  for (const [name, value] of Object.entries(forwardedHeaders)) {
    expect(request.headers.get(name)).toBe(value);
  }
  expect(request.headers.get("Chase-Sets-Read-Target-Context")).toBe("catalog");
  return new URL(request.url);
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

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["list", publicList, ownedList],
  ["detail", publicDetail, ownedDetail],
] as const)("directly re-exports only the owned %s loader, meta, and component", (_name, publicRoute, ownedRoute) => {
  expect(Object.keys(publicRoute).sort()).toEqual(["default", "loader", "meta"]);
  expect(publicRoute.loader).toBe(ownedRoute.loader);
  expect(publicRoute.meta).toBe(ownedRoute.meta);
  expect(publicRoute.default).toBe(ownedRoute.default);
});

it("loads the Dimensions list with the serialized route query and keeps the list title", async () => {
  const fetch = stubFetch(listBody);
  const args = routeArgs("/catalog/dimensions?search=%20Card+Grade%20&status=active&valueKind=ordered&page=3");
  const result = await publicList.loader(args);

  expect(result.data).toEqual(listBody);
  expect(result.query).toMatchObject({
    search: "Card Grade",
    status: "active",
    valueKind: "ordered",
    page: 2,
    pageSize: 50,
  });
  const url = readWireRequest(fetch);
  expect(url.pathname).toBe("/api/catalog/dimensions");
  expect([...url.searchParams]).toEqual([
    ["search", "Card Grade"],
    ["status", "active"],
    ["valueKind", "ordered"],
    ["limit", "50"],
    ["offset", "100"],
  ]);
  expect(publicList.meta(metaArgs(result, args))).toEqual([{ title: "Dimensions | Catalog Admin" }]);
});

it("propagates the Catalog API error from the Dimensions list", async () => {
  const body = { error: { code: "authorization_forbidden", message: "Synthetic list error" } };
  const fetch = stubFetch(body, 403);
  const result = publicList.loader(routeArgs("/catalog/dimensions"));

  await expect(result).rejects.toBeInstanceOf(CatalogApiError);
  await expect(result).rejects.toMatchObject({ status: 403, body, message: "Synthetic list error" });
  expect(readWireRequest(fetch).pathname).toBe("/api/catalog/dimensions");
});

it("loads the requested Dimension and uses its name in the detail title", async () => {
  const fetch = stubFetch(detailBody);
  const id = dimension.dimension_id;
  const args = routeArgs(`/catalog/dimensions/${id}`, { id });
  const result = await publicDetail.loader(args);

  expect(result).toEqual({ id, data: detailBody });
  const url = readWireRequest(fetch);
  expect(url.pathname).toBe(`/api/catalog/dimensions/${id}`);
  expect(url.search).toBe("");
  expect(publicDetail.meta(metaArgs(result, args))).toEqual([{ title: "Synthetic Dimension | Catalog Admin" }]);
});

it("returns null for a failed Dimension detail read and keeps the fallback title", async () => {
  const fetch = stubFetch({ error: { code: "not_found", message: "Synthetic missing Dimension" } }, 404);
  const id = "synthetic-missing-dimension";
  const args = routeArgs(`/catalog/dimensions/${id}`, { id });
  const result = await publicDetail.loader(args);

  expect(result).toEqual({ id, data: null });
  expect(readWireRequest(fetch).pathname).toBe(`/api/catalog/dimensions/${id}`);
  expect(publicDetail.meta(metaArgs(result, args))).toEqual([{ title: "Dimension | Catalog Admin" }]);
});
