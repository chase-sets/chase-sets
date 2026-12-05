import type { ListResponse } from "@chase-sets/http/responses";
import { localizedTextMapFromEnglish } from "@chase-sets/localization";
import { CHASE_SETS_INTERNAL_API_ORIGIN_ENV } from "@chase-sets/platform-runtime/http";
import type { LoaderFunctionArgs } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as ownedCategoriesDetail from "../features/categories/ui/routes/categories-detail";
import * as ownedCategories from "../features/categories/ui/routes/categories";
import * as ownedComponentsDetail from "../features/components/ui/routes/components-detail";
import * as ownedComponents from "../features/components/ui/routes/components";
import * as ownedDisplayTemplatesDetail from "../features/display-templates/ui/routes/display-templates-detail";
import * as ownedDisplayTemplates from "../features/display-templates/ui/routes/display-templates";
import * as ownedFieldsDetail from "../features/fields/ui/routes/fields-detail";
import * as ownedFields from "../features/fields/ui/routes/fields";
import * as categoriesDetail from "../routes/admin/categories-detail";
import * as categories from "../routes/admin/categories";
import * as componentsDetail from "../routes/admin/components-detail";
import * as components from "../routes/admin/components";
import * as displayTemplatesDetail from "../routes/admin/display-templates-detail";
import * as displayTemplates from "../routes/admin/display-templates";
import * as fieldsDetail from "../routes/admin/fields-detail";
import * as fields from "../routes/admin/fields";
import type {
  CategoryDetail,
  Component,
  ComponentDetail,
  DisplayTemplate,
  Field,
} from "../support/client-support/contracts";
import { CatalogApiError } from "../support/request-support/api-client";

const adminOrigin = "https://catalog-admin.test";
const apiOrigin = "https://catalog-api.test";
const headers = {
  authorization: "Bearer synthetic-modeling-token",
  cookie: "session=synthetic-modeling-session",
  origin: adminOrigin,
  "sec-fetch-site": "same-origin",
};
const forwardedHeaders = {
  ...headers,
  "chase-sets-read-target-context": "catalog",
  "x-forwarded-proto": "https",
  "x-forwarded-host": "catalog-admin.test",
};
const id = "synthetic-model";
const item = {
  key: "synthetic",
  name: "Synthetic Trading Card",
  name_i18n: localizedTextMapFromEnglish("Synthetic Trading Card"),
  description: "Synthetic test data",
  description_i18n: localizedTextMapFromEnglish("Synthetic test data"),
  status: "active",
  updated_at: "2026-01-01T00:00:00.000Z",
};
const category: CategoryDetail = { ...item, category_id: id, parent_category: null, display_order: 0 };
const component = {
  ...item,
  component_id: id,
  field_rules: [],
  dimension_rules: [],
} satisfies Component & ComponentDetail;
const displayTemplate: DisplayTemplate = {
  ...item,
  display_template_id: id,
  target_kind: "global",
  target_id: null,
  priority: 0,
  title_template: item.name,
  subtitle_template: null,
  required_field_keys: [],
};
const field: Field = {
  ...item,
  field_id: id,
  value_type: "string",
  filterable: true,
  searchable: false,
  sortable: false,
};
const refusal = { error: { code: "authorization_forbidden", message: "Synthetic Catalog refusal" } };

function routeArgs(segment: string, search: URLSearchParams, detailId?: string): LoaderFunctionArgs {
  const path = "/catalog/" + segment;
  const url = new URL(detailId ? path + "/" + detailId : path, adminOrigin);
  url.search = search.toString();
  return {
    request: new Request(url, { headers }),
    url,
    params: detailId ? { id: detailId } : {},
    pattern: detailId ? path + "/:id" : path,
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

function loadDetailWithMeta<Data>(route: {
  loader: (args: LoaderFunctionArgs) => Promise<Data>;
  meta: (args: ReturnType<typeof metaArgs<NoInfer<Data>>>) => unknown;
}) {
  return async (args: LoaderFunctionArgs) => {
    const result = await route.loader(args);
    return { result, metadata: route.meta(metaArgs(result, args)) };
  };
}

function expectFetch(body: unknown, status: number, pathname: string, query: Record<string, string>) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return () => {
    expect(fetch).toHaveBeenCalledTimes(1);
    const [input, init] = fetch.mock.calls[0]!;
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.origin).toBe(apiOrigin);
    expect(url.pathname).toBe(pathname);
    expect(url.searchParams.size).toBe(Object.keys(query).length);
    expect(Object.fromEntries(url.searchParams)).toEqual(query);
    expect(request.method).toBe("GET");
    expect(request.credentials).toBe("include");
    for (const [name, value] of Object.entries(forwardedHeaders)) {
      expect(request.headers.get(name), name).toBe(value);
    }
  };
}

beforeEach(() => vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, apiOrigin));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const cases = [
  {
    segment: "categories",
    title: "Categories",
    fallbackTitle: "Category",
    fixture: category,
    filter: ["hierarchy", "root"],
    list: categories,
    bindings: [
      [categories, ownedCategories],
      [categoriesDetail, ownedCategoriesDetail],
    ],
    loadDetail: loadDetailWithMeta(categoriesDetail),
  },
  {
    segment: "components",
    title: "Components",
    fallbackTitle: "Component",
    fixture: component,
    filter: ["hasFieldRules", "false"],
    list: components,
    bindings: [
      [components, ownedComponents],
      [componentsDetail, ownedComponentsDetail],
    ],
    loadDetail: loadDetailWithMeta(componentsDetail),
  },
  {
    segment: "display-templates",
    title: "Display Templates",
    fallbackTitle: "Display Template",
    fixture: displayTemplate,
    filter: ["targetKind", "global"],
    list: displayTemplates,
    bindings: [
      [displayTemplates, ownedDisplayTemplates],
      [displayTemplatesDetail, ownedDisplayTemplatesDetail],
    ],
    loadDetail: loadDetailWithMeta(displayTemplatesDetail),
  },
  {
    segment: "fields",
    title: "Fields",
    fallbackTitle: "Field",
    fixture: field,
    filter: ["filterable", "true"],
    list: fields,
    bindings: [
      [fields, ownedFields],
      [fieldsDetail, ownedFieldsDetail],
    ],
    loadDetail: loadDetailWithMeta(fieldsDetail),
  },
] as const;

describe.each(cases)("$segment public admin routes", (route) => {
  const { segment, title, fallbackTitle, fixture, filter, list, bindings, loadDetail } = route;
  const apiPath = "/api/catalog/" + segment;
  const [filterKey, filterValue] = filter;

  it("directly re-exports only the owned loader, meta, and route component for list and detail", () => {
    for (const [publicRoute, ownedRoute] of bindings) {
      expect(Object.keys(publicRoute).sort()).toEqual(["default", "loader", "meta"]);
      expect(publicRoute.loader).toBe(ownedRoute.loader);
      expect(publicRoute.meta).toBe(ownedRoute.meta);
      expect(publicRoute.default).toBe(ownedRoute.default);
    }
  });

  it("loads the list with serialized search, filter, and pagination and retains the title", async () => {
    const body: ListResponse<typeof fixture> = { items: [fixture], count: 1, total: 101 };
    const checkFetch = expectFetch(body, 200, apiPath, {
      search: "Trading Card",
      status: "active",
      [filterKey]: filterValue,
      limit: "50",
      offset: "100",
    });
    const params = new URLSearchParams({
      search: "  Trading Card  ",
      status: "active",
      [filterKey]: filterValue,
      page: "3",
    });
    const args = routeArgs(segment, params);
    const result = await list.loader(args);

    expect(result.data).toEqual(body);
    expect(result.query).toMatchObject({
      search: "Trading Card",
      status: "active",
      [filterKey]: filterValue,
      page: 2,
      pageSize: 50,
    });
    expect(list.meta(metaArgs(result, args))).toEqual([{ title: title + " | Catalog Admin" }]);
    checkFetch();
  });

  it("propagates the typed list refusal", async () => {
    const checkFetch = expectFetch(refusal, 403, apiPath, { limit: "50", offset: "0" });
    const result = list.loader(routeArgs(segment, new URLSearchParams()));

    await expect(result).rejects.toBeInstanceOf(CatalogApiError);
    await expect(result).rejects.toMatchObject({ status: 403, body: refusal, message: refusal.error.message });
    checkFetch();
  });

  it("loads the requested detail and uses its name in the title", async () => {
    const checkFetch = expectFetch(fixture, 200, apiPath + "/" + id, {});
    const { result, metadata } = await loadDetail(routeArgs(segment, new URLSearchParams({ search: "ignored" }), id));

    expect(result).toEqual({ id, data: fixture });
    expect(metadata).toEqual([{ title: fixture.name + " | Catalog Admin" }]);
    checkFetch();
  });

  it("keeps the requested id and falls back to null and the default title on a refused detail", async () => {
    const checkFetch = expectFetch(refusal, 403, apiPath + "/" + id, {});
    const { result, metadata } = await loadDetail(routeArgs(segment, new URLSearchParams(), id));

    expect(result).toEqual({ id, data: null });
    expect(metadata).toEqual([{ title: fallbackTitle + " | Catalog Admin" }]);
    checkFetch();
  });
});
