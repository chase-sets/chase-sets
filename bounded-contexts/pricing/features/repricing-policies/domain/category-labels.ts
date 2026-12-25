// Issue: https://github.com/chase-sets/chase-sets/issues/11999

/** A Catalog category as its place in the tree needs it. */
export type CatalogCategoryNode = Readonly<{ id: string; name: string; parentId: string | null; status: string }>;

/** Catalog's categories for these ids and every category above them, each once. */
export type CatalogCategoryAncestryReader = (categoryIds: readonly string[]) => Promise<readonly CatalogCategoryNode[]>;

export type CategoryLabel = Readonly<{
  /** The names of the categories above it, its game first; null when Catalog could not be read. */
  path: readonly string[] | null;
  /** What a seller reads: no two categories of one list have the same, unless `path` is null. */
  label: string;
}>;

/** A name as its words, so two that differ only in case or punctuation are one name. */
function words(name: string): string {
  return name
    .toLowerCase()
    .split(/[^\p{Alphabetic}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");
}

/** The names above a category, its game first. A parent not returned, or one already passed, ends the walk. */
function namesAbove(id: string, nodes: ReadonlyMap<string, CatalogCategoryNode>): string[] {
  const passed = new Set([id]);
  const names: string[] = [];
  let parent = nodes.get(nodes.get(id)?.parentId ?? "");
  while (parent && !passed.has(parent.id)) {
    passed.add(parent.id);
    names.unshift(parent.name);
    parent = nodes.get(parent.parentId ?? "");
  }
  return names;
}

function countBy(keys: readonly string[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

/**
 * Tells categories with the same name apart, in the marketplace's words: the name alone when no
 * other category has it, "Pokemon TCG Singles" when its game is enough, and otherwise the whole path,
 * "Pokemon TCG / English / Booster Boxes". Labels that still read the same are numbered in id order.
 * Without Catalog's answer (null) each keeps its bare name: a number would look like an identity and
 * stand for another category than the label read a moment before.
 */
export function labelCategories<T extends Readonly<{ id: string; name: string }>>(
  categories: readonly T[],
  ancestry: readonly CatalogCategoryNode[] | null,
): (T & CategoryLabel)[] {
  if (!ancestry)
    return categories.map((category) => ({ ...category, path: null, label: category.name })).sort(byLabelThenId);
  const nodes = new Map(ancestry.map((node) => [node.id, node]));
  const placed = categories.map((category) => {
    const path = namesAbove(category.id, nodes);
    const name = words(category.name);
    return { category, path, name, inGame: JSON.stringify([path[0] === undefined ? null : words(path[0]), name]) };
  });
  const byName = countBy(placed.map(({ name }) => name));
  const byGame = countBy(placed.map(({ inGame }) => inGame));
  const labelled = placed.map(({ category, path, name, inGame }) => {
    const beside = byName.get(name) === 1 ? [] : byGame.get(inGame) === 1 ? path.slice(0, 1) : path;
    return { ...category, path, label: [...beside, category.name].join(beside.length > 1 ? " / " : " ") };
  });
  const labelCounts = countBy(labelled.map(({ label }) => words(label)));
  const isShared = ({ label }: CategoryLabel) => labelCounts.get(words(label)) !== 1;
  const taken = new Set(labelled.map(({ label }) => words(label)));
  const numbered = new Map<string, string>();
  for (const { id, label } of labelled.filter(isShared).sort((a, b) => (a.id < b.id ? -1 : 1))) {
    let number = 1;
    while (taken.has(words(`${label} #${number}`))) number += 1;
    numbered.set(id, `${label} #${number}`);
    taken.add(words(`${label} #${number}`));
  }
  return labelled
    .map((category) => ({ ...category, label: numbered.get(category.id) ?? category.label }))
    .sort(byLabelThenId);
}

type Labelled = Readonly<{ id: string; label: string }>;

function byLabelThenId(a: Labelled, b: Labelled): number {
  return a.label.localeCompare(b.label, "en") || (a.id < b.id ? -1 : 1);
}
