import { describe, expect, it } from "vitest";
import { showsOperatorPicture } from "./operator-picture";

type Evidence = Parameters<typeof showsOperatorPicture>[1];
type Event = Readonly<{ eventType: string; payload: unknown }>;

const address = (...imageUrls: string[]): Event => ({
  eventType: "catalog.catalog-item.image-urls-set",
  payload: { imageUrls },
});
const stored = (...names: string[]): Event => ({
  eventType: "catalog.catalog-item.product-asset-sets-set",
  payload: {
    productAssetSets: names.map((name) => ({
      source: { publicUrl: `${name}/source` },
      variants: [{ publicUrl: `${name}/thumbnail` }, { publicUrl: `${name}/detail` }],
    })),
  },
});
const named = { eventType: "catalog.catalog-item.tags-set", payload: { tags: [] } };

function shows(history: readonly Event[], planned: readonly Event[] = [], baselineVersion = 0): boolean {
  return showsOperatorPicture("cat_a", {
    histories: new Map([["catalog.item-cat_a", history]]),
    bindings: new Map([["key", { execution: { baselineVersion, batches: planned.map((event) => [event]) } }]]),
    sources: new Map([
      ["record", { revisions: [{ normalized: { imageUrls: ["provider/old"] } }, { normalized: null }] }],
    ]),
  } as unknown as Evidence);
}

describe("showsOperatorPicture", () => {
  it.each<[string, readonly Event[], boolean]>([
    ["no address yet", [named], false],
    ["an address of the picture a promotion stored", [address("a/detail"), stored("a")], false],
    ["an address of an earlier stored picture", [address("a/detail"), stored("a"), stored("b")], false],
    ["an address an earlier revision of the record named", [address("provider/old"), named], false],
    ["an operator's address", [address("a/detail"), stored("a"), address("own")], true],
    ["an operator's address, then a stored picture", [address("own"), stored("a")], true],
    [
      "an operator's address beside the stored one",
      [address("a/detail"), stored("a"), address("a/detail", "own")],
      true,
    ],
    ["a promotion's address after an operator's", [address("own"), address("a/detail"), stored("a")], false],
    ["a card that never had a picture", [address(), named], false],
    ["an address a promotion took away", [address("a/detail"), stored("a"), address(), stored()], false],
    ["an address an operator took away", [address("a/detail"), stored("a"), address()], true],
    ["the same, then the stored picture made again", [address("a/detail"), stored("a"), address(), stored("a")], true],
  ])("%s", (_name, history, expected) => {
    expect(shows(history)).toBe(expected);
  });

  it("leaves the choice to a plan that stopped halfway, and only to that one", () => {
    const history = [address("a/detail"), stored("a"), address()];
    const plan = [address(), stored()];
    expect(shows(history, plan, 2)).toBe(false);
    expect(shows(history, [named, named], 2)).toBe(true);
    expect(shows([...history, named], plan, 2)).toBe(true);
  });
});
