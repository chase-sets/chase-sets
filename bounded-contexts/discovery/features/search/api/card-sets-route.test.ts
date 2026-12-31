import { describe, expect, it, vi } from "vitest";
import type { DiscoveryCardSets } from "../read-model/card-sets";
import { discoveryCardSetsRoutes } from "./card-sets-route";

const answer: DiscoveryCardSets = {
  items: [
    {
      catalog_item_id: "cat_1",
      language_code: "en",
      set_name: "Lost Origin",
      set_codes: ["lor", "swsh11"],
      set_size: 196,
      release_year: 2022,
      product_line_id: "ref_pokemon",
    },
  ],
  title_sets: [{ name: "Lost Origin", product_line_id: "ref_pokemon" }],
};

describe("the sets of cards, for a title", () => {
  it("asks once for each item and answers with what is read", async () => {
    const readCardSets = vi.fn(async () => answer);
    const response = await discoveryCardSetsRoutes({ readCardSets }).request(
      "/cards/sets?catalogItemIds=cat_1,%20cat_2,,cat_1&title=Goodra%20136%2F196",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("public");
    expect(await response.json()).toEqual(answer);
    expect(readCardSets).toHaveBeenCalledExactlyOnceWith(["cat_1", "cat_2"], "Goodra 136/196");
  });

  it("bounds the items and the title", async () => {
    const readCardSets = vi.fn(async () => answer);
    const app = discoveryCardSetsRoutes({ readCardSets });
    const ids = (count: number) => Array.from({ length: count }, (_, index) => `cat_${index}`).join(",");
    for (const query of ["", "?catalogItemIds=", "?catalogItemIds=,%20", `?catalogItemIds=${ids(51)}`]) {
      const refused = await app.request(`/cards/sets${query}`);
      expect(refused.status, query).toBe(400);
      expect(await refused.json()).toMatchObject({ error: { code: "validation_failed" } });
    }
    expect(readCardSets).not.toHaveBeenCalled();
    expect((await app.request(`/cards/sets?catalogItemIds=${ids(50)}&title=${"a".repeat(300)}`)).status).toBe(200);
    expect(readCardSets).toHaveBeenCalledExactlyOnceWith(expect.any(Array), "a".repeat(256));
  });
});
