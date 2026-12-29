import { atOnce, type Bench } from "./bench";
import { id } from "./callers";
import {
  barcodes,
  blueprint,
  category,
  component,
  dimension,
  field,
  item,
  option,
  referenceRecord,
  referenceType,
  template,
  words,
} from "./catalog-fixtures";
import { job, scope } from "./catalog-queues";
import { kinds } from "./catalog-reads";
import { readable, type Answer, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";

type Method = "POST" | "PUT" | "DELETE";
type More = Omit<Ask, "path" | "method" | "body"> &
  Readonly<{ door?: Door; hashOf?: (answer: Answer) => string | null }>;

/** Sends a change to both sides. Without a body it sends none. */
export const changing =
  ({ compare, at }: Bench) =>
  (name: string, status: number, [method, path]: readonly [Method, string], body?: unknown, more: More = {}) => {
    const { door, hashOf, ...ask } = more;
    return compare.same(name, status, at(path, "platform admin", { method, body, ...ask }), {
      ...(door ? { door } : {}),
      ...(hashOf ? { hashOf } : {}),
    });
  };
type Change = ReturnType<typeof changing>;

const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
const all = { filterable: true, searchable: true, sortable: true };
/** Every step of a record's life, and each one that cannot be next. */
export async function lives(
  change: Change,
  kind: string,
  recordId: string,
  begin: "activate" | "publish" = "activate",
) {
  const lifecycle = [begin, "deprecate", "archive"] as const;
  // These end as a draft too, which `drafts` asks for.
  const endsAsDraft = kind === "blueprints" || kind === "categories";
  const step = (action: string, status: number, name: string, more?: More) =>
    change(`${kind}: ${action} ${name}`, status, ["POST", `/${kind}/${recordId}/${action}`], undefined, more);
  for (const [n, action] of lifecycle.entries()) {
    for (const other of lifecycle)
      if (other !== action && !(endsAsDraft && action === begin && other === "archive"))
        await step(other, 400, `before ${action}`);
    await step(action, 200, "in its turn", n === 1 ? { door: "back" } : {});
  }
  for (const action of lifecycle) await step(action, 400, "when all is over");
}

/** A draft that nothing uses is archived. One that something published uses is kept, and what uses it is named. */
export async function drafts(
  bench: Bench,
  kind: "blueprints" | "categories" | "items",
  [unused, used, templateId]: readonly [unused: string, used: string, templateId: string],
) {
  const change = changing(bench);
  const target = { blueprints: "blueprint", categories: "category", items: "catalog-item" }[kind];
  await change("a template for a draft", 201, ["POST", "/display-templates"], {
    displayTemplateId: templateId,
    key: `for a draft of the ${kind}`,
    name: `For a draft of the ${kind}`,
    target: { kind: target, id: used },
    titleTemplate: "a",
  });
  const archive = (name: string, status: number, recordId: string, more?: More) =>
    change(`a draft archived ${name}`, status, ["POST", `/${kind}/${recordId}/archive`], undefined, more);
  await change("the template published", 200, ["POST", `/display-templates/${templateId}/publish`]);
  await bench.sync();
  await archive("while a template in use is for it", 400, used);
  await archive("while a template in use is for it, at the other host", 400, used, { door: "back" });
  await archive("that nothing uses", 200, unused);
  await archive("again", 400, unused);
}

export async function dimensions(bench: Bench) {
  const change = changing(bench);
  const made = id("dim", 100);
  const about = { dimensionId: made, key: " rarity ", name: " Rarity ", description: words };
  const [create, revise] = [
    ["POST", "/dimensions"],
    ["PUT", `/dimensions/${made}`],
  ] as const;

  await change("revised before it is there", 400, revise, about);
  await change("created", 201, create, about, {
    headers: { traceparent: `00-${trace}-00f067aa0ba902b7-01`, tracestate: "vendor=1" },
  });
  await change("created again", 400, create, about);
  await change("created again at the other host", 400, create, about, { door: "back" });
  for (const [name, dimensionId] of [
    ["none", undefined],
    ["null", null],
    ["empty", ""],
    ["a number", 1],
    ["a list", [made]],
    ["of a field", field.active],
    ["only its kind", "dim"],
    ["in capitals", made.toUpperCase()],
  ] as const)
    await change(`an id that is ${name}`, 400, create, { ...about, dimensionId });
  await change("an id with blanks around it", 201, create, { ...about, dimensionId: `\ufeff ${id("dim", 101)}\n` });
  await change("an id that is no ULID", 201, create, { ...about, dimensionId: "dim_a b/c%" });
  await change("a change of the one with an odd id", 200, ["POST", "/dimensions/dim_a%20b%2Fc%25/activate"]);
  await change("a change of the one with an odd id and blanks", 200, [
    "POST",
    "/dimensions/%20dim_a%20b%2Fc%25%20/deprecate",
  ]);
  await change("a path of another kind", 400, ["PUT", `/dimensions/${field.active}`], about);

  let n = 110;
  for (const [status, valueKind, optionMatching] of [
    [201, "ordered", "or-better"],
    [201, "numeric", "or-better"],
    [201, "numeric", null],
    [201, null, "exact"],
    [400, "unordered", "or-better"],
    [400, undefined, "or-better"],
    [400, "Ordered", "none"],
    [400, "", undefined],
    [400, 1, undefined],
    [400, "ordered", "or better"],
    [400, "ordered", ["exact"]],
  ] as const)
    await change(`a ${JSON.stringify(valueKind)} one that matches ${JSON.stringify(optionMatching)}`, status, create, {
      ...about,
      dimensionId: id("dim", (n += 1)),
      valueKind,
      optionMatching,
    });
  await change("an empty key", 201, create, { ...about, dimensionId: id("dim", 130), key: " " });
  await change("no name", 400, create, { ...about, dimensionId: id("dim", 131), name: undefined });
  await change("a wrong kind before no name", 400, create, {
    ...about,
    dimensionId: id("dim", 131),
    name: "",
    valueKind: "none",
  });

  const kinds = [
    [400, { optionMatching: "or-better" }],
    [200, { valueKind: "ordered", optionMatching: "or-better" }],
    [200, { key: "keeps both" }],
    [400, { valueKind: "unordered" }],
    [200, { valueKind: "unordered", optionMatching: "exact" }],
    [200, { valueKind: "numeric" }],
    [400, { valueKind: "none", optionMatching: "none" }],
  ] as const;
  for (const [status, value] of kinds)
    await change(`revised with ${JSON.stringify(value)}`, status, revise, { ...about, ...value });
  await change("revised at the other host", 200, revise, { ...about, key: "behind" }, { door: "back" });
  await change("an old one, revised without a kind", 200, ["PUT", `/dimensions/${dimension.old}`], {
    key: "old",
    name: "Old",
  });
  for (const which of ["deprecated", "archived"] as const)
    await change(
      `revised when it is ${which}`,
      which === "archived" ? 400 : 200,
      ["PUT", `/dimensions/${dimension[which]}`],
      {
        key: which,
        name: "Later",
      },
    );
  await lives(change, "dimensions", made);
}

export async function options(bench: Bench) {
  const change = changing(bench);
  const to = (dimensionId: string, rest = "") => `/dimensions/${dimensionId}/options${rest}`;
  const own = id("dim", 200);
  await change("a dimension for options", 201, ["POST", "/dimensions"], {
    dimensionId: own,
    key: "language",
    name: "Language",
  });
  const add = (name: string, status: number, body: unknown, more?: More) =>
    change(`added: ${name}`, status, ["POST", to(own)], body, more);
  const wanted = (n: number, more: Readonly<Record<string, unknown>> = {}) => ({
    optionId: option(n),
    code: ` code ${n} `,
    label: `Option ${n}`,
    ...more,
  });

  await add("the first", 201, wanted(200));
  await add("the first again", 400, wanted(200));
  await add("one with the code of another", 400, wanted(201, { code: "code 200" }));
  await add("one at the other host", 201, wanted(201), { door: "back" });
  await add("one with an empty code", 201, wanted(202, { code: " " }));
  await add("one without English", 400, wanted(203, { label: { values: { ja: "\u82f1" } } }));
  for (const optionId of [undefined, null, "", 7, own, "chc"])
    await add(`with the id ${JSON.stringify(optionId)}`, 400, wanted(203, { optionId }));
  let n = 210;
  for (const numericValue of [null, 0, -2.5, 1.5, 1e21, 1e-7, 123456789012345680000, 0.1 + 0.2])
    await add(`with the number ${numericValue}`, 201, wanted((n += 1), { numericValue }));
  for (const [n, written] of [
    [209, "-0"],
    [219, "1.50000000000000000001E+2"],
  ] as const)
    await add(
      `with the number written ${written}`,
      201,
      JSON.stringify(wanted(n, { numericValue: 1 })).replace(/1\}$/u, `${written}}`),
    );

  const clause = (dimensionId: unknown, ...optionIds: readonly unknown[]) => ({ dimensionId, optionIds });
  const { condition, size } = dimension;
  for (const [name, status, appliesWhen] of [
    ["nothing", 400, null],
    ["a text", 400, "always"],
    ["an object", 400, {}],
    ["none", 201, []],
    ["a clause that is nothing", 400, [null]],
    ["a clause that is a text", 400, ["dim_1"]],
    ["a clause without options", 400, [{ dimensionId: size }]],
    ["options that are a text", 400, [{ dimensionId: size, optionIds: "chc_1" }]],
    ["an option of another kind", 400, [clause(size, option(1)), clause(condition, option(1), size)]],
    ["a dimension of another kind", 400, [clause(option(1), option(1))]],
    ["no options", 400, [clause(size)]],
    ["its own dimension", 400, [clause(own, option(200))]],
    ["one dimension twice", 400, [clause(size, option(11)), clause(size, option(12))]],
    [
      "two dimensions in another order",
      201,
      [clause(size, "chc_b", "chc_a", "chc_B", "chc_b"), clause(condition, option(1))],
    ],
    [
      "ids that hold more than letters",
      201,
      [clause("dim_\u00e9", "chc_z", "chc_\u00e4", "chc_10", "chc_9", "chc_-1", "chc_ 1")],
    ],
  ] as const)
    await add(`applies when ${name}`, status, wanted((n += 10), { appliesWhen }));

  const revise = (name: string, status: number, which: number, body: unknown, more?: More) =>
    change(`revised: ${name}`, status, ["PUT", to(own, `/${option(which)}`)], body, more);
  const { optionId: _, ...other } = wanted(200, {
    label: [
      { locale: "en", value: "A" },
      { locale: "ja", value: "B" },
    ],
  });
  await revise("keeps its place", 200, 200, other);
  await revise("clauses come", 200, 200, { ...other, appliesWhen: [clause(size, option(11))] });
  await revise("clauses stay", 200, 200, { ...other, numericValue: 3 }, { door: "back" });
  await revise("clauses go", 200, 200, { ...other, appliesWhen: [] });
  const both = [clause(size, option(12), option(11)), clause(condition, option(1))];
  const read = { code: "code 200", label: { values: { ja: "B", en: "A" } } };
  await revise("as it was read, without a number", 200, 200, {
    ...other,
    numericValue: 3,
    appliesWhen: both,
    expected: { ...read, numericValue: null, appliesWhen: [] },
  });
  const now = { ...read, numericValue: 3, appliesWhen: [both[1], clause(size, option(11), option(12), option(11))] };
  await revise("as it was read, in another order", 200, 200, { ...other, numericValue: 3, expected: now });
  for (const [name, changed] of [
    ["code", { code: "code 201" }],
    ["label", { label: "A" }],
    ["number", { numericValue: undefined }],
    ["clauses", { appliesWhen: undefined }],
  ] as const)
    await revise(`it has another ${name} by now`, 409, 200, { ...other, expected: { ...now, ...changed } });
  for (const [name, expected] of [
    ["nothing", null],
    ["a text", "code 200"],
    ["no code", { ...now, code: null }],
    ["a number that is a text", { ...now, numericValue: "3" }],
    ["clauses that are nothing", { ...now, appliesWhen: null }],
    ["a clause of another kind", { ...now, appliesWhen: [clause(option(1))] }],
    ["a label in no language", { ...now, label: { values: { e: "A" } } }],
  ] as const)
    await revise(`expected to be ${name}`, 400, 200, { ...other, expected });
  await revise("one nobody has, as it was read", 400, 999, { ...other, expected: now });
  await revise("the code of another", 400, 200, { ...other, code: "code 201" });
  await revise("one nobody has", 400, 999, other);
  await change("revised: a path of another kind", 400, ["PUT", to(own, "/none")], other);
  await change("revised: an option of another dimension", 400, ["PUT", to(own, `/${option(1)}`)], other);

  const reorder = (name: string, status: number, on: string, optionIds: unknown) =>
    change(`reordered: ${name}`, status, ["PUT", to(on, "/order")], { optionIds });
  await reorder("as they are not", 200, condition, [option(3), option(1), option(2)]);
  await reorder("without one", 400, condition, [option(3), option(1)]);
  await reorder("with one twice", 400, condition, [option(3), option(1), option(1)]);
  await reorder("with one more", 400, condition, [option(3), option(1), option(2), option(4)]);
  await reorder("by no list", 400, condition, "chc_1");
  await reorder("by a list with something else", 400, condition, [option(3), 1]);
  await reorder("of nothing", 200, dimension.draft, []);
  await reorder("when all is over", 400, dimension.archived, [option(31)]);
  await reorder("of one that is not there", 400, dimension.missing, []);

  for (const [on, which, status] of [
    [condition, 1, 200],
    [condition, 999, 400],
    [dimension.archived, 31, 200],
    [dimension.missing, 1, 400],
  ] as const)
    for (const action of ["deprecate", "reactivate"])
      for (const time of ["", ", again"])
        await change(`${action} option ${which} of ${on}${time}`, status, [
          "POST",
          to(on, `/${option(which)}/${action}`),
        ]);

  // An Option from before numbers were kept is not one that has none.
  const old = (body: Readonly<Record<string, unknown>>) =>
    change(`the old one as ${JSON.stringify(body)}`, 400, ["PUT", `/dimensions/${dimension.old}`], {
      key: "old",
      name: "Old",
      ...body,
    });
  await old({ valueKind: "numeric" });
  await change("the old option without a number", 200, ["POST", to(dimension.old, `/${option(42)}/deprecate`)]);
  await change("the old one with numbers", 200, ["PUT", `/dimensions/${dimension.old}`], {
    key: "old",
    name: "Old",
    valueKind: "numeric",
  });
  await change("an option without a number comes back", 400, ["POST", to(dimension.old, `/${option(42)}/reactivate`)]);
  await change("an old option comes back", 200, ["POST", to(dimension.old, `/${option(41)}/reactivate`)]);
  await change("a number is missing", 400, ["POST", to(dimension.size)], wanted(300));
  await change("a number is taken away", 400, ["PUT", to(dimension.size, `/${option(11)}`)], other);
  await change("a number is there", 201, ["POST", to(dimension.size)], wanted(300, { numericValue: 12 }));
  await change("an option when all is over", 400, ["POST", to(dimension.archived)], wanted(301));
  await change("an option revised when all is over", 400, ["PUT", to(dimension.archived, `/${option(31)}`)], other);
}

export async function fields(bench: Bench) {
  const change = changing(bench);
  const made = id("fld", 300);
  const about = { fieldId: made, key: " hp ", name: "HP", description: words, valueType: " Number ", behavior: all };
  const [create, configure] = [
    ["POST", "/fields"],
    ["PUT", `/fields/${made}`],
  ] as const;
  await change("configured before it is there", 400, configure, about);
  await change("created", 201, create, about);
  await change("created again", 400, create, about);
  for (const fieldId of [undefined, null, "", dimension.condition, 3])
    await change(`the id ${JSON.stringify(fieldId)}`, 400, create, { ...about, fieldId });
  await change("no name", 400, create, { ...about, fieldId: id("fld", 301), name: { values: {} } });
  await change("behavior nobody knows", 201, create, {
    ...about,
    fieldId: id("fld", 302),
    behavior: { ...all, sortable: false, hidden: true },
  });
  await change("configured", 200, configure, {
    ...about,
    key: "",
    valueType: "",
    behavior: { filterable: false, searchable: true, sortable: false },
  });
  await change("configured at the other host", 200, configure, about, { door: "back" });
  await change("a path of another kind", 400, ["PUT", `/fields/${dimension.condition}`], about);
  await change("configured when all is over", 400, ["PUT", `/fields/${field.archived}`], about);
  await lives(change, "fields", made);
}

/** The texts of a record. The crate's own tests cover the languages that are none. */
export async function texts(bench: Bench) {
  const change = changing(bench);
  const revise = (name: string, status: number, body: Readonly<Record<string, unknown>>) =>
    change(name, status, ["PUT", `/dimensions/${dimension.draft}`], { key: "finish", name: "Finish", ...body });
  for (const [name, status, values] of [
    ["a second language", 200, { en: " Finish ", ja: "\u4ed5\u4e0a\u3052" }],
    ["ways to write a language", 200, { EN: "a", "zh-hans-cn": "b", "ZH-hk": "c", "es-419": "d", "sr-LATN-rs": "e" }],
    ["one language twice", 200, { "en-us": "a", "EN-US": "b", en: "c" }],
    ["blanks beside a language", 200, { en: "a", " ja ": "b" }],
    ["a blank text of no language", 200, { en: "a", "no such": "  " }],
    ["texts that are none", 200, { en: "a", ja: 7, de: null, fr: ["b"] }],
    ["no English", 400, { de: "a" }],
    ["English of one country", 400, { "en-US": "a" }],
    ["blank English", 400, { en: " \u00a0\ufeff" }],
    ["an empty list", 400, []],
    ["a text", 400, "a"],
    ["nothing", 400, null],
  ] as const)
    await revise(`a name with ${name}`, status, { name: { defaultLocale: "ja", values } });
  for (const [status, value] of [
    [400, null],
    [400, 7],
    [400, true],
    [400, []],
    [400, {}],
    [400, " "],
    [200, "\u{1f409} R\u00fanir"],
    [200, "half \u201c"],
    [200, "a\u2028b\u0001"],
  ] as const) {
    await revise(`the name ${JSON.stringify(value)}`, status, { name: value });
    await revise(`the description ${JSON.stringify(value)}`, 200, { description: value });
  }
  let n = 400;
  for (const [name, status, label] of [
    [
      "the last of a language",
      201,
      [
        { locale: "en", value: "a" },
        { locale: "en", value: "b" },
      ],
    ],
    [
      "a blank last",
      400,
      [
        { locale: "en", value: "a" },
        { locale: "en", value: " " },
      ],
    ],
    [
      "another way to write it",
      201,
      [
        { locale: "en", value: "a" },
        { locale: "EN", value: "c" },
      ],
    ],
    [
      "entries that are none",
      201,
      [null, 7, "en", { locale: "ja" }, { value: "a" }, { locale: "en", value: "a", x: 1 }],
    ],
    ["no entries", 400, []],
  ] as const)
    await change(`a label with ${name}`, status, ["POST", `/dimensions/${dimension.draft}/options`], {
      optionId: option((n += 1)),
      code: String(n),
      label,
    });
}

/** The last event of the Catalog on each side, which have stored the same ones. */
async function last({ compare, databases }: Bench) {
  const positions = await Promise.all(
    sides.map(async (side) => {
      const found = await databases
        .on(side, "catalog")
        .query<{ position: string }>("SELECT max(global_position)::text AS position FROM event_store_events");
      return Number(found.rows[0]!.position);
    }),
  );
  compare.note("the last event", positions[0] === positions[1] ? null : positions.join(" is "));
  return positions[0]!;
}

/** A read that names a change waits for every projection of the Catalog, or for those it needs. */
export async function readAfterWrite(bench: Bench) {
  const { compare, databases } = bench;
  const read = (path: string, position: number) => fresh.after(bench, path, { catalog: position }, "platform admin");
  const paths = [
    "/dimensions?limit=1",
    `/dimensions/${dimension.condition}`,
    "/fields?limit=1",
    `/fields/${field.active}`,
    "/components?limit=1",
    `/components/${component.active}`,
    "/blueprints?limit=1",
    `/blueprints/${blueprint.active}`,
    "/categories?limit=1",
    `/categories/${category.draft}`,
    "/display-templates?limit=1",
    `/display-templates/${template.draft}`,
    "/reference-types?limit=1",
    `/reference-types/${referenceType.active}`,
    "/reference-records?limit=1",
    `/reference-records/${referenceRecord.active}`,
    "/product-contents/content-types",
    `/product-contents/containers/${item.box}/authoring`,
    `/items/gtin-lookup/${barcodes.kept}`,
    "/scope-records?limit=1",
    `/scope-records/${scope.set}`,
    `/scope-records/${scope.set}/journey`,
    "/alias-review?limit=1",
    "/provider-scope-mappings/inbox?limit=1",
    "/provider-scope-discovery/scope-observations?limit=1",
    "/provider-scope-discovery/canonical-scope-record-proposals?limit=1",
    "/bulk-authoring-jobs/active",
    `/bulk-authoring-jobs/${job.open}`,
  ];
  const lines = ["catalog-product-contents-projection"];
  const some: readonly (readonly [path: string, needed: readonly string[]])[] = [
    [`/product-contents/containers/${item.box}`, lines],
    [`/product-contents/contained/${item.pack}`, lines],
    [
      "/items?limit=1",
      ["catalog-admin-catalog-item-projection", "catalog-item-projection", "catalog-blueprint-projection"],
    ],
    [
      `/items/${item.kept}`,
      [
        "catalog-admin-catalog-item-projection",
        "catalog-item-projection",
        "catalog-field-projection",
        "catalog-display-template-projection",
        "catalog-alias-projection",
      ],
    ],
  ];
  paths.push(...some.map(([path]) => path));
  const position = await last(bench);
  for (const path of paths) await compare.same(`${path} before it is there`, 503, read(path, position));
  await bench.sync();
  for (const path of paths) await compare.same(`${path} when it is there`, 200, read(path, position));

  const { rows } = await databases.on("typescript", "catalog").query<{ name: string; version: number }>(
    `SELECT projection_name AS name, subscription_version::int AS version FROM event_subscription_checkpoints
      WHERE source_context_name = 'catalog' ORDER BY projection_name`,
  );
  compare.note("the projections of the Catalog", rows.length >= 20 ? null : `are ${rows.length}`);
  for (const { name, version } of rows) {
    await fresh.applied(bench, "catalog", "catalog", position - 1, [[name, version]]);
    await compare.same(`a read when ${name} is behind`, 503, read(paths[0]!, position));
    for (const [path, needed] of some)
      await compare.same(`${path} when ${name} is behind`, needed.includes(name) ? 503 : 200, read(path, position));
    await fresh.applied(bench, "catalog", "catalog", position, [[name, version]]);
  }
  await compare.same("a read when none is behind", 200, read(paths[0]!, position));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const admin = "platform admin";
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["the dimensions that are to change", 400, at("/dimensions/bulk-lifecycle/confirm", admin, post)],
    ["the fields that are to change", 400, at("/fields/bulk-lifecycle/confirm", admin, post)],
    ["the components that are to change", 400, at("/components/bulk-lifecycle/confirm", admin, post)],
    ["the blueprints that are to change", 400, at("/blueprints/bulk-lifecycle/confirm", admin, post)],
    ["the categories that are to change", 400, at("/categories/bulk-lifecycle/confirm", admin, post)],
    ["the types that are to change", 400, at("/reference-types/bulk-lifecycle/confirm", admin, post)],
    ["the records that are to change", 400, at("/reference-records/bulk-lifecycle/confirm", admin, post)],
    [
      "the templates that are to change, which nobody offers",
      404,
      at("/display-templates/bulk-lifecycle/preview", admin, post),
    ],
    ["a template that is activated", 404, at(`/display-templates/${template.draft}/activate`, admin, post)],
    ["the items that are to change", 400, at("/items/bulk-lifecycle/confirm", admin, post)],
    ["the items that are to be edited", 400, at("/items/bulk-edit/confirm", admin, post)],
    ["the items that are to be removed", 400, at("/items/bulk-remove-drafts/confirm", admin, post)],
    ["the items without a session", 401, at("/items/bulk-publish/confirm", "nobody", post)],
    ["an item that gets a Category", 400, at(`/items/${item.missing}/categories/${category.active}`, admin, post)],
    [
      "an item that loses a Category",
      400,
      at(`/items/${item.missing}/categories/${category.active}`, admin, { method: "DELETE" }),
    ],
    ["the events of a job that is not there", 404, at("/bulk-authoring-jobs/nothing/events", admin)],
    ["names that are read where they are decided about", 404, at("/alias-review/commands", admin)],
    ["how a set is covered", 404, at("/provider-scope-mappings/coverage/nothing", admin)],
    ["when providers are read", 200, at("/provider-scope-discovery/refresh-schedule", admin)],
    ["a provider that is left alone", 404, at("/provider-scope-discovery/refresh-schedule/nothing/pause", admin, post)],
    ["sets that are made", 400, at("/provider-scope-discovery/canonical-scope-record-proposals/create", admin, post)],
    ["the queue of what waits, without a session", 401, at("/attention-queue", "nobody")],
    ["a set that is changed", 404, at(`/scope-records/${scope.set}`, admin, { method: "PUT", body: {} })],
    ["a rule that is read", 404, at(`/components/${component.active}/field-rules/${field.active}`, admin)],
    ["no such path", 404, at("/nothing", admin)],
    ["a path with a slash at its end", 404, at("/dimensions/", admin)],
    ["a method the path does not have", 404, at(`/dimensions/${dimension.draft}`, admin, { method: "DELETE" })],
    ["a preview that is read", 404, at("/fields/bulk-lifecycle/preview", admin)],
    ["an escape a path does not need", 200, at(`/dimensions/${dimension.draft.replaceAll("_", "%5F")}`, admin)],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "POST /api/catalog/fields/{id}/deprecate" });
  const step = (action: string, own: Readonly<{ relayed?: boolean }> = {}) =>
    compare.same(
      `${action}, handed back in part`,
      200,
      at(`/fields/${field.draft}/${action}`, admin, { method: "POST" }),
      own,
    );
  await step("activate");
  await step("deprecate", relay);
  await step("archive");
  await bench.restart();
}

const tables = {
  events: "SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position",
  "events of a caller's trace": `SELECT concat_ws(' ', event_type, trace_state) AS row FROM event_store_events
    WHERE trace_id = '${trace}' ORDER BY global_position`,
  // Two keys may be written in either order.
  "payloads as they are written": "SELECT payload::text AS row FROM event_store_events ORDER BY global_position",
  streams: "SELECT to_jsonb(row)::text AS row FROM event_store_streams row ORDER BY stream_id",
  dimensions: "SELECT to_jsonb(row)::text AS row FROM catalog_dimensions row ORDER BY dimension_id",
  options: "SELECT to_jsonb(row)::text AS row FROM catalog_dimension_options row ORDER BY dimension_id, option_id",
  fields: "SELECT to_jsonb(row)::text AS row FROM catalog_fields row ORDER BY field_id",
  components: "SELECT to_jsonb(row)::text AS row FROM catalog_components row ORDER BY component_id",
  "components as they are answered":
    "SELECT to_jsonb(row)::text AS row FROM catalog_admin_component_detail_pages row ORDER BY component_id",
  blueprints: "SELECT to_jsonb(row)::text AS row FROM catalog_blueprints row ORDER BY blueprint_id",
  "blueprints as they are answered":
    "SELECT to_jsonb(row)::text AS row FROM catalog_admin_blueprint_detail_pages row ORDER BY blueprint_id",
  categories: "SELECT to_jsonb(row)::text AS row FROM catalog_admin_category_detail_pages row ORDER BY category_id",
  "display templates":
    "SELECT to_jsonb(row)::text AS row FROM catalog_display_templates row ORDER BY display_template_id",
  "reference types": "SELECT to_jsonb(row)::text AS row FROM catalog_reference_types row ORDER BY reference_type_id",
  "reference records":
    "SELECT to_jsonb(row)::text AS row FROM catalog_reference_records row ORDER BY reference_record_id",
  items: "SELECT to_jsonb(row)::text AS row FROM catalog_items row ORDER BY catalog_item_id",
  "items as they are listed":
    "SELECT to_jsonb(row)::text AS row FROM catalog_admin_catalog_item_list_pages row ORDER BY catalog_item_id",
  "items as they are answered":
    "SELECT to_jsonb(row)::text AS row FROM catalog_admin_catalog_item_detail_pages row ORDER BY catalog_item_id",
  "what items are shown as":
    "SELECT to_jsonb(row)::text AS row FROM catalog_item_display_identities row ORDER BY catalog_item_id, language_code",
  "references to products":
    "SELECT to_jsonb(row)::text AS row FROM catalog_external_product_references row ORDER BY provider_key, external_key",
  "references to items":
    "SELECT to_jsonb(row)::text AS row FROM catalog_external_catalog_item_references row ORDER BY provider_key, external_key",
  barcodes: "SELECT to_jsonb(row)::text AS row FROM catalog_item_gtins row ORDER BY gtin",
  "names of items": "SELECT to_jsonb(row)::text AS row FROM catalog_item_aliases row ORDER BY alias_hash",
  "names of reference records":
    "SELECT to_jsonb(row)::text AS row FROM catalog_reference_record_aliases row ORDER BY alias_hash",
  "what providers call sets":
    "SELECT to_jsonb(row)::text AS row FROM catalog_provider_scope_mappings row ORDER BY mapping_id",
  "proposed sets":
    "SELECT to_jsonb(row)::text AS row FROM catalog_scope_record_proposals row ORDER BY proposal_id",
  "product contents": "SELECT to_jsonb(row)::text AS row FROM catalog_resolved_product_contents row ORDER BY line_id",
} as const;

/** A page by the ids on it: the API orders these by title or name alone, and some have the same one by now. */
const byId =
  (member: string) =>
  ({ text }: Answer) => {
    const page = JSON.parse(readable(text)) as { items: Record<string, string>[] };
    page.items.sort((left, right) => (left[member]! < right[member]! ? -1 : 1));
    return JSON.stringify(page);
  };
const named: Readonly<Record<string, string>> = {
  items: "catalog_item_id",
  "reference-records": "reference_record_id",
};

/** Everything stored on both sides, and nothing a caller wrote in what the native host tells others. */
export async function stored(bench: Bench) {
  const { compare, databases, fixture, hosts, at } = bench;
  await bench.sync();
  for (const [name, sql] of Object.entries(tables)) {
    const rows = await compare.rows(name, (side) => databases.on(side, "catalog"), sql);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  for (const kind of kinds)
    await compare.same(`${kind} after it all`, 200, at(`/${kind}?limit=500`, "platform admin"), {
      ...(named[kind] ? { told: byId(named[kind]) } : {}),
    });
  for (const dimensionId of [id("dim", 200), ...Object.values(dimension).filter((one) => one !== dimension.missing)])
    await compare.same(`${dimensionId} after it all`, 200, at(`/dimensions/${dimensionId}`, "platform admin"));
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/catalog/dimensions/{id}/options/{optionId}"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `do not hold ${told}`);
    for (const secret of fixture.secrets)
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

type Held = Awaited<ReturnType<ReturnType<Bench["databases"]["on"]>["connect"]>>;
/** A statement with its key, or whatever else holds something until its transaction ends. */
export type Lock = readonly [sql: string, key: string] | ((client: Held) => Promise<unknown>);

/** Holds a stream, so that nobody else can append to it. */
export const heldStream = (stream: string) =>
  ["SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", stream] as const;

/**
 * Asks while a lock is held, one after the other as each waits for it, and lets go when all of them
 * wait. They get the lock in that order. `meanwhile` runs before that and may end the transaction.
 */
export async function whileHeld(
  { databases }: Bench,
  side: Side,
  lock: Lock,
  asks: readonly (() => Promise<Answer>)[],
  meanwhile: (client: Held, side: Side) => Promise<unknown> = async () => {},
) {
  const client = await databases.on(side, "catalog").connect();
  try {
    await client.query("BEGIN");
    if (typeof lock === "function") await lock(client);
    else await client.query(lock[0], [lock[1]]);
    const deadline = Date.now() + 10_000;
    const answers: Promise<Answer>[] = [];
    for (const ask of asks) {
      answers.push(ask());
      for (;;) {
        const { rows } = await client.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rows[0]!.waiting >= answers.length) break;
        if (Date.now() > deadline) throw new Error(`${rows[0]!.waiting} of ${asks.length} changes waited`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    await meanwhile(client, side);
    await client.query("COMMIT");
    return await Promise.all(answers);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

/**
 * Two callers change what both have read, one at either host. The one at the front is told that the
 * other was first, so that it is the native host that has to notice.
 */
export async function bothAtOnce(
  bench: Bench,
  stream: string,
  ask: Ask,
  hashOf: (answer: Answer) => string | null = () => null,
) {
  const asks = [
    ["back", 200, ask],
    ["front", 409, ask],
  ] as const;
  await inTurn(bench, "both at once", heldStream(stream), asks, hashOf);
}

/** Asks for one thing after another at the doors named, each while the ones before it wait for a lock. */
export async function inTurn(
  bench: Bench,
  name: string,
  lock: Lock,
  asks: readonly (readonly [door: "back" | "front", status: number, ask: Ask])[],
  hashOf: (answer: Answer) => string | null = () => null,
  meanwhile?: Parameters<typeof whileHeld>[4],
) {
  const { compare } = bench;
  const told = await Promise.all(
    sides.map((side) =>
      whileHeld(
        bench,
        side,
        lock,
        asks.map(
          ([door, , ask]) =>
            () =>
              compare.alone(name, side, ask, door),
        ),
        meanwhile,
      ),
    ),
  );
  for (const [n, [, status]] of asks.entries()) {
    const [typescript, native] = [told[0]![n]!, told[1]![n]!];
    const hashes = [hashOf(typescript), hashOf(native)] as const;
    if (hashes[0] && hashes[1]) compare.twins.pair(hashes[0], hashes[1]);
    const found = [typescript.status, native.status];
    compare.note(
      `answer ${n}`,
      found.every((one) => one === status) ? null : `is ${found.join(" and ")}, not ${status}`,
    );
    compare.note(`answer ${n}`, compare.twins.difference(readable(typescript.text), readable(native.text)));
  }
}

export const overtaken = (bench: Bench) =>
  bothAtOnce(
    bench,
    `catalog.dimension-${id("dim", 101)}`,
    bench.at(`/dimensions/${id("dim", 101)}/activate`, "platform admin", { method: "POST" }),
  );

const crowded = 12;

/** Many at once, half at either host. Only what must hold afterwards is compared. */
export async function races(bench: Bench) {
  const { compare, at, databases } = bench;
  const native = databases.on("native", "catalog");
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const count = async (sql: string, values: readonly unknown[] = []) =>
    Number(
      (await native.query<{ count: string }>(`SELECT count(*)::text AS count ${sql}`, [...values])).rows[0]?.count,
    );
  const crowd = async (name: string, allowed: readonly number[], asks: readonly Ask[]) => {
    const answers = await atOnce(bench, name, allowed, asks);
    return (status: number) => answers.filter((answer) => answer.status === status).length;
  };
  const post = (path: string, body?: unknown) => at(path, "platform admin", { method: "POST", body });
  const created = id("dim", 500);
  const create = { dimensionId: created, key: "raced", name: "Raced" };

  const one = await crowd(
    "one dimension many times",
    [201, 400, 409],
    Array.from({ length: crowded }, () => post("/dimensions", create)),
  );
  must("one dimension many times: answers", one(201), 1);
  const added = await crowd(
    "many options of one dimension",
    [201, 409],
    Array.from({ length: crowded }, (_, n) =>
      post(`/dimensions/${created}/options`, { optionId: option(500 + n), code: `${n}`, label: `Option ${n}` }),
    ),
  );
  const stream = `catalog.dimension-${created}`;
  must(
    "many options of one dimension: options",
    await count("FROM event_store_events WHERE stream_id = $1 AND event_type = 'catalog.dimension.option-added'", [
      stream,
    ]),
    added(201),
  );
  must(
    "places of the options",
    await count(
      "FROM (SELECT DISTINCT payload->>'displayOrder' FROM event_store_events WHERE stream_id = $1 AND payload ? 'displayOrder') AS places",
      [stream],
    ),
    added(201),
  );
  must(
    "gaps in a stream",
    await count(
      `FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
          HAVING max(stream_version) <> count(*)
            OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
    ),
    0,
  );
}
