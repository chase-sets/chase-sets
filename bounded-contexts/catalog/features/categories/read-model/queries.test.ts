import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { listCategoriesWithAncestors } from "./queries";

describe("listCategoriesWithAncestors", () => {
  it("reads every id asked for in one query, each once, and asks nothing without an id", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const db = { query } as unknown as PgQueryable;

    await expect(listCategoriesWithAncestors(db, [])).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();

    await listCategoriesWithAncestors(db, ["ctg_a", "ctg_b", "ctg_a"]);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.any(String), [["ctg_a", "ctg_b"], 16]);
  });
});
