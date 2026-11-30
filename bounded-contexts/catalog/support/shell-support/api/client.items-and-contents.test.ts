import { getResponseMetadata } from "@chase-sets/http/responses";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BulkEditCatalogItemOperation,
  CatalogItemImageFallback,
} from "../../../features/catalog-items/ui/contracts";
import { CatalogItemPublicationApiError as OwnedPublicationApiError } from "../../../features/catalog-items/ui/publication-api-error";
import type {
  RemoveProductContentsInput,
  ReplaceProductContentsInput,
} from "../../../features/product-contents/ui/contracts";
import { createCatalogRequestApiClient } from "../../request-support/api-client";
import { ApiError, CatalogItemPublicationApiError, createCatalogApiClient } from "./client";

type Client = ReturnType<typeof createCatalogApiClient>;

const base = "https://api.synthetic.test/api/catalog";
const id = "cat_synthetic";
const item = "/items/cat_synthetic";
const contentId = "cat_synthetic /%";
const container = "/product-contents/containers/cat_synthetic%20%2F%25";
const options = [{ dimensionId: "dim_synthetic", optionId: "opt_+ /&" }];
const selection = { mode: "ids", ids: [id] };
const operation: BulkEditCatalogItemOperation = { action: "setTags", tags: ["synthetic"] };
const metadata = { title: "Example" };
const fallback: CatalogItemImageFallback = {
  url: "https://images.synthetic.test/image",
  alt: "Example",
  usage: "permanent",
  variants: {},
};
const replace: ReplaceProductContentsInput = {
  expectedVersion: 2,
  containerSelectedOptions: options,
  lines: [{ containedCatalogItemId: id, quantity: 1, contentTypeId: "pctype_synthetic" }],
};
const remove: RemoveProductContentsInput = { expectedVersion: 3, containerSelectedOptions: options };

function expectRequest([url, init]: Parameters<typeof globalThis.fetch>, method: string, path: string, body?: unknown) {
  expect(url).toBe(base + path);
  expect(init?.method).toBe(method);
  expect(init?.body).toBe(body === undefined ? undefined : JSON.stringify(body));
  expect(init?.credentials).toBe("same-origin");
  const headers = new Headers(init?.headers);
  expect(headers.get("x-test")).toBe("synthetic");
  expect(headers.get("content-type")).toBe(body === undefined ? null : "application/json");
}

describe("composed Catalog Items and Product Contents requests", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  const requests: readonly [
    name: keyof Client,
    call: (client: Client) => Promise<unknown>,
    method: string,
    path: string,
    body?: unknown,
  ][] = [
    [
      "listCatalogItems",
      (c) => c.listCatalogItems("?search=a%2Bb+%26&tag=one&tag=two"),
      "GET",
      "/items?search=a%2Bb+%26&tag=two",
    ],
    ["getCatalogItem", (c) => c.getCatalogItem(id), "GET", item],
    ["listProductContentTypes", (c) => c.listProductContentTypes(), "GET", "/product-contents/content-types"],
    [
      "listProductContentInclusionPolicies",
      (c) => c.listProductContentInclusionPolicies(),
      "GET",
      "/product-contents/inclusion-policies",
    ],
    ["listProductContentsForContainer", (c) => c.listProductContentsForContainer(contentId), "GET", container],
    [
      "getProductContentsAuthoringState",
      (c) => c.getProductContentsAuthoringState(contentId),
      "GET",
      `${container}/authoring`,
    ],
    [
      "getProductContentsAuthoringState",
      (c) => c.getProductContentsAuthoringState(contentId, options),
      "GET",
      `${container}/authoring?containerSelectedOptions=%5B%7B%22dimensionId%22%3A%22dim_synthetic%22%2C%22optionId%22%3A%22opt_%2B%20%2F%26%22%7D%5D`,
    ],
    [
      "listProductContainersForContained",
      (c) => c.listProductContainersForContained(contentId),
      "GET",
      "/product-contents/contained/cat_synthetic%20%2F%25",
    ],
    ["replaceProductContents", (c) => c.replaceProductContents(contentId, replace), "PUT", container, replace],
    ["removeProductContents", (c) => c.removeProductContents(contentId, remove), "DELETE", container, remove],
    [
      "createCatalogItem",
      (c) => c.createCatalogItem({ itemId: id, ...metadata }),
      "POST",
      "/items",
      { itemId: id, ...metadata },
    ],
    [
      "assignBlueprint",
      (c) => c.assignBlueprint(id, "bpr_synthetic"),
      "POST",
      `${item}/blueprint`,
      { blueprintId: "bpr_synthetic" },
    ],
    [
      "setFieldValue",
      (c) => c.setFieldValue(id, "fld_synthetic", { value: 2 }),
      "PUT",
      `${item}/fields/fld_synthetic`,
      { value: { value: 2 } },
    ],
    ["clearFieldValue", (c) => c.clearFieldValue(id, "fld_synthetic"), "DELETE", `${item}/fields/fld_synthetic`],
    ["assignCategory", (c) => c.assignCategory(id, "ctg_synthetic"), "POST", `${item}/categories/ctg_synthetic`],
    ["removeCategory", (c) => c.removeCategory(id, "ctg_synthetic"), "DELETE", `${item}/categories/ctg_synthetic`],
    ["publishCatalogItem", (c) => c.publishCatalogItem(id), "POST", `${item}/publish`, {}],
    [
      "previewBulkPublishCatalogItems",
      (c) => c.previewBulkPublishCatalogItems(selection),
      "POST",
      "/items/bulk-publish/preview",
      { selection },
    ],
    ["reviseMetadata", (c) => c.reviseMetadata(id, metadata), "PUT", `${item}/metadata`, metadata],
    ["archiveCatalogItem", (c) => c.archiveCatalogItem(id), "POST", `${item}/archive`],
    ["removeDraftCatalogItem", (c) => c.removeDraftCatalogItem(id), "DELETE", item],
    [
      "previewBulkCatalogItemLifecycle",
      (c) => c.previewBulkCatalogItemLifecycle("archive", selection),
      "POST",
      "/items/bulk-lifecycle/preview",
      { action: "archive", selection },
    ],
    [
      "previewBulkCatalogItemEdit",
      (c) => c.previewBulkCatalogItemEdit(operation, selection),
      "POST",
      "/items/bulk-edit/preview",
      { operation, selection },
    ],
    [
      "previewBulkRemoveDrafts",
      (c) => c.previewBulkRemoveDrafts(selection),
      "POST",
      "/items/bulk-remove-drafts/preview",
      { selection },
    ],
    ["setTags", (c) => c.setTags(id, ["synthetic"]), "PUT", `${item}/tags`, { tags: ["synthetic"] }],
    [
      "setImageUrls",
      (c) => c.setImageUrls(id, [fallback.url]),
      "PUT",
      `${item}/image-urls`,
      { imageUrls: [fallback.url] },
    ],
    [
      "setImageFallback",
      (c) => c.setImageFallback(id, fallback),
      "PUT",
      `${item}/image-fallback`,
      { imageFallback: fallback },
    ],
    ["clearImageFallback", (c) => c.clearImageFallback(id), "DELETE", `${item}/image-fallback`],
    [
      "linkExternalProductReference",
      (c) => c.linkExternalProductReference(id, "provider%2Fkey", "external%2Bkey", options),
      "PUT",
      `${item}/external-product-references/provider%2Fkey/external%2Bkey`,
      { selectedOptions: options },
    ],
    [
      "unlinkExternalProductReference",
      (c) => c.unlinkExternalProductReference(id, "provider%2Fkey", "external%2Bkey"),
      "DELETE",
      `${item}/external-product-references/provider%2Fkey/external%2Bkey`,
    ],
    [
      "linkExternalCatalogItemReference",
      (c) => c.linkExternalCatalogItemReference(id, "provider%2Fkey", "external%2Bkey"),
      "PUT",
      `${item}/external-catalog-item-references/provider%2Fkey/external%2Bkey`,
    ],
    [
      "unlinkExternalCatalogItemReference",
      (c) => c.unlinkExternalCatalogItemReference(id, "provider%2Fkey", "external%2Bkey"),
      "DELETE",
      `${item}/external-catalog-item-references/provider%2Fkey/external%2Bkey`,
    ],
  ];

  it.each(requests)("%s preserves its wire contract", async (_name, call, method, path, body) => {
    const answer = { result: "synthetic" };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      Response.json(answer, {
        headers: { "Chase-Sets-Consistency": "eventual", "Chase-Sets-Commit-Position": "42" },
      }),
    );
    const headers = vi.fn(() => ({ "x-test": "synthetic" }));
    const client = createCatalogApiClient({ baseUrl: base + "/", fetch, headers, credentials: "same-origin" });
    const returned = await call(client);
    expect(returned).toEqual(answer);
    expect(getResponseMetadata(returned)?.consistency).toMatchObject({ mode: "eventual", commitPosition: "42" });
    expect(headers).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expectRequest(fetch.mock.calls[0]!, method, path, body);
  });

  const confirms: readonly [
    name: string,
    call: (client: Client, options: Parameters<Client["confirmBulkRemoveDrafts"]>[1]) => Promise<unknown>,
    path: string,
    body: object,
  ][] = [
    [
      "publish",
      (c, opts) => c.confirmBulkPublishCatalogItems(selection.ids, opts),
      "/items/bulk-publish/confirm",
      { itemIds: selection.ids },
    ],
    [
      "lifecycle",
      (c, opts) => c.confirmBulkCatalogItemLifecycle("archive", selection, opts),
      "/items/bulk-lifecycle/confirm",
      { action: "archive", selection },
    ],
    [
      "edit",
      (c, opts) => c.confirmBulkCatalogItemEdit(operation, selection, opts),
      "/items/bulk-edit/confirm",
      { operation, selection },
    ],
    [
      "remove drafts",
      (c, opts) => c.confirmBulkRemoveDrafts(selection, opts),
      "/items/bulk-remove-drafts/confirm",
      { selection },
    ],
  ];

  function snapshot(status: "queued" | "completed" | "failed") {
    return {
      jobId: "job /%",
      status,
      progress: { phase: status, completed: status === "completed" ? 1 : 0, total: 1, currentName: null, status: null },
      result: status === "completed" ? { finished: true } : null,
      errorMessage: status === "failed" ? "Synthetic job fault." : null,
    };
  }

  it.each(confirms)(
    "%s confirm follows the authoring job and preserves progress, abort and error",
    async (_name, call, path, body) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json(snapshot("queued"), { status: 202 }))
        .mockResolvedValueOnce(new Response(`id: 1\nevent: status\ndata: ${JSON.stringify(snapshot("completed"))}\n\n`))
        .mockResolvedValueOnce(Response.json(snapshot("queued"), { status: 202 }))
        .mockResolvedValueOnce(Response.json(snapshot("failed"), { status: 202 }));
      const client = createCatalogApiClient({
        baseUrl: base + "/",
        fetch,
        headers: { "x-test": "synthetic" },
        credentials: "same-origin",
      });
      const onProgress = vi.fn();
      const { signal } = new AbortController();
      await expect(call(client, { onProgress, signal })).resolves.toEqual({ finished: true });
      expect(fetch).toHaveBeenCalledTimes(2);
      expectRequest(fetch.mock.calls[0]!, "POST", path, body);
      expectRequest(fetch.mock.calls[1]!, "GET", "/bulk-authoring-jobs/job%20%2F%25/events");
      expect(fetch.mock.calls[1]![1]).toMatchObject({ signal, headers: { accept: "text/event-stream" } });
      expect(onProgress.mock.calls.map(([p]) => p)).toEqual([
        snapshot("queued").progress,
        snapshot("completed").progress,
      ]);

      await expect(call(client, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
      expect(fetch).toHaveBeenCalledTimes(3);
      await expect(call(client, {})).rejects.toThrow("Synthetic job fault.");
      expect(fetch).toHaveBeenCalledTimes(4);
    },
  );

  it("preserves request-bound forwarding and error identity on both owners", async () => {
    const publication = {
      error: {
        code: "publication-precondition",
        reason_code: "publication-precondition",
        missingFieldIds: ["fld_synthetic"],
        message: "Missing field.",
      },
    };
    const contents = { error: { code: "conflict", message: "Stale contents version." } };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(publication, { status: 409 }))
      .mockResolvedValueOnce(Response.json(contents, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("CHASE_SETS_INTERNAL_API_ORIGIN", "https://api.synthetic.test");
    const headers = {
      origin: "https://admin.synthetic.test",
      "sec-fetch-site": "same-origin",
      cookie: "session=synthetic",
      authorization: "Bearer synthetic",
    };
    const client = createCatalogRequestApiClient(new Request(`${headers.origin}/catalog/items`, { headers }));
    const publishRequest = client.publishCatalogItem(id);
    expect(CatalogItemPublicationApiError).toBe(OwnedPublicationApiError);
    await expect(publishRequest).rejects.toBeInstanceOf(OwnedPublicationApiError);
    await expect(publishRequest).rejects.toMatchObject({
      status: 409,
      body: publication,
      message: publication.error.message,
      code: "publication-precondition",
      readiness: "precondition",
      missingTokens: [],
      missingFieldIds: ["fld_synthetic"],
    });
    const removeRequest = client.removeProductContents(contentId, remove);
    await expect(removeRequest).rejects.toBeInstanceOf(ApiError);
    await expect(removeRequest).rejects.toMatchObject({ status: 409, body: contents, message: contents.error.message });
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method, init?.credentials])).toEqual([
      [base + item + "/publish", "POST", "include"],
      [base + container, "DELETE", "include"],
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(Object.fromEntries(new Headers(init?.headers))).toMatchObject({
        ...headers,
        "chase-sets-read-target-context": "catalog",
        "x-forwarded-host": "admin.synthetic.test",
        "x-forwarded-proto": "https",
      });
    }
  });
});
