import {
  openRequestTerminalInTransaction,
  ownerPredicateKey,
  reserveOwnerPredicateInTransaction,
  withConfigurationEpochTransaction,
} from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { id } from "./callers";
import { ids } from "./catalog-authored";
import { bothAtOnce, changing, drafts } from "./catalog-changes";
import { barcodes, blueprint, category, dimension, field, item, option, requests, words } from "./catalog-fixtures";
import { sides, type Side } from "./databases";

const english = (en: string, more: Readonly<Record<string, string>> = {}) => ({
  defaultLocale: "en",
  values: { en, ...more },
});

/** What an edit, a removal or a publication would do to the items named, or to all that a list holds. */
export async function previews({ compare, at }: Bench) {
  const ask = (name: string, status: number, what: "edit" | "remove-drafts" | "publish", body: unknown) =>
    compare.same(
      `${what}: ${name}`,
      status,
      at(`/items/bulk-${what}/preview`, "platform admin", { method: "POST", body }),
    );
  const every = Object.values<string>(item);
  const selections = [
    { mode: "ids", ids: every },
    { ids: [` ${item.signs} `, item.full, item.signs, "", 7, null, "nothing"] },
    { mode: "filter", query: {} },
    { mode: "filter", query: { status: "draft", blueprintState: " assigned " } },
    { mode: "filter", query: { tag: "foil", search: "kept" }, ids: every },
  ] as const;
  for (const selection of selections) {
    const of = JSON.stringify(selection).slice(0, 60);
    for (const operation of [
      { action: "assignBlueprint", blueprintId: ` ${blueprint.active} ` },
      { action: "assignBlueprint", blueprintId: blueprint.missing },
      { action: "assignCategory", categoryId: category.active, tags: 7 },
      { action: "assignCategory", categoryId: category.missing },
      { action: "removeCategory", categoryId: ` ${category.active}` },
      { action: "setTags", tags: ["Holo", " foil ", "foil", "", 7] },
      { action: "setTags", tags: ["b", "a"] },
      { action: "mergeTags", tags: ["foil"] },
      { action: "mergeTags", tags: ["foil", "Zebra", "\u00e4"] },
      { action: "clearTags" },
      { action: ["clearTags"] },
    ])
      await ask(`${JSON.stringify(operation)} of ${of}`, 200, "edit", { selection, operation });
    await ask(`of ${of}`, 200, "remove-drafts", { selection });
    await ask(`of ${of}`, 200, "publish", { selection });
  }
  for (const query of [
    null,
    "draft",
    { status: 7 },
    { language: " en ", hasImages: "false" },
    { source: "parity", hasSourceReferences: "true" },
    { missingRequiredFields: "true" },
    { blueprintState: "missing", blueprintId: blueprint.active },
    { status: "none" },
  ])
    await ask(`what ${JSON.stringify(query)} lists`, 200, "publish", { selection: { mode: "filter", query } });
  const selection = { ids: every };
  for (const operation of [
    undefined,
    null,
    [],
    "clearTags",
    {},
    { action: "publish" },
    { action: "cleartags" },
    { action: "assignBlueprint" },
    { action: "assignBlueprint", blueprintId: " " },
    { action: "assignCategory", categoryId: 7 },
    { action: "removeCategory", categoryId: "" },
    { action: "setTags" },
    { action: "setTags", tags: "foil" },
    { action: "mergeTags", tags: [" ", 7] },
  ])
    await ask(`the operation ${JSON.stringify(operation)}`, 400, "edit", { selection, operation });
  const operation = { action: "clearTags" };
  for (const [name, selection] of [
    ["no selection", undefined],
    ["a selection that is nothing", null],
    ["a list for a selection", every],
    ["another mode", { mode: "all", query: {} }],
    ["no ids", { ids: [] }],
    ["only blanks", { ids: [" ", ""] }],
    ["a list that holds nothing", { mode: "filter", query: { status: "none" } }],
  ] as const) {
    await ask(name, 400, "edit", { selection, operation });
    await ask(name, 400, "remove-drafts", { selection });
    if (name !== "a list that holds nothing") await ask(name, 400, "publish", { selection });
  }
  for (const [name, body] of [
    ["a list for a body", []],
    ["a number for a body", 7],
    ["a body cut short", '{"selection":'],
    ["no body", ""],
  ] as const) {
    await ask(name, 400, "edit", body);
    await ask(name, 400, "remove-drafts", body);
    if (typeof body !== "string") await ask(name, 400, "publish", body);
  }
}

export async function texts(bench: Bench) {
  const change = changing(bench);
  const made = id("cat", 800);
  const about = { itemId: made, title: " Made ", subtitle: " Of paper ", description: words };
  const [create, revise] = [
    ["POST", "/items"],
    ["PUT", `/items/${made}/metadata`],
  ] as const;
  await change("revised before it is there", 400, revise, about);
  await change("created", 201, create, about);
  await change("created again", 400, create, about);
  await change("created again at the other host", 400, create, about, { door: "back" });
  for (const [name, itemId] of ids(made, field.active))
    await change(`an id that is ${name}`, 400, create, { ...about, itemId });
  await change("a path of another kind", 400, ["PUT", `/items/${field.active}/metadata`], about);

  const said = [
    [400, { title: undefined }],
    [400, { title: null }],
    [400, { title: " \ufeff" }],
    [400, { title: english(" ") }],
    [400, { title: { defaultLocale: "ja", values: { ja: "\u540d" } } }],
    [400, { title: english("a", { "no such": "b" }) }],
    [400, { title: { ...english("a"), defaultLocale: "ja" } }],
    ...["title", "subtitle", "description"].flatMap((name) =>
      [
        7,
        true,
        ["a"],
        { en: "a" },
        { values: { en: "a" } },
        { defaultLocale: "en", values: null },
        { defaultLocale: "en", values: "a" },
        { defaultLocale: "en", values: ["a"] },
        { defaultLocale: "ja", values: { en: "a", ja: 7 } },
      ].map((text) => [400, { [name]: text }] as const),
    ),
    [200, { title: { ...english(" Two "), more: 1 } }],
    [200, { title: english("Three", { ja: " \u4e09 ", de: " ", "ZH-hk": "c" }) }],
    [200, { subtitle: undefined }],
    [200, { subtitle: null }],
    [200, { subtitle: "" }],
    [200, { subtitle: " " }],
    [200, { subtitle: english("", { ja: "\u526f" }) }],
    [400, { subtitle: english("a", { "no such": "b" }) }],
    [200, { description: undefined }],
    [200, { description: null }],
    [200, { description: "" }],
    [200, { description: english(" b ", { fr: "c" }) }],
    [400, { description: english("a", { "no such": "b" }) }],
    [200, { languageCode: undefined }],
    [200, { languageCode: "JA" }],
    [200, { languageCode: "zh-hans-cn" }],
    [400, { languageCode: "no such" }],
    [400, { languageCode: "" }],
    // What is wrong first is told first.
    [400, { title: " ", languageCode: "no such" }],
  ] as const;
  let n = 800;
  for (const [status, own] of said) {
    const name = JSON.stringify(own);
    n += 1;
    await change(`with ${name}`, status === 200 ? 201 : status, create, {
      ...about,
      itemId: id("cat", n),
      ...("title" in own && status === 200 ? {} : { title: `Made ${n}` }),
      ...own,
    });
    await change(`revised with ${name}`, status, revise, { languageCode: "de", ...about, ...own });
  }
  await change("revised with a title alone", 200, revise, { title: "Alone" });
  await change("revised at the other host", 200, revise, about, { door: "back" });
  await change("revised when it is in use", 200, ["PUT", `/items/${item.kept}/metadata`], { title: "Kept for long" });
}

export async function parts(bench: Bench) {
  const change = changing(bench);
  const made = id("cat", 900);
  const on = (rest: string, of: string = made) => `/items/${of}${rest}`;
  await change("an item for parts", 201, ["POST", "/items"], { itemId: made, title: "Of parts" });

  const assign = (name: string, status: number, blueprintId: unknown, of?: string) =>
    change(`blueprint: ${name}`, status, ["POST", on("/blueprint", of)], { blueprintId });
  await assign("one", 200, blueprint.draft);
  await assign("another one, with blanks", 200, ` ${blueprint.active}\n`);
  await assign("the same again", 200, blueprint.active);
  await assign("one that is not there", 200, blueprint.missing);
  for (const [name, blueprintId] of ids(blueprint.active, field.active)) await assign(name, 400, blueprintId);
  await assign("of an item in use", 400, blueprint.active, item.kept);

  const [fieldOf, set] = [
    (fieldId: string, of?: string) => on(`/fields/${fieldId}`, of),
    (name: string, status: number, body: unknown, fieldId: string = field.active, of?: string) =>
      change(`value: ${name}`, status, ["PUT", fieldOf(fieldId, of)], body),
  ];
  for (const value of [
    "Base Set",
    " kept as it is\u2028\u0001 ",
    "",
    null,
    true,
    0,
    -2.5,
    [],
    [1, "a", null, [true]],
    { b: 1, a: { c: [], B: "\u{1f409}" } },
    { "10": 1, "9": 2, b: 3 },
    "long ".repeat(2_000),
  ])
    await set(JSON.stringify(value).slice(0, 40), 200, { value });
  for (const written of ["1.0", "-0", "1E2", "1e21", "1e-7", "123456789012345680000", "0.30000000000000004", "1.10"])
    await set(`written ${written}`, 200, `{"value":{"one":${written},"many":[${written}]}}`);
  await set("with blanks around the id", 200, { value: 1 }, `%20${field.draft}%20`);
  await set("of a field that is not there", 200, { value: 1 }, "fld_%C3%A9");
  await set("of another kind", 400, { value: 1 }, dimension.size);

  const clear = (name: string, status: number, fieldId: string, body?: unknown, of?: string) =>
    change(`no value: ${name}`, status, ["DELETE", fieldOf(fieldId, of)], body);
  await clear("one", 200, field.draft);
  await clear("one again", 400, field.draft);
  await clear("one that a caller says is required", 200, "fld_%C3%A9", { requiredFieldIds: ["fld_\u00e9"] });
  await clear("of another kind", 400, dimension.size);
  await clear("with what is no list", 400, field.active, { requiredFieldIds: "fld_1" });
  await clear("with what is nothing", 400, field.active, { requiredFieldIds: null });
  await clear("with an id of another kind", 400, field.active, { requiredFieldIds: [field.active, dimension.size] });
  await set("of one in use", 200, { value: "a" }, field.signs, item.kept);
  await clear("of one in use, without a list", 400, field.signs, {}, item.kept);
  await clear("of one in use, which the list has", 400, field.signs, { requiredFieldIds: [field.signs] }, item.kept);
  await clear("of one in use, which its blueprint has", 400, field.active, { requiredFieldIds: [] }, item.kept);
  await clear("of one in use, which it does not have", 400, field.nameless, { requiredFieldIds: [] }, item.kept);
  await clear("of one in use", 200, field.signs, { requiredFieldIds: [field.active] }, item.kept);

  for (const [method, name, first, again] of [
    ["POST", "in a category", 201, 400],
    ["DELETE", "out of a category", 200, 400],
  ] as const) {
    const put = (more: string, status: number, categoryId: string, of?: string, own?: Parameters<typeof change>[4]) =>
      change(`${name}: ${more}`, status, [method, on(`/categories/${categoryId}`, of)], undefined, own);
    await put("one", first, category.active);
    await put("the same again", again, category.active);
    await put("the same again at the other host", again, category.active, made, { door: "back" });
    await put("one that is not there", first, category.missing);
    await put("one with blanks around it", first, `%20${category.draft}%20`);
    await put("of another kind", 400, field.active);
    await put("of another kind of item", 400, category.active, field.active);
    await put("of an item in use", first, category.nameless, item.kept);
    await put("of an item that is archived", 400, category.nameless, item.archived);
    await put("of an item that is not there", 400, category.nameless, item.missing);
  }

  for (const tags of [[" b ", "a", "B", "a", "", " "], ["\u00e4", "z", "10", "9", "_", "\u{1f409}"], ["one"], []])
    await change(`tags: ${JSON.stringify(tags)}`, 200, ["PUT", on("/tags")], { tags, more: 1 });
  for (const imageUrls of [["https://pictures.example/2.png", " x ", "", " x "], ["one"], []])
    await change(`pictures: ${JSON.stringify(imageUrls)}`, 200, ["PUT", on("/image-urls")], { imageUrls });
  for (const wrong of [undefined, null, "a", {}, ["a", 7]]) {
    await change(`tags that are ${JSON.stringify(wrong)}`, 400, ["PUT", on("/tags")], { tags: wrong });
    await change(`pictures that are ${JSON.stringify(wrong)}`, 400, ["PUT", on("/image-urls")], { imageUrls: wrong });
  }

  const fallback = (name: string, status: number, body: unknown) =>
    change(`fallback: ${name}`, status, ["PUT", on("/image-fallback")], body);
  const none = (name: string, status: number) =>
    change(`no fallback: ${name}`, status, ["DELETE", on("/image-fallback")]);
  const picture = { url: " https://pictures.example/3.png ", alt: " A picture " };
  await none("before there is one", 400);
  await fallback("the body itself", 200, picture);
  await fallback("a member of the body", 200, { imageFallback: { ...picture, usage: "loading-only" }, url: "" });
  await fallback("a member that is nothing", 200, { ...picture, imageFallback: null });
  await fallback("sizes", 200, {
    ...picture,
    usage: "other",
    variants: {
      " large ": { oneX: " a ", twoX: "" },
      small: {},
      "10": { oneX: "b", threeX: "c" },
      "9": { twoX: "c", oneX: 7 },
      B: { oneX: "d", twoX: "e" },
      b: { twoX: "f" },
      " ": { oneX: "g" },
      text: "x",
      list: [{ oneX: "h" }],
    },
  });
  await fallback("one size twice", 200, { ...picture, variants: { a: { oneX: "1" }, " a": { oneX: "2" } } });
  for (const variants of [null, [], "a", 7])
    await fallback(`the sizes ${JSON.stringify(variants)}`, 200, { ...picture, variants });
  await fallback("no address", 400, { alt: "a" });
  await fallback("a blank address", 400, { ...picture, url: " " });
  await fallback("no words", 400, { url: "a" });
  await fallback("a text for a picture", 400, { ...picture, imageFallback: "a" });
  await fallback("nothing", 400, {});
  await none("one", 200);
  await none("one again", 400);
  await fallback("in the end", 200, picture);
}

export async function references(bench: Bench) {
  const { compare, at } = bench;
  const change = changing(bench);
  const made = id("cat", 950);
  await change("an item to refer to", 201, ["POST", "/items"], { itemId: made, title: "Referred to" });
  const to = (kind: string, key: string, of: string = made) => `/items/${of}/external-${kind}-references/${key}`;
  const [product, whole] = ["product", "catalog-item"] as const;

  const link = (name: string, status: number, key: string, body: unknown = {}, of?: string) =>
    change(`product: ${name}`, status, ["PUT", to(product, key, of)], body);
  const chosen = (dimensionId: string, optionId: string) => ({ dimensionId, optionId });
  await link("one", 200, "Parity/SV1-1");
  await link("one without a body", 200, "Parity/SV1-1", "");
  await link("one with a body cut short", 200, "Parity/SV1-1", "{");
  await link("with options", 200, "%20parity%20/sv1-1", {
    selectedOptions: [
      chosen(` ${dimension.size}`, `${option(11)} `),
      chosen(dimension.condition, option(1)),
      chosen(" ", option(2)),
      chosen("dim_B", "a"),
      chosen("dim_b", ""),
    ],
  });
  await link("with options that are no list", 200, "parity/sv1-2", { selectedOptions: "chc_1" });
  await link("with one dimension twice", 400, "parity/sv1-3", {
    selectedOptions: [chosen("dim_1", "a"), chosen(" dim_1", "b")],
  });
  await link("with signs", 200, "%C3%89/a%2FB%25");
  await link("in another order", 200, "another/10");
  await link("in another order, before", 200, "another/9");
  await link("without a provider", 400, "%20/a");
  await link("without a key", 400, "a/%20");
  await link("of another item", 200, "parity/full-1");
  await link("of an item in use", 200, "parity/more", {}, item.kept);

  const known = (name: string, status: number, key: string, of?: string) =>
    change(`item: ${name}`, status, ["PUT", to(whole, key, of)]);
  await known("one", 200, "Other/SV1");
  await known("one again", 200, "other/%20sv1");
  await known("one of another provider", 200, "another/sv1");
  await known("without a provider", 400, "%20/a");
  await known("without a key", 400, "a/%20");
  await known("of another item", 200, "other/full%2F1");
  await known("of an item in use", 200, "other/more", item.kept);

  for (const [kind, one] of [
    [product, "PARITY/Sv1-1"],
    [whole, "OTHER/Sv1"],
  ] as const) {
    const unlink = (name: string, status: number, key: string, of?: string) =>
      change(`no ${kind}: ${name}`, status, ["DELETE", to(kind, key, of)]);
    await unlink("one", 200, one);
    await unlink("one again", 400, one);
    await unlink("without a provider", 400, "%20/a");
    await unlink("without a key", 400, "a/%20");
    await unlink("of another item", 400, "parity/kept-1");

    // Two that read the same when they are joined are not both there.
    const add = (name: string, status: number, key: string) =>
      change(`${kind}: ${name}`, status, ["PUT", to(kind, key)]);
    await add("one with a colon", 200, "Pair/B%3Ac");
    await add("one that reads like it", 400, "pair%3Ab/C");
    await add("one that begins like it", 200, "pair%3Ab/d");
    await unlink("the one with a colon", 200, "pair/b%3Ac");
    await add("the other one in its place", 200, "pair%3Ab/c");
    await add("the first one again", 400, "pair/b%3Ac");
  }

  const barcode = (name: string, status: number, written: string, body: unknown = {}, of: string = made) =>
    change(`barcode: ${name}`, status, ["PUT", `/items/${of}/gtins/${written}`], body);
  await barcode("one", 200, barcodes.free, { productForm: " booster-box " });
  await barcode("one again, of no form", 200, barcodes.free.padStart(14, "0"), { productForm: " " });
  await barcode("one again, without a body", 200, barcodes.free, "");
  await barcode("one with a form that is no text", 200, "7351-3537", { productForm: 7 });
  await barcode("another", 200, "00012345600012", { productForm: "case" });
  await barcode("of another item", 200, barcodes.full);
  await barcode("with another last digit", 400, "73513538");
  await barcode("with a digit less", 400, "7351353");
  await barcode("without a digit", 400, "none");
  const unmarked = (name: string, status: number, written: string) =>
    change(`no barcode: ${name}`, status, ["DELETE", `/items/${made}/gtins/${written}`]);
  await unmarked("one", 200, "012345600012");
  await unmarked("one again", 400, "012345600012");
  await unmarked("of another item", 400, barcodes.kept);
  await unmarked("that is none", 400, "none");

  await bench.sync();
  for (const [name, status, written] of [
    ["that was given", 200, barcodes.free],
    ["that another item had", 200, barcodes.full],
    ["that was taken away", 404, "00012345600012"],
  ] as const)
    await compare.same(`a barcode ${name}`, status, at(`/items/gtin-lookup/${written}`, "platform admin"));
  for (const query of ["source=another", "search=full", "search=%C3%A9", `search=${"sv1".toUpperCase()}`])
    await compare.same(`items with ${query}`, 200, at(`/items?${query}`, "platform admin"));
}

/** Every change of an item but its creation. Those that need something there are refused for that only later. */
const changes = [
  ["POST", "/blueprint", { blueprintId: blueprint.active }],
  ["PUT", `/fields/${field.active}`, { value: 1 }],
  ["DELETE", `/fields/${field.active}`, { requiredFieldIds: [] }],
  ["PUT", "/metadata", { title: "Later" }],
  ["PUT", "/tags", { tags: ["later"] }],
  ["PUT", "/image-urls", { imageUrls: [] }],
  ["PUT", "/image-fallback", { url: "a", alt: "b" }],
  ["DELETE", "/image-fallback", undefined],
  ["PUT", "/external-product-references/a/b", {}],
  ["DELETE", "/external-product-references/a/b", undefined],
  ["PUT", "/external-catalog-item-references/a/b", undefined],
  ["DELETE", "/external-catalog-item-references/a/b", undefined],
  ["PUT", `/gtins/${barcodes.free}`, {}],
  ["DELETE", `/gtins/${barcodes.free}`, undefined],
  ["POST", "/archive", undefined],
  ["DELETE", "", undefined],
] as const;

export async function ends(bench: Bench) {
  const change = changing(bench);
  const [made, other] = [id("cat", 970), id("cat", 971)];
  for (const itemId of [made, other])
    await change(`${itemId} to remove`, 201, ["POST", "/items"], { itemId, title: `To remove ${itemId}` });
  const [unused, used] = [id("cat", 972), id("cat", 973)];
  for (const itemId of [unused, used])
    await change(`${itemId} to archive`, 201, ["POST", "/items"], { itemId, title: `To archive ${itemId}` });
  await drafts(bench, "items", [unused, used, id("dtp", 953)]);
  await change("a draft removed", 200, ["DELETE", `/items/${made}`]);
  await change("a draft removed at the other host", 200, ["DELETE", `/items/${other}`], undefined, { door: "back" });
  await change("one in use removed", 400, ["DELETE", `/items/${item.full}`]);
  await change("one in use archived", 200, ["POST", `/items/${item.full}/archive`]);
  for (const [name, itemId] of [
    ["archived", item.full],
    ["archived as a draft", unused],
    ["archived long ago", item.archived],
    ["retired", item.retired],
    ["removed", made],
    ["removed at the other host", other],
    ["removed long ago", item.removed],
    ["not there", item.missing],
    ["of another kind", field.active],
  ] as const)
    for (const [method, rest, body] of changes)
      await change(`${method} ${rest} when it is ${name}`, 400, [method, `/items/${itemId}${rest}`], body);
  await change("one that ended created again", 400, ["POST", "/items"], { itemId: made, title: "Again" });
}

export const overtaken = (bench: Bench) =>
  bothAtOnce(
    bench,
    `catalog.item-${item.kept}`,
    bench.at(`/items/${item.kept}/tags`, "platform admin", { method: "PUT", body: { tags: ["at once"] } }),
  );

export const putIn = id("ctg", 500);

/**
 * Has a request of Marketplace's rest on whether an item is in a category. What it answers opens the
 * request, which until then nobody can say the end of.
 */
export async function decide({ databases }: Bench, side: Side, request: string) {
  const catalog = databases.on(side, "catalog");
  const key = ownerPredicateKey("repricing-catalog-category", item.plain, putIn);
  const { rows } = await catalog.query<{ generation: string }>(
    `SELECT COALESCE((SELECT generation FROM event_owner_stream_invalidations WHERE owner_stream_id = $1), 0)::text
      AS generation`,
    [key],
  );
  const target = { itemId: item.plain };
  const reserved = {
    reservationId: request,
    operationId: request,
    ownerStreamId: key,
    purpose: "parity",
    resourceKey: key,
    consumer: { ...requests, requestId: request },
    seal: { version: Number(rows[0]!.generation), storeIncarnation: requests.incarnation },
    target,
    commandFingerprint: request,
  };
  await withConfigurationEpochTransaction(catalog, (client) => reserveOwnerPredicateInTransaction(client, reserved));
  return () =>
    withConfigurationEpochTransaction(databases.on(side, "marketplace"), (client) =>
      openRequestTerminalInTransaction(client, {
        consumerStoreId: requests.storeId,
        consumerIncarnation: requests.incarnation,
        requestId: request,
        commandFingerprint: request,
        target,
        reservations: [reserved],
        preparationDeadline: "2099-01-01T00:00:00.000Z",
      }),
    );
}

/** Requests that rest on what an item is in come to an end before that changes. */
export async function decided(bench: Bench) {
  const { compare, databases } = bench;
  const change = changing(bench);
  const both = (request: string) => Promise.all(sides.map((side) => decide(bench, side, request)));
  const put = (name: string, status: number, method: "POST" | "DELETE", door: "front" | "back" = "front") =>
    change(name, status, [method, `/items/${item.plain}/categories/${putIn}`], undefined, { door });
  const outcome = async (request: string, expected: string) => {
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "marketplace")
        .query<{ status: string }>("SELECT status FROM event_request_terminals WHERE request_id = $1", [request]);
      compare.note(`${request} of ${side}`, rows[0]?.status === expected ? null : `is ${rows[0]?.status}`);
    }
  };

  for (const [request, status, method, door] of [
    ["a request before a category", 201, "POST", "front"],
    ["a request before none", 200, "DELETE", "front"],
    ["a request before the host behind", 201, "POST", "back"],
  ] as const) {
    for (const open of await both(request)) await open();
    await put(`a change after ${request}`, status, method, door);
    await outcome(request, "ABORTED");
  }

  const kept = "a request before what is refused";
  for (const open of await both(kept)) await open();
  await put(`a change after ${kept}`, 400, "POST");
  await outcome(kept, "OPEN");
  await put(`a change that can be, after ${kept}`, 200, "DELETE");
  await outcome(kept, "ABORTED");

  const lost = "a request nobody can say the end of";
  const opening = await both(lost);
  for (const time of ["first", "second"]) await put(`the ${time} change after ${lost}`, 409, "POST");
  for (const open of opening) await open();
  await put(`a change once ${lost} was found`, 201, "POST");
  await outcome(lost, "ABORTED");

  const granted = "a request that was granted";
  for (const open of await both(granted)) await open();
  for (const side of sides)
    await databases
      .on(side, "marketplace")
      .query("UPDATE event_request_terminals SET status = 'COMMITTED' WHERE request_id = $1", [granted]);
  await put(`a change after ${granted}`, 200, "DELETE");
  await outcome(granted, "COMMITTED");

  await compare.rows(
    "the requests",
    (side) => databases.on(side, "marketplace"),
    "SELECT to_jsonb(row)::text AS row FROM event_request_terminals row ORDER BY request_id",
  );
  for (const table of ["event_owner_stream_invalidations", "event_owner_stream_reservations"])
    await compare.rows(
      table,
      (side) => databases.on(side, "catalog"),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY owner_stream_id, created_at`,
    );
}
