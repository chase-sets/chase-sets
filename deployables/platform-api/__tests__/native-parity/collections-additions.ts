import type { Bench } from "./bench";
import { id } from "./callers";
import { configured, items, lists, options, plain } from "./collections-fixtures";
import type { Ask } from "./compare";

const path = "/account/list-additions";
let asked = 0;

/** A new addition of one card to the binder, with ids of its own. */
export function addition(change: Readonly<Record<string, unknown>> = {}) {
  asked += 1;
  return {
    destination: { kind: "existing", listId: lists.binder },
    addCommandId: id("slc", 10_000 + asked),
    lineId: id("sll", 10_000 + asked),
    product: plain(10),
    trackedQuantity: 1,
    sourceSurface: "search",
    ...change,
  };
}

/** The trace one caller was already in. */
export const callersTrace = "4bf92f3577b34da6a3ce929d0e0e4736";

/** A list that does not exist yet. */
export const newList = (n: number, title: unknown = `New list ${n}`) => ({
  kind: "new",
  listId: id("svl", 500 + n),
  createCommandId: id("slc", 500 + n),
  title,
});

/** A Product goes on a list: first, again, and in every way it may not. */
export async function additions(bench: Bench) {
  const { compare, at } = bench;
  const add = (body: unknown, more: Omit<Ask, "path"> = {}) => at(path, "owner", { method: "POST", body, ...more });
  const same = (name: string, status: number, body: unknown, more: Omit<Ask, "path"> = {}) =>
    compare.same(name, status, add(body, more));

  const first = addition({ trackedQuantity: 2, sourceSurface: "item-detail" });
  await same("a new line", 200, first);
  await same("the same request again", 200, first);
  await compare.same("the same request at the other host", 200, add(first), { door: "back" });
  await same("the same request from another surface", 200, { ...first, sourceSurface: "search" });
  await same("the same command for another quantity", 400, { ...first, trackedQuantity: 3 });
  await same("the same command for another Product", 400, { ...first, product: plain(11) });
  await same("the same command for another list", 200, {
    ...addition({ product: first.product, destination: { kind: "existing", listId: lists.empty } }),
    addCommandId: first.addCommandId,
  });
  await same("a second Product", 200, addition({ product: plain(12) }));
  await same("the same Product again", 200, addition());
  await same("a caller with a trace", 200, addition({ product: plain(19) }), {
    headers: { traceparent: `00-${callersTrace}-00f067aa0ba902b7-01`, tracestate: "vendor=1" },
  });
  const behind = addition({ product: plain(13) });
  await compare.same("a new line at the other host", 200, add(behind), { door: "back" });
  await same("the other host's request again", 200, behind);
  await same("more than a line may hold", 409, addition({ product: plain(2) }));
  await same("the refused request again", 409, addition({ product: plain(2) }));

  for (const [name, status, listId] of [
    ["an archived list", 404, lists.archived],
    ["no such list", 404, id("svl", 901)],
    ["another account's list", 400, lists.stranger],
    ["no list id", 400, undefined],
    ["an empty list id", 400, ""],
    ["an id of another kind", 400, id("sll", 1)],
    ["a list id cut short", 400, lists.binder.slice(0, -1)],
    ["a list id in small letters", 400, lists.binder.toLowerCase()],
    ["a list id with spaces", 400, ` ${lists.binder}`],
    ["a list id in a list", 200, [lists.binder]],
  ] as const)
    await same(name, status, addition({ destination: { kind: "existing", listId }, product: plain(33) }));
  await lineIds(same);
  await compare.same(
    "a viewer's addition",
    200,
    at(path, "viewer", { method: "POST", body: addition({ product: plain(14) }) }),
  );
  await compare.same(
    "an agent's addition",
    200,
    at(path, "agent", { method: "POST", body: addition({ product: plain(15) }) }),
  );

  await products(same);
  await newLists(same);
  await quantities(same);
  await bodies(same);

  await bench.sync();
  for (const listId of [lists.binder, lists.empty, newList(1).listId, newList(2).listId]) {
    await compare.same(`list ${listId} after it all`, 200, at(`/saved-lists/${listId}`, "owner"));
    await compare.same(`valuation of ${listId} after it all`, 200, at(`/saved-lists/${listId}/valuation`, "owner"));
  }
  await compare.same("recent after it all", 200, at("/account/lists/recent", "owner"));
  await compare.same("saved lists after it all", 200, at("/saved-lists?limit=100&lifecycle=all", "owner"));
}

type Same = (name: string, status: number, body: unknown, more?: Omit<Ask, "path">) => Promise<unknown>;

/** The lists were made with lines 1 to 10. The binder has the first six of them. */
async function lineIds(same: Same) {
  for (const [name, status, lineId, product] of [
    ["the list has for another Product", 409, id("sll", 2), plain(34)],
    ["the list has for the same Product", 200, id("sll", 1), plain(1)],
    ["the same account's other list has", 400, id("sll", 8), plain(34)],
    ["another account's list has", 400, id("sll", 9), plain(34)],
    ["is given in a list", 200, [id("sll", 9_001)], plain(34)],
    ["is missing", 400, undefined, plain(34)],
    ["is empty", 400, "", plain(34)],
    ["is of another kind", 400, id("svl", 9_002), plain(34)],
    ["is no whole id", 400, "sll_1", plain(34)],
    ["has a digit too many", 400, `${id("sll", 9_002)}0`, plain(34)],
    ["has a letter that is no digit", 400, `${id("sll", 9_002).slice(0, -1)}U`, plain(34)],
    ["is of a time too far away", 400, id("sll", 9_002).replace("_0", "_8"), plain(34)],
    ["has a line break", 400, `${id("sll", 9_002)}\n`, plain(34)],
  ] as const)
    await same(`a line id that ${name}`, status, addition({ lineId, product }));
  await same(
    "a line id another list has, for a new list",
    400,
    addition({ destination: newList(7), lineId: id("sll", 1), product: plain(34) }),
  );
}

async function products(same: Same) {
  const { nearMint, played, foil, matte, first, reprint, finish, condition, edition } = options;
  const card = configured({ condition: nearMint, finish: foil, edition: first });
  const product = (name: string, status: number, value: unknown) =>
    same(`Product: ${name}`, status, addition({ product: value }));

  await product("archived", 409, { ...plain(1), catalogItemId: items.archived, productId: `${items.archived}::` });
  await product("removed", 409, { ...plain(1), catalogItemId: items.removed, productId: `${items.removed}::` });
  await product("missing", 404, { ...plain(1), catalogItemId: items.missing, productId: `${items.missing}::` });
  await product("draft", 503, { ...plain(1), catalogItemId: items.draft, productId: `${items.draft}::` });
  await product("without its Blueprint", 503, {
    ...plain(1),
    catalogItemId: items.withoutBlueprint,
    productId: `${items.withoutBlueprint}::`,
  });
  await product("with rules nobody can read", 503, {
    ...plain(1),
    catalogItemId: items.unreadableRules,
    productId: `${items.unreadableRules}::`,
  });

  await product("played", 200, configured({ condition: played }));
  await product("played, reprint", 200, configured({ condition: played, edition: reprint }));
  await product("near mint and foil", 200, card);
  await product("options in another order", 200, { ...card, selectedOptions: [...card.selectedOptions].reverse() });
  await product("near mint without a finish", 400, configured({ condition: nearMint }));
  await product("played with a finish", 400, configured({ condition: played, finish: matte }));
  await product("foil reprint", 400, configured({ condition: nearMint, finish: foil, edition: reprint }));
  await product("no condition", 400, configured({}));
  await product("unknown option", 400, configured({ condition: id("opt", 99) }));
  await product("option of another Dimension", 400, configured({ condition: foil }));
  await product("no options chosen", 400, { ...card, selectedOptions: [] });
  await product("another id than its options make", 400, { ...card, productId: `${items.configured}::` });
  await product("options of an item without any", 400, { ...plain(1), selectedOptions: card.selectedOptions });
  await product("the same Dimension twice", 400, {
    ...card,
    selectedOptions: [...card.selectedOptions, { dimensionId: condition, optionId: nearMint }],
  });
  await product("an unknown Dimension", 400, {
    ...card,
    selectedOptions: [...card.selectedOptions, { dimensionId: id("dim", 9), optionId: nearMint }],
  });
  await product("65 options", 400, {
    ...card,
    selectedOptions: Array.from({ length: 65 }, (_, n) => ({ dimensionId: id("dim", 100 + n), optionId: finish })),
  });
  for (const [name, value] of [
    ["nothing", null],
    ["a text", "card"],
    ["a list", []],
    ["empty", {}],
    ["another key", { ...plain(1), title: "Card 1" }],
    ["no options key", { catalogItemId: plain(1).catalogItemId, productId: plain(1).productId }],
    ["options as an object", { ...plain(1), selectedOptions: {} }],
    ["an option that is nothing", { ...card, selectedOptions: [null] }],
    [
      "an option with another key",
      { ...card, selectedOptions: [{ dimensionId: edition, optionId: first, code: "1E" }] },
    ],
    ["an option without its id", { ...card, selectedOptions: [{ dimensionId: edition }] }],
    ["an id that is a number", { ...plain(1), catalogItemId: 1 }],
    ["an id with a space", { ...plain(1), productId: `${plain(1).productId} ` }],
    ["an empty id", { ...plain(1), catalogItemId: "" }],
    ["an id with NUL", { ...plain(1), catalogItemId: "cat_\u0000", productId: "cat_\u0000::" }],
  ] as const)
    await product(name, 400, value);
}

async function newLists(same: Same) {
  const made = addition({ destination: newList(1, "  Spaces around  ") });
  await same("a new list", 200, made);
  await same("the same new list again", 200, made);
  await same("the same new list under another title", 400, { ...made, destination: newList(1, "Another title") });
  await same(
    "one more line for a new list",
    200,
    addition({ destination: newList(1, "Spaces around"), product: plain(3) }),
  );
  await same("a new list with the id of another", 400, {
    ...made,
    destination: { ...newList(1, "Spaces around"), createCommandId: id("slc", 599) },
  });
  await same(
    "a new list with a stranger's id",
    400,
    addition({ destination: { ...newList(3), listId: lists.stranger } }),
  );
  for (const [name, status, title] of [
    ["the longest title", 200, "\u00e9".repeat(120)],
    ["a title too long", 400, "x".repeat(121)],
    ["the longest title of emoji", 200, "\u{1f0a1}".repeat(60)],
    ["a title of too many emoji", 400, "\u{1f0a1}".repeat(61)],
    ["an empty title", 400, ""],
    ["a blank title", 400, " \t\n\u00a0\ufeff"],
    ["no title", 400, undefined],
    ["a title that is nothing", 400, null],
    ["half a character", 400, "half \ud83c"],
    ["NUL in a title", 400, "Binder\u0000"],
    ["a number for a title", 200, 12.5],
    ["a truth for a title", 200, true],
    ["a list for a title", 200, ["a", ["b", null], 3]],
    ["an object for a title", 200, { a: 1 }],
  ] as const) {
    const n = 10 + asked;
    await same(`new list: ${name}`, status, addition({ destination: { ...newList(n), title } }));
  }
  await same("a new list with a Product that is gone", 409, {
    ...addition({ destination: newList(4) }),
    product: { ...plain(1), catalogItemId: items.archived, productId: `${items.archived}::` },
  });
  for (const createCommandId of [undefined, "", "slc_505", id("sll", 505), ` ${id("slc", 505)}`, "slc_\u0000", 505])
    await same(
      `a new list with the command ${JSON.stringify(createCommandId)}`,
      400,
      addition({ destination: { ...newList(5), createCommandId } }),
    );
  await same("a new list with no whole id", 400, addition({ destination: { ...newList(5), listId: "svl_5" } }));
  await same("a second new list", 200, addition({ destination: newList(2), product: plain(4) }));
  for (const destination of [
    undefined,
    null,
    "new",
    [],
    {},
    { kind: "none", listId: lists.empty },
    { listId: lists.empty },
  ])
    await same(
      `destination ${JSON.stringify(destination)}`,
      destination && typeof destination === "object" && "listId" in destination ? 200 : 400,
      addition({ destination, product: plain(16) }),
    );
}

async function quantities(same: Same) {
  for (const accepted of ["3", " 7 ", "0x10", "0b11", "1e2", "4.0", true, [5], ["6"], 1.0])
    await same(
      `quantity ${JSON.stringify(accepted)}`,
      200,
      addition({ trackedQuantity: accepted, product: plain(17) }),
    );
  for (const refused of [
    undefined,
    null,
    "",
    " ",
    "three",
    "1_000",
    "1,5",
    "0x",
    "Infinity",
    "-1",
    false,
    0,
    -1,
    1.5,
    1_000_001,
    1e21,
    {},
    [],
    [1, 2],
    [[]],
  ])
    await same(`quantity ${JSON.stringify(refused)}`, 400, addition({ trackedQuantity: refused, product: plain(17) }));
}

async function bodies(same: Same) {
  const text = (change: Readonly<Record<string, unknown>> = {}) =>
    JSON.stringify(addition({ product: plain(18), ...change }));
  for (const [name, status, body] of [
    ["empty", 400, ""],
    ["cut short", 400, text().slice(0, -1)],
    ["with something after it", 400, `${text()} x`],
    ["with a comma too many", 400, text().replace(/\}$/u, ",}")],
    ["null", 400, "null"],
    ["a number", 400, "1"],
    ["a text", 400, '"text"'],
    ["a list", 400, "[]"],
    ["an empty object", 400, "{}"],
    ["with a byte order mark", 200, `\ufeff${text()}`],
    ["with space around it", 200, ` \r\n\t${text()}\n`],
    [
      "with the last of two quantities",
      200,
      text({ trackedQuantity: 9 }).replace(/^\{/u, '{"trackedQuantity":2000000,'),
    ],
    ["with a key nobody knows", 200, text({ unknown: { deep: [1] } })],
    ["with a prototype", 200, text().replace(/^\{/u, '{"__proto__":{"product":null},')],
    ["with a large number", 400, text().replace('"trackedQuantity":1', '"trackedQuantity":1e400')],
    ["with a long fraction", 200, text().replace('"trackedQuantity":1', '"trackedQuantity":1.00000000000000000001')],
  ] as const)
    await same(`body ${name}`, status, body);
  const broken = Buffer.from(text({ destination: newList(6, "Broken ? title") }));
  broken[broken.indexOf("?")] = 0xff;
  await same("body with a byte that is not UTF-8", 200, broken);
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "nonsense"])
    await same(`body as ${type}`, 200, text(), { headers: { "content-type": type } });
  for (const addCommandId of [undefined, "", "slc_9000", id("sll", 9_000), ` ${id("slc", 9_000)}`, "slc_\u0000", 9_000])
    await same(`the command ${JSON.stringify(addCommandId)}`, 400, addition({ addCommandId, product: plain(34) }));
  await same("no surface", 400, addition({ sourceSurface: undefined }));
  await same("another surface", 400, addition({ sourceSurface: "Search" }));
}
