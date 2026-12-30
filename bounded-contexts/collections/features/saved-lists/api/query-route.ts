import { Hono } from "hono";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import type { SavedListId, SavedListLifecycleState, SavedListVisibility } from "../domain/contracts";
import { SavedListChangedError, SavedListPageCursorError, SavedListQueryError } from "../read-model/queries";
import type { SavedListReadModelServices } from "../read-model/runtime";
import type { CollectionsApiEnv } from "../../../api";
import { requireAccess } from "./account-access";

const visibilities = new Set<SavedListVisibility>(["private", "unlisted", "public"]);
const lifecycles = new Set<SavedListLifecycleState | "all">(["active", "archived", "all"]);

export function savedListQueryRoutes(services: SavedListReadModelServices) {
  const app = new Hono<CollectionsApiEnv>();

  app.get("/", async (c) => {
    const access = requireAccess(c);
    if (access.response) return access.response;
    const parsed = parseSummaryQuery(c.req.query());
    if (!parsed.ok) {
      return c.json({ error: { code: "invalid_query" } }, 400);
    }

    try {
      return c.json(
        await services.loadMyCollectionModule({
          ownerAccountId: access.actor.accountId as AccountId,
          ...parsed.value,
        }),
      );
    } catch (error) {
      if (error instanceof SavedListQueryError) {
        return c.json({ error: { code: "invalid_cursor" } }, 400);
      }
      throw error;
    }
  });

  app.get("/:listId", async (c) => {
    const access = requireAccess(c);
    if (access.response) return access.response;
    const limit = parseLimit(c.req.query("limit"));
    if (!limit.ok) {
      return c.json({ error: { code: "invalid_query" } }, 400);
    }

    try {
      const savedList = await services.loadDetail({
        ownerAccountId: access.actor.accountId as AccountId,
        listId: c.req.param("listId") as SavedListId,
        cursor: c.req.query("cursor"),
        limit: limit.value,
      });
      if (!savedList) {
        return c.json({ error: { code: "not_found" } }, 404);
      }
      return c.json({ contractVersion: 1 as const, savedList });
    } catch (error) {
      if (error instanceof SavedListPageCursorError) {
        return c.json({ error: { code: "invalid_cursor" } }, 400);
      }
      // Whoever reads the List starts again from its first page.
      if (error instanceof SavedListChangedError) {
        return c.json({ error: { code: "list_changed" } }, 409);
      }
      throw error;
    }
  });

  return app;
}

function parseLimit(value: string | undefined) {
  const limit = value === undefined ? undefined : Number(value);
  return limit !== undefined && (!Number.isInteger(limit) || limit <= 0)
    ? { ok: false as const }
    : { ok: true as const, value: limit };
}

function parseSummaryQuery(query: Record<string, string>) {
  const visibilityValues = query.visibility
    ? query.visibility
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
    : [];
  if (visibilityValues.some((value) => !visibilities.has(value as SavedListVisibility))) {
    return { ok: false as const };
  }

  // PostgreSQL holds no NUL in a text.
  if (query.search?.includes("\0")) {
    return { ok: false as const };
  }

  const lifecycle = query.lifecycle?.trim() || "active";
  if (!lifecycles.has(lifecycle as SavedListLifecycleState | "all")) {
    return { ok: false as const };
  }

  const limit = parseLimit(query.limit);
  if (!limit.ok) {
    return { ok: false as const };
  }

  return {
    ok: true as const,
    value: {
      search: query.search,
      visibilities: visibilityValues as SavedListVisibility[],
      lifecycle: lifecycle as SavedListLifecycleState | "all",
      cursor: query.cursor,
      limit: limit.value,
    },
  };
}
