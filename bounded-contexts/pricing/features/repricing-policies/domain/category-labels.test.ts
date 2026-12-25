import { describe, expect, it } from "vitest";
import { labelCategories, type CatalogCategoryNode } from "./category-labels";

const node = (id: string, name: string, parentId: string | null = null, status = "active"): CatalogCategoryNode => ({
  id,
  name,
  parentId,
  status,
});
const labels = (nodes: readonly CatalogCategoryNode[], listed = nodes) =>
  Object.fromEntries(labelCategories(listed, nodes).map(({ id, label }) => [id, label]));

const pokemon = node("pokemon", "Pokemon TCG");
const magic = node("magic", "Magic: The Gathering");

describe("labelCategories", () => {
  it("leaves a name no other category has alone, and still says where it is", () => {
    expect(
      labelCategories([node("singles", "Singles", "pokemon")], [node("singles", "Singles", "pokemon"), pokemon]),
    ).toEqual([expect.objectContaining({ id: "singles", name: "Singles", label: "Singles", path: ["Pokemon TCG"] })]);
  });

  it("puts the game before a name two games share, whatever its case or its parent's name", () => {
    expect(
      labels([
        pokemon,
        magic,
        node("p-singles", "Singles", "pokemon"),
        node("m-singles", "singles", "magic"),
        node("p-sealed", "Sealed Products", "pokemon"),
        node("m-sealed", "Sealed Products", "magic"),
        node("p-boxes", "Booster Boxes", "p-sealed"),
        node("m-boxes", "Booster Boxes", "m-sealed"),
      ]),
    ).toEqual({
      pokemon: "Pokemon TCG",
      magic: "Magic: The Gathering",
      "p-singles": "Pokemon TCG Singles",
      "m-singles": "Magic: The Gathering singles",
      "p-sealed": "Pokemon TCG Sealed Products",
      "m-sealed": "Magic: The Gathering Sealed Products",
      "p-boxes": "Pokemon TCG Booster Boxes",
      "m-boxes": "Magic: The Gathering Booster Boxes",
    });
  });

  it("gives the whole path when one game has the name twice", () => {
    const nodes = [
      pokemon,
      node("english", "English", "pokemon"),
      node("japanese", "Japanese", "pokemon"),
      node("e-boxes", "Booster Boxes", "english"),
      node("j-boxes", "Booster Boxes", "japanese"),
    ];
    expect(labels(nodes)).toMatchObject({
      "e-boxes": "Pokemon TCG / English / Booster Boxes",
      "j-boxes": "Pokemon TCG / Japanese / Booster Boxes",
    });
  });

  it("names a parent that is archived, and does without a missing one", () => {
    const listed = [node("p", "Singles", "old"), node("m", "Singles", "magic"), node("lost", "Singles", "gone")];
    expect(labels([...listed, node("old", "Old Game", null, "archived"), magic], listed)).toEqual({
      p: "Old Game Singles",
      m: "Magic: The Gathering Singles",
      lost: "Singles",
    });
  });

  it("ends at a parent already passed", () => {
    const nodes = [node("a", "Singles", "b"), node("b", "Boxes", "a"), node("self", "Singles", "self")];
    expect(labels(nodes)).toEqual({ a: "Boxes Singles", b: "Boxes", self: "Singles" });
  });

  it("numbers what still reads the same in id order, past a name already taken", () => {
    const listed = [
      node("c", "Singles"),
      node("a", "Singles"),
      node("b", "SINGLES"),
      node("d", "Singles 2"),
      node("e", "Packs", "pokemon"),
      node("f", "Packs", "pokemon"),
    ];
    expect(labels([...listed, pokemon], listed)).toEqual({
      a: "Singles #1",
      b: "SINGLES #3",
      c: "Singles #4",
      d: "Singles 2",
      e: "Pokemon TCG Packs #1",
      f: "Pokemon TCG Packs #2",
    });
  });

  it("numbers a category whose own name is another's label", () => {
    const nodes = [
      pokemon,
      magic,
      node("p-singles", "Singles", "pokemon"),
      node("m-singles", "Singles", "magic"),
      node("own", "Pokemon TCG Singles"),
    ];
    expect(new Set(Object.values(labels(nodes))).size).toBe(nodes.length);
    expect(labels(nodes)).toMatchObject({ own: "Pokemon TCG Singles #1", "p-singles": "Pokemon TCG Singles #2" });
  });

  it("lists by label", () => {
    const nodes = [
      pokemon,
      magic,
      node("p", "Singles", "pokemon"),
      node("m", "Singles", "magic"),
      node("b", "Binders"),
    ];
    expect(labelCategories(nodes, nodes).map(({ label }) => label)).toEqual([
      "Binders",
      "Magic: The Gathering",
      "Magic: The Gathering Singles",
      "Pokemon TCG",
      "Pokemon TCG Singles",
    ]);
  });

  it("keeps bare names, unnumbered and marked as unplaced, without Catalog's answer", () => {
    const listed = [node("p", "Singles"), node("m", "Singles"), node("b", "Binders")];
    expect(labelCategories(listed, null)).toEqual([
      { ...node("b", "Binders"), path: null, label: "Binders" },
      { ...node("m", "Singles"), path: null, label: "Singles" },
      { ...node("p", "Singles"), path: null, label: "Singles" },
    ]);
  });
});
