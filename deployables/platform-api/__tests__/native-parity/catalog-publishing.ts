import type { Bench } from "./bench";
import { id } from "./callers";
import { ids } from "./catalog-authored";
import { bothAtOnce, changing, heldStream, inTurn } from "./catalog-changes";
import { blueprint, category, field, item, referenceRecord } from "./catalog-fixtures";
import { sides } from "./databases";

/** Publishes items, and asks before and after what stands in the way of it. */
export async function publishing(bench: Bench) {
  const { compare, at, databases } = bench;
  const change = changing(bench);
  const publish = (name: string, status: number, itemId: string, body: unknown = {}, door?: "back") =>
    change(`published: ${name}`, status, ["POST", `/items/${itemId}/publish`], body, door ? { door } : {});
  /** How an item and the preview of its publication tell that it could be published. */
  const told = async (name: string, itemId: string) => {
    // The projection has no row of an item whose set it cannot read.
    const status = itemId === unread ? 404 : 200;
    await compare.same(`${name}: the item`, status, at(`/items/${itemId}`, "platform admin"));
    await previewed(name, [itemId]);
  };
  const previewed = (name: string, itemIds: readonly string[]) =>
    compare.same(
      `${name}: the preview`,
      200,
      at("/items/bulk-publish/preview", "platform admin", { method: "POST", body: { selection: { ids: itemIds } } }),
    );
  let unread = "";
  /** Changes what an item is shown as, behind everyone's back. */
  const meddle = async (itemId: string, sql: string) => {
    for (const side of sides) {
      const { rowCount } = await databases
        .on(side, "catalog")
        .query(`UPDATE catalog_item_display_identities SET ${sql} WHERE catalog_item_id = $1`, [itemId]);
      compare.note(`${side}: ${sql}`, rowCount === 1 ? null : `changed ${rowCount}`);
    }
  };
  let n = 860;
  /** A draft with all its Blueprint asks for. It is at version 4. Without a title of its own it has its id for one. */
  const drafted = async (name: string, set: unknown = "Base Set", about: object = {}, titled = true) => {
    const itemId = id("cat", (n += 1));
    const made = { itemId, title: titled ? name : itemId, subtitle: `Of ${name}`, ...about };
    await change(`${name}: created`, 201, ["POST", "/items"], made);
    await change(`${name}: a blueprint`, 200, ["POST", `/items/${itemId}/blueprint`], {
      blueprintId: blueprint.active,
    });
    for (const [fieldId, value] of [
      [field.active, set],
      [field.draft, 7],
    ] as const)
      await change(`${name}: ${fieldId}`, 200, ["PUT", `/items/${itemId}/fields/${fieldId}`], { value });
    return itemId;
  };

  const bare = id("cat", 860);
  await publish("before it is there", 400, bare);
  await change("a bare item", 201, ["POST", "/items"], { itemId: bare, title: "Bare" });
  await publish("without a blueprint", 409, bare);
  for (const blueprintId of [blueprint.draft, blueprint.deprecated, blueprint.archived, blueprint.missing]) {
    await change(`a bare item gets ${blueprintId}`, 200, ["POST", `/items/${bare}/blueprint`], { blueprintId });
    await publish(`with ${blueprintId}`, 409, bare);
  }
  await change("a bare item gets one in use", 200, ["POST", `/items/${bare}/blueprint`], {
    blueprintId: blueprint.active,
  });
  await publish("without the values it needs", 409, bare);
  await change("a bare item gets one value", 200, ["PUT", `/items/${bare}/fields/${field.draft}`], { value: null });
  await publish("without one of the values it needs", 409, bare);
  await bench.sync();
  await told("without one of the values it needs", bare);

  const whole = await drafted("Whole");
  await publish("before anything shows it", 409, whole);
  await bench.sync();
  await told("when all is there", whole);
  await change("a new title", 200, ["PUT", `/items/${whole}/metadata`], { title: "Whole, later" });
  await publish("when its row is behind", 409, whole);
  await bench.sync();
  for (const expectedVersion of [null, -1, 1.5, "5", "", "ANY", true, [5]])
    await publish(`the version ${JSON.stringify(expectedVersion)}`, 400, whole, { expectedVersion });
  for (const expectedVersion of ["no_stream", 0, 4, 6])
    await publish(`the version ${expectedVersion}`, 409, whole, { expectedVersion });
  await publish("the version it has", 200, whole, { expectedVersion: 5 });
  await publish("again", 400, whole);
  await publish("again, with the version it had", 400, whole, { expectedVersion: 5 });
  await bench.sync();
  await told("when it is published", whole);

  const [any, plain, behind, twice] = [
    await drafted("Any"),
    await drafted("Listed", { referenceId: referenceRecord.deprecated, typeKey: "set", key: "jungle" }),
    await drafted("Behind"),
    await drafted("Twice"),
  ];
  const [empty, blank, outdated, moved, broken, old] = [
    await drafted("Empty", null),
    await drafted("Blank", " "),
    await drafted("Outdated"),
    await drafted("Moved", { referenceId: referenceRecord.missing, typeKey: "set", key: "none" }),
    await drafted("Broken"),
    await drafted("Of old"),
  ];
  const [bereft, unknown, held, tagged] = [
    await drafted("Bereft", null),
    await drafted("Unknown"),
    await drafted("Held"),
    await drafted("Tagged"),
  ];
  const [untitled, renamed] = [
    await drafted("Untitled", "Base Set", {}, false),
    await drafted("Renamed", "Base Set", {}, false),
  ];
  const abroad = await drafted("Abroad", "Base Set", {
    languageCode: "ja",
    title: { defaultLocale: "en", values: { en: "Abroad", ja: "\u6d77\u5916" } },
  });
  const assigned = at(`/items/${abroad}/categories/${category.active}`, "platform admin", { method: "POST" });
  await compare.same("Abroad: a category", 201, assigned, { relayed: true });
  unread = await drafted("Unread", { referenceId: referenceRecord.active, typeKey: "set", key: "base" });
  await bench.sync();
  await meddle(outdated, "display_identity_hash = 'another', title = 'Another'");
  await meddle(moved, "display_template_key = NULL, subtitle = 'Another'");
  await meddle(broken, 'missing_tokens = \'["b", "a"]\'');
  await meddle(old, "resolver_version = 2");
  await meddle(bereft, "title = 'Another'");
  await meddle(held, "title = 'Another'");
  await meddle(unknown, "language_code = 'xx'");
  await meddle(renamed, "title = 'Another'");
  const drafts = {
    any,
    plain,
    empty,
    blank,
    outdated,
    moved,
    broken,
    old,
    bereft,
    unknown,
    held,
    tagged,
    abroad,
    untitled,
    renamed,
  };
  for (const [name, itemId] of Object.entries({ ...drafts, unread })) await told(name, itemId);
  const some = [item.full, plain, bare, item.archived, empty, whole, outdated, unknown, abroad, item.missing, broken];
  await previewed("many", [...some, plain]);
  await previewed("many, one of which nobody can read", [...some, unread]);
  await publish("any version", 200, any, { expectedVersion: "any" });
  await publish("a list for a body", 200, plain, []);
  await publish("at the other host", 200, behind, {}, "back");
  await publish("of a set whose events make no sense", 409, unread);
  await publish("with a value that is nothing", 409, empty);
  await publish("with a blank value", 409, blank);
  await publish("shown as it is not", 200, outdated);
  await publish("shown as it is not, of a set that is not there", 200, moved);
  await publish("shown in a way nobody can read", 409, broken);
  await publish("shown by old rules", 409, old);
  await publish("shown as it is not, with a value that is nothing", 409, bereft);
  await publish("not shown at all", 409, unknown);
  await publish("in another language and a category", 200, abroad);
  await publish("with its id for a title", 200, untitled);
  await publish("with its id for a title, shown as it is not", 200, renamed);
  const asked = (itemId: string) => at(`/items/${itemId}/publish`, "platform admin", { method: "POST", body: {} });
  await inTurn(
    bench,
    "published while what it is shown as moves",
    ["UPDATE catalog_item_display_identities SET title = 'A third' WHERE catalog_item_id = $1", held],
    [["front", 409, asked(held)]],
  );
  await publish("once nothing moves", 200, held);
  const tags = { method: "PUT", body: { tags: ["meanwhile"] } } as const;
  await inTurn(bench, "published while it gets a tag", heldStream(`catalog.item-${tagged}`), [
    ["back", 200, at(`/items/${tagged}/tags`, "platform admin", tags)],
    ["front", 409, asked(tagged)],
  ]);
  await bothAtOnce(bench, `catalog.item-${twice}`, asked(twice));

  for (const which of ["full", "kept", "archived", "retired", "removed", "missing"] as const)
    await publish(`when it is ${which}`, 400, item[which], { expectedVersion: 0 });
  await publish("of another kind", 400, field.active);
  for (const [name, itemId] of ids(item.pack, field.active))
    if (typeof itemId === "string" && itemId.trim())
      await publish(`with an id that is ${name}`, 400, encodeURIComponent(itemId));
  await bench.sync();
  for (const [name, itemId] of Object.entries({ ...drafts, behind, twice })) await told(`${name}, after all`, itemId);
}
