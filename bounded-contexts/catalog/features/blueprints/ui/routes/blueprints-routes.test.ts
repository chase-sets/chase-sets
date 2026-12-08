import type { ListResponse } from "@chase-sets/http/responses";
import { localizedTextMapFromEnglish } from "@chase-sets/localization";
import type { LoaderFunctionArgs } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import * as publicDetail from "../../../../routes/admin/blueprints-detail";
import * as publicList from "../../../../routes/admin/blueprints";
import { CatalogApiError } from "../../../../support/request-support/api-client";
import type { Blueprint, BlueprintDetail } from "../contracts";
import * as ownedDetail from "./blueprints-detail";
import * as ownedList from "./blueprints";

const origin = "http://127.0.0.1";
const forwardedHeaders = {
  authorization: "Bearer synthetic-blueprints-token",
  cookie: "session=synthetic-blueprints-session",
  origin,
  "sec-fetch-site": "same-origin",
};
const blueprint = {
  blueprint_id: "synthetic-blueprint",
  key: "synthetic",
  name_i18n: localizedTextMapFromEnglish("Synthetic Blueprint"),
  name: "Synthetic Blueprint",
  description_i18n: localizedTextMapFromEnglish("Synthetic test data"),
  description: "Synthetic test data",
  status: "active",
  field_rules: [],
  dimension_rules: [],
  canonical_dimension_order: [],
  updated_at: "2026-01-01T00:00:00.000Z",
};
const listBody: ListResponse<Blueprint> = { items: [{ ...blueprint, component_ids: [] }], count: 1, total: 101 };
const detailBody: BlueprintDetail = { ...blueprint, components: [] };

function routeArgs(path: string, params: LoaderFunctionArgs["params"] = {}): LoaderFunctionArgs {
  const url = new URL(path, origin);
  return {
    request: new Request(url, { headers: forwardedHeaders }),
    url,
    pattern: params.id ? "/catalog/blueprints/:id" : "/catalog/blueprints",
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

it("loads the Blueprints list with the serialized route query and keeps the list title", async () => {
  const fetch = stubFetch(listBody);
  const args = routeArgs("/catalog/blueprints?search=%20Trading+Card%20&status=active&hasComponents=false&page=3");
  const result = await publicList.loader(args);

  expect(result.data).toEqual(listBody);
  expect(result.query).toMatchObject({
    search: "Trading Card",
    status: "active",
    hasComponents: "false",
    page: 2,
    pageSize: 50,
  });
  const url = readWireRequest(fetch);
  expect(url.pathname).toBe("/api/catalog/blueprints");
  expect([...url.searchParams]).toEqual([
    ["search", "Trading Card"],
    ["status", "active"],
    ["hasComponents", "false"],
    ["limit", "50"],
    ["offset", "100"],
  ]);
  expect(publicList.meta(metaArgs(result, args))).toEqual([{ title: "Blueprints | Catalog Admin" }]);
});

it("propagates the Catalog API error from the Blueprints list", async () => {
  const body = { error: { code: "authorization_forbidden", message: "Synthetic list error" } };
  const fetch = stubFetch(body, 403);
  const result = publicList.loader(routeArgs("/catalog/blueprints"));

  await expect(result).rejects.toBeInstanceOf(CatalogApiError);
  await expect(result).rejects.toMatchObject({ status: 403, body, message: "Synthetic list error" });
  const url = readWireRequest(fetch);
  expect(url.pathname).toBe("/api/catalog/blueprints");
  expect([...url.searchParams]).toEqual([
    ["limit", "50"],
    ["offset", "0"],
  ]);
});

it("loads the requested Blueprint and uses its name in the detail title", async () => {
  const fetch = stubFetch(detailBody);
  const id = blueprint.blueprint_id;
  const pathname = "/catalog/blueprints/" + id;
  const args = routeArgs(pathname, { id });
  const result = await publicDetail.loader(args);

  expect(result).toEqual({ id, data: detailBody });
  const url = readWireRequest(fetch);
  expect(url.pathname).toBe("/api/catalog/blueprints/" + id);
  expect(url.search).toBe("");
  expect(publicDetail.meta(metaArgs(result, args))).toEqual([{ title: "Synthetic Blueprint | Catalog Admin" }]);
});

it("returns null for a failed Blueprint detail read and keeps the fallback title", async () => {
  const fetch = stubFetch({ error: { code: "not_found", message: "Synthetic missing Blueprint" } }, 404);
  const id = "synthetic-missing-blueprint";
  const pathname = "/catalog/blueprints/" + id;
  const args = routeArgs(pathname, { id });
  const result = await publicDetail.loader(args);

  expect(result).toEqual({ id, data: null });
  expect(readWireRequest(fetch).pathname).toBe("/api/catalog/blueprints/" + id);
  expect(publicDetail.meta(metaArgs(result, args))).toEqual([{ title: "Blueprint | Catalog Admin" }]);
});
