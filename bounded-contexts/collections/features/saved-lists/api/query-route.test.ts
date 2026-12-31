import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { CollectionsApiEnv } from "../../../api";
import { buildCollectionsApi } from "../../../api";
import { SavedListChangedError, SavedListPageCursorError, SavedListQueryError } from "../read-model/queries";

function appWithActor(
  readModels: Record<string, unknown>,
  accountId = "acc_owner",
  permissions: readonly string[] = ["accounts.view"],
) {
  const root = new Hono<CollectionsApiEnv>();
  root.use("*", async (c, next) => {
    c.set("actor", { accountId, permissions });
    await next();
  });
  root.route(
    "/",
    buildCollectionsApi({
      savedListReadModels: readModels,
    } as never),
  );
  return root;
}

describe("Saved List query API", () => {
  it("returns a separate My Collection Saved Lists module with account-scoped filters", async () => {
    const loadMyCollectionModule = vi.fn(async () => ({
      contractVersion: 1,
      kind: "saved-lists",
      savedLists: { items: [], total: 0, nextCursor: null },
    }));
    const app = appWithActor({ loadMyCollectionModule, loadDetail: vi.fn() });

    const response = await app.request("/saved-lists?search=dragon&visibility=private,unlisted&lifecycle=all&limit=50");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contractVersion: 1,
      kind: "saved-lists",
      savedLists: { items: [], total: 0, nextCursor: null },
    });
    expect(loadMyCollectionModule).toHaveBeenCalledWith({
      ownerAccountId: "acc_owner",
      search: "dragon",
      visibilities: ["private", "unlisted"],
      lifecycle: "all",
      cursor: undefined,
      limit: 50,
    });
  });

  it("does not disclose another account's detail existence", async () => {
    const loadDetail = vi.fn(async () => null);
    const app = appWithActor({ loadMyCollectionModule: vi.fn(), loadDetail });

    const response = await app.request("/saved-lists/svl_private");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: "not_found" } });
    expect(loadDetail).toHaveBeenCalledWith({
      ownerAccountId: "acc_owner",
      listId: "svl_private",
      cursor: undefined,
      limit: undefined,
    });
  });

  it("reads a page of a List's lines", async () => {
    const loadDetail = vi.fn(async () => ({ listId: "svl_owned", lines: [], nextCursor: null }));
    const app = appWithActor({ loadMyCollectionModule: vi.fn(), loadDetail });

    const response = await app.request("/saved-lists/svl_owned?limit=20&cursor=next");

    expect(response.status).toBe(200);
    expect(loadDetail).toHaveBeenCalledWith({
      ownerAccountId: "acc_owner",
      listId: "svl_owned",
      cursor: "next",
      limit: 20,
    });
    for (const limit of ["0", "-1", "1.5", "x", ""]) {
      const refused = await app.request(`/saved-lists/svl_owned?limit=${limit}`);
      expect(refused.status, limit).toBe(400);
      expect(await refused.json()).toEqual({ error: { code: "invalid_query" } });
    }
    expect(loadDetail).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new SavedListPageCursorError(), 400, "invalid_cursor"],
    [new SavedListChangedError(), 409, "list_changed"],
  ] as const)("says why a List's next page cannot be read: %s", async (error, status, code) => {
    const loadDetail = vi.fn().mockRejectedValue(error);
    const app = appWithActor({ loadMyCollectionModule: vi.fn(), loadDetail });

    const response = await app.request("/saved-lists/svl_owned?cursor=next");

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { code } });
  });

  it("rejects invalid filters and cursors with localized-client error codes", async () => {
    const loadMyCollectionModule = vi.fn(async () => {
      throw new SavedListQueryError();
    });
    const app = appWithActor({ loadMyCollectionModule, loadDetail: vi.fn() });

    expect((await app.request("/saved-lists?visibility=shared")).status).toBe(400);
    const cursorResponse = await app.request("/saved-lists?cursor=broken");
    expect(cursorResponse.status).toBe(400);
    expect(await cursorResponse.json()).toEqual({ error: { code: "invalid_cursor" } });
  });

  it("refuses a search the database cannot hold before it reads", async () => {
    const loadMyCollectionModule = vi.fn();
    const app = appWithActor({ loadMyCollectionModule, loadDetail: vi.fn() });

    const response = await app.request("/saved-lists?search=a%00b");

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "invalid_query" } });
    expect(loadMyCollectionModule).not.toHaveBeenCalled();
  });

  it("requires the host to provide an authenticated actor", async () => {
    const app = buildCollectionsApi({
      savedListReadModels: { loadMyCollectionModule: vi.fn(), loadDetail: vi.fn() },
    } as never);

    const response = await app.request("/saved-lists");

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: "authentication_required" } });
  });

  it.each(["/saved-lists", "/saved-lists/svl_owned"])("requires accounts.view for %s", async (path) => {
    const loadMyCollectionModule = vi.fn();
    const loadDetail = vi.fn();
    const app = appWithActor({ loadMyCollectionModule, loadDetail }, "acc_owner", ["orders.view"]);

    const response = await app.request(path);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "authorization_forbidden" } });
    expect(loadMyCollectionModule).not.toHaveBeenCalled();
    expect(loadDetail).not.toHaveBeenCalled();
  });
});
