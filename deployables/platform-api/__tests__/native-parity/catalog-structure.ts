import type { Bench } from "./bench";
import { id } from "./callers";
import { ids } from "./catalog-authored";
import { changing, drafts, lives } from "./catalog-changes";
import { blueprint, category, component, dimension, field, inGoodCondition, option, words } from "./catalog-fixtures";

type Body = Readonly<Record<string, unknown>>;

const clause = (dimensionId: string, ...optionIds: readonly string[]) => ({ dimensionId, optionIds });

/** What each kind of record is told about its key, its name and its description. */
const described = [
  [400, { name: undefined }],
  [400, { name: " " }],
  [400, { name: { values: { ja: "\u540d" } } }],
  [201, { key: " " }],
  [201, { description: undefined }],
  [201, { description: null }],
  [201, { description: "" }],
  [201, { description: { values: { ja: " \u540d " } }, more: 1 }],
] as const;

export async function components(bench: Bench) {
  const change = changing(bench);
  const made = id("cmp", 900);
  const about = { componentId: made, key: " Print Run ", name: " Print Run ", description: words };
  const [create, revise] = [
    ["POST", "/components"],
    ["PUT", `/components/${made}`],
  ] as const;
  await change("revised before it is there", 400, revise, about);
  await change("activated before it is there", 400, ["POST", `/components/${made}/activate`]);
  await change("created", 201, create, about);
  await change("created again", 400, create, about);
  await change("created again at the other host", 400, create, about, { door: "back" });
  for (const [name, componentId] of ids(made, field.active))
    await change(`an id that is ${name}`, 400, create, { ...about, componentId });
  await change("a path of another kind", 400, ["PUT", `/components/${field.active}`], about);
  let n = 910;
  for (const [status, own] of described)
    await change(`with ${JSON.stringify(own)}`, status, create, {
      ...about,
      componentId: id("cmp", (n += 1)),
      key: `another ${n}`,
      ...own,
    });

  // A revision that says nothing about it keeps what it said.
  await change("revised without a description", 200, revise, { key: "print", name: "Print" });
  for (const description of ["", null, { values: {} }, "Later"])
    await change(`revised with the description ${JSON.stringify(description)}`, 200, revise, {
      key: "print",
      name: "Print",
      description,
    });
  await change("revised without a name", 400, revise, { key: "print" });
  await change("revised at the other host", 200, revise, about, { door: "back" });

  const fieldRule = (name: string, status: number, body: Body, on: string = made) =>
    change(`field rule: ${name}`, status, ["POST", `/components/${on}/field-rules`], body);
  const noField = (name: string, status: number, fieldId: string, on: string = made) =>
    change(`field rule taken away: ${name}`, status, ["DELETE", `/components/${on}/field-rules/${fieldId}`]);
  await fieldRule("one", 201, { fieldId: field.draft, required: true });
  await fieldRule("one with blanks", 201, { fieldId: ` ${field.active}\n`, required: false, more: 1 });
  await fieldRule("one again", 400, { fieldId: field.active, required: true });
  await fieldRule("of a field that is not there", 201, { fieldId: "fld_\u00e9", required: true });
  await fieldRule("in capitals", 201, { fieldId: "fld_B", required: true });
  await fieldRule("in small letters", 201, { fieldId: "fld_b", required: true });
  for (const [name, fieldId] of ids(field.active, dimension.size))
    await fieldRule(`an id that is ${name}`, 400, { fieldId, required: true });
  for (const required of [undefined, null, "true", 1])
    await fieldRule(`required: ${JSON.stringify(required)}`, 400, { fieldId: field.draft, required });
  await fieldRule("all of it wrong", 400, { fieldId: 1, required: 1 });
  await fieldRule("on a path of another kind", 400, { fieldId: field.active, required: true }, field.active);
  await fieldRule("before a component is there", 400, { fieldId: field.active, required: true }, component.missing);
  await fieldRule("when all is over", 400, { fieldId: field.active, required: true }, component.archived);
  await fieldRule("of an old one", 400, { fieldId: field.active, required: true }, component.old);
  await fieldRule("of an old one, another", 201, { fieldId: field.signs, required: true }, component.old);
  await fieldRule("of one nobody uses any more", 201, { fieldId: field.active, required: true }, component.deprecated);
  await noField("one", 200, field.draft);
  await noField("one again", 400, field.draft);
  await noField("one with blanks", 200, `%20${field.active}%20`);
  await noField("an odd one", 200, "fld_%C3%A9");
  await noField("of another kind", 400, dimension.size);
  await noField("on a path of another kind", 400, dimension.size, field.active);
  await noField("before a component is there", 400, field.active, component.missing);
  await noField("when all is over", 400, field.missing, component.archived);
  await noField("of one in use", 200, field.active, component.active);

  const { condition, size } = dimension;
  const dimensionRule = (name: string, status: number, body: Body, on: string = made) =>
    change(`dimension rule: ${name}`, status, ["POST", `/components/${on}/dimension-rules`], body);
  const noDimension = (name: string, status: number, dimensionId: string, on: string = made) =>
    change(`dimension rule taken away: ${name}`, status, [
      "DELETE",
      `/components/${on}/dimension-rules/${dimensionId}`,
    ]);
  const other = (n: number, own: Body = {}) => ({ dimensionId: id("dim", n), required: true, ...own });
  await dimensionRule("without options", 201, { dimensionId: size, required: true });
  await dimensionRule("again", 400, { dimensionId: size, required: true });
  await dimensionRule("with options in another order", 201, {
    dimensionId: ` ${condition} `,
    required: false,
    allowedOptionIds: [option(3), ` ${option(1)}`, option(2), option(1), "chc_B", "chc_b", "chc_\u00e4", "chc_10"],
    appliesWhen: [clause(size, option(12), option(11), option(12)), clause("dim_\u00e9")],
    more: 1,
  });
  await dimensionRule("without options at all", 201, other(901, { allowedOptionIds: [], appliesWhen: [] }));
  await dimensionRule("that always applies", 201, other(902, { appliesWhen: null }));
  for (const allowedOptionIds of [null, "chc_1", {}, [option(1), size], [1], [""]])
    await dimensionRule(`with the options ${JSON.stringify(allowedOptionIds)}`, 400, other(903, { allowedOptionIds }));
  for (const required of [undefined, null, "true", 1])
    await dimensionRule(`required: ${JSON.stringify(required)}`, 400, other(903, { required }));
  for (const appliesWhen of [{}, "a", 7, [null], [clause(option(1))], [{ dimensionId: size }], [clause(size, size)]])
    await dimensionRule(`that applies when ${JSON.stringify(appliesWhen)}`, 400, other(903, { appliesWhen }));
  await dimensionRule("all of it wrong", 400, { dimensionId: 1, allowedOptionIds: 1, required: 1, appliesWhen: 1 });
  await dimensionRule("all but its dimension wrong", 400, other(903, { allowedOptionIds: 1, required: 1 }));
  await dimensionRule("two of it wrong", 400, other(903, { required: 1, appliesWhen: 1 }));
  await dimensionRule("of itself", 400, other(903, { appliesWhen: [clause(id("dim", 903), option(1))] }));
  await dimensionRule(
    "of one dimension twice",
    400,
    other(903, { appliesWhen: [clause(size, option(11)), clause(size, option(12))] }),
  );
  await dimensionRule(
    "of one dimension twice and of itself",
    400,
    other(903, { appliesWhen: [clause(size), clause(size), clause(id("dim", 903))] }),
  );
  for (const [name, dimensionId] of ids(size, field.active))
    await dimensionRule(`an id that is ${name}`, 400, other(903, { dimensionId }));
  await dimensionRule("on a path of another kind", 400, other(903), field.active);
  await dimensionRule("before a component is there", 400, other(903), component.missing);
  await dimensionRule("when all is over", 400, other(903), component.archived);
  await dimensionRule("of an old one", 400, { dimensionId: size, required: true }, component.old);
  await dimensionRule("of an old one, another", 201, other(903), component.old);
  await noDimension("one", 200, size);
  await noDimension("one again", 400, size);
  await noDimension("of another kind", 400, field.active);
  await noDimension("on a path of another kind", 400, field.active, field.active);
  await noDimension("before a component is there", 400, size, component.missing);
  await noDimension("when all is over", 400, size, component.archived);
  await noDimension("of an old one", 200, size, component.old);
  await noDimension("of one in use", 200, condition, component.active);

  for (const [which, status] of [
    ["old", 200],
    ["deprecated", 200],
    ["archived", 400],
  ] as const)
    await change(`revised when it is ${which}`, status, ["PUT", `/components/${component[which]}`], {
      key: which,
      name: "Later",
    });
  await lives(change, "components", made);
}

export async function blueprints(bench: Bench) {
  const change = changing(bench);
  const made = id("bpr", 900);
  const about = { blueprintId: made, key: " Single Card ", name: " Single Card ", description: words };
  const [create, revise] = [
    ["POST", "/blueprints"],
    ["PUT", `/blueprints/${made}`],
  ] as const;
  await change("revised before it is there", 400, revise, about);
  await change("published before it is there", 400, ["POST", `/blueprints/${made}/publish`]);
  await change("created", 201, create, about);
  await change("created again", 400, create, about);
  await change("created again at the other host", 400, create, about, { door: "back" });
  for (const [name, blueprintId] of ids(made, field.active))
    await change(`an id that is ${name}`, 400, create, { ...about, blueprintId });
  await change("a path of another kind", 400, ["PUT", `/blueprints/${field.active}`], about);
  let n = 910;
  for (const [status, own] of described)
    await change(`with ${JSON.stringify(own)}`, status, create, {
      ...about,
      blueprintId: id("bpr", (n += 1)),
      key: `another ${n}`,
      ...own,
    });
  // Unlike a Component's, a revision that says nothing about it empties what it said.
  for (const description of [undefined, "Later", "", null])
    await change(`revised with the description ${JSON.stringify(description)}`, 200, revise, {
      key: "card",
      name: "Card",
      description,
    });
  await change("revised at the other host", 200, revise, about, { door: "back" });

  const part = (name: string, status: number, method: "POST" | "DELETE", componentId: string, on: string = made) =>
    change(`${method} a component: ${name}`, status, [method, `/blueprints/${on}/components/${componentId}`]);
  await part("one", 201, "POST", component.draft);
  await part("one again", 400, "POST", component.draft);
  await part("one with blanks", 201, "POST", `%20${component.active}%20`);
  await part("one that is not there", 201, "POST", component.missing);
  await part("one in capitals", 201, "POST", "cmp_B");
  await part("one in small letters", 201, "POST", "cmp_b");
  await part("one", 200, "DELETE", component.draft);
  await part("one again", 400, "DELETE", component.draft);
  for (const method of ["POST", "DELETE"] as const) {
    await part("of another kind", 400, method, field.active);
    await part("on a path of another kind", 400, method, field.active, field.active);
    await part("before a blueprint is there", 400, method, component.active, blueprint.missing);
    for (const which of ["active", "deprecated", "archived"] as const)
      await part(`when it is ${which}`, 400, method, component.active, blueprint[which]);
  }

  const setFields = (name: string, status: number, fieldRules: readonly unknown[], on: string = made) =>
    change(`fields: ${name}`, status, ["PUT", `/blueprints/${on}/fields`], { fieldRules });
  const has = (fieldId: string, required: boolean, more: Body = {}) => ({ fieldId, required, ...more });
  await setFields("two", 200, [has(field.draft, true), has(field.active, false, { more: 1 })]);
  await setFields(
    "letters of both sizes",
    200,
    ["fld_b", "fld_\u00e4", "fld_B", "fld_a", "fld_10", "fld_9"].map((one) => has(one, true)),
  );
  await setFields("one twice", 400, [has(field.active, true), has(field.draft, true), has(field.active, false)]);
  await setFields("none", 200, []);
  for (const wrong of [
    undefined,
    null,
    {},
    "a",
    [null],
    [has(field.active, true), { fieldId: field.draft }],
    [{ fieldId: field.draft, required: "true" }],
    [{ fieldId: dimension.size, required: 1 }],
  ])
    await setFields(`the rules ${JSON.stringify(wrong)}`, 400, wrong as never);
  await setFields(
    "of one in use, as they are",
    400,
    [has(field.active, true), has(field.draft, true)],
    blueprint.active,
  );
  await setFields("of one in use, one less", 400, [has(field.active, false)], blueprint.active);
  await setFields("of one in use, another", 400, [has(field.active, false), has(field.signs, false)], blueprint.active);
  await setFields(
    "of one in use, one twice",
    400,
    [has(field.active, false), has(field.active, false)],
    blueprint.active,
  );
  await setFields("of one in use, eased", 200, [has(field.draft, false), has(field.active, true)], blueprint.active);
  await setFields("of one in use, stricter", 400, [has(field.draft, true), has(field.active, false)], blueprint.active);
  await setFields(
    "of one in use, eased again",
    200,
    [has(field.active, false), has(field.draft, false)],
    blueprint.active,
  );
  await setFields("of one nobody uses any more", 400, [has(field.active, false)], blueprint.deprecated);
  await setFields("before a blueprint is there", 400, [], blueprint.missing);
  await setFields("on a path of another kind", 400, [], field.active);

  const { condition, size } = dimension;
  const setDimensions = (name: string, status: number, dimensionRules: readonly unknown[], on: string = made) =>
    change(`dimensions: ${name}`, status, ["PUT", `/blueprints/${on}/dimensions`], { dimensionRules });
  const chosen = (dimensionId: string, own: Body = {}) => ({
    dimensionId,
    required: true,
    allowedOptionIds: [option(2), option(1), option(2)],
    ...own,
  });
  const setOrder = (name: string, status: number, canonicalDimensionOrder: readonly string[], on: string = made) =>
    change(`order: ${name}`, status, ["PUT", `/blueprints/${on}/product-resolution-rules`], {
      canonicalDimensionOrder,
    });
  const publish = (name: string, status: number, on: string = made) =>
    change(`published ${name}`, status, ["POST", `/blueprints/${on}/publish`]);
  await setDimensions("two", 200, [
    chosen(size, { appliesWhen: [clause(condition, option(2), option(1)), clause("dim_\u00e9")], more: 1 }),
    chosen(condition, { required: false, allowedOptionIds: [], appliesWhen: null }),
  ]);
  await publish("without an order", 400);
  for (const [name, status, order] of [
    ["none", 400, []],
    ["one is missing", 400, [size]],
    ["one is there twice", 400, [size, size]],
    ["one is there again", 400, [size, condition, size]],
    ["another one", 400, [size, dimension.draft]],
    ["all", 200, [size, condition]],
    ["all, the other way round", 200, [condition, size]],
    ["all, with blanks around one", 200, [` ${size} `, condition]],
    ["all, back again", 200, [condition, size]],
  ] as const)
    await setOrder(name, status, order);
  for (const wrong of [undefined, null, {}, size, [size, 7], [size, option(1)]])
    await setOrder(`that is ${JSON.stringify(wrong)}`, 400, wrong as never);
  await setDimensions("one goes and one comes", 200, [chosen("dim_b"), chosen(size)]);
  await publish("with an order that lacks one", 400);
  await setDimensions("one twice", 400, [chosen(size), chosen(condition), chosen(size)]);
  await setDimensions("of itself", 400, [chosen(size, { appliesWhen: [clause(size, option(1))] })]);
  await setDimensions("on one dimension twice", 400, [
    chosen(size, { appliesWhen: [clause(condition), clause(condition)] }),
  ]);
  await setDimensions("on one dimension twice, one twice and of itself", 400, [
    chosen(size, { appliesWhen: [clause(condition), clause(condition)] }),
    chosen(size, { appliesWhen: [clause(size)] }),
  ]);
  for (const [name, wrong] of [
    ["no list", {}],
    ["nothing", null],
  ] as const)
    await setDimensions(`that are ${name}`, 400, wrong as never);
  for (const [name, own] of [
    ["another kind of id", { dimensionId: option(1) }],
    ["no options", { allowedOptionIds: undefined }],
    ["an option of another kind", { allowedOptionIds: [option(1), "large"] }],
    ["no word on whether it is required", { required: undefined }],
    ["a text for whether it is required", { required: "true" }],
    ["one clause for a list", { appliesWhen: {} }],
    ["a clause of another kind", { appliesWhen: [clause(condition), clause(option(1))] }],
    ["a clause without options", { appliesWhen: [{ dimensionId: condition }] }],
    ["all of it wrong", { dimensionId: 1, allowedOptionIds: 1, required: 1, appliesWhen: 1 }],
  ] as const)
    await setDimensions(`with ${name}`, 400, [chosen(size), chosen(condition, own)]);
  await setDimensions("with nothing for a rule", 400, [null]);

  // One in use only takes more options of the dimensions it has.
  const used = (own: Body = {}, sizes: Body = {}) => [
    chosen(size, { allowedOptionIds: [option(11)], appliesWhen: inGoodCondition, ...sizes }),
    chosen(condition, { allowedOptionIds: [option(1), option(2)], ...own }),
  ];
  const more = { allowedOptionIds: [option(3), ` ${option(1)} `, option(2), option(3)] };
  for (const [name, status, dimensionRules] of [
    ["the same", 400, used()],
    ["one option less", 400, used({ allowedOptionIds: [option(1)] })],
    ["another option", 400, used({ allowedOptionIds: [option(1), option(3)] })],
    ["every option", 400, used({ allowedOptionIds: [] })],
    ["optional", 400, used({ ...more, required: false })],
    ["at all times", 400, used(more, { appliesWhen: null })],
    ["one dimension less", 400, used(more).slice(1)],
    ["one dimension more", 400, [...used(more), chosen("dim_b")]],
    ["one twice", 400, [...used(more), chosen(condition)]],
    ["one option more", 200, used(more)],
    ["that option once more", 400, used(more)],
    ["one less again", 400, used()],
  ] as const)
    await setDimensions(`of one in use, ${name}`, status, dimensionRules, blueprint.active);
  for (const which of ["active", "deprecated", "archived"] as const) {
    await setDimensions(`when it is ${which}`, 400, [], blueprint[which]);
    await setOrder(`when it is ${which}`, 400, [], blueprint[which]);
  }
  await setDimensions("before a blueprint is there", 400, [], blueprint.missing);
  await setOrder("before a blueprint is there", 400, [], blueprint.missing);
  await setOrder("on a path of another kind", 400, [], field.active);
  await setOrder("in the end", 200, ["dim_b", size]);
  await setDimensions("one without options", 200, [chosen("dim_b", { allowedOptionIds: [] }), chosen(size)]);
  await publish("while one allows no option", 400);
  await setDimensions("with options again", 200, [chosen("dim_b"), chosen(size)]);
  await publish("an old one without an order", 400, blueprint.old);
  await setOrder("of an old one", 200, [dimension.missing, size], blueprint.old);
  await publish("an old one", 200, blueprint.old);
  await publish("one without dimensions", 200, blueprint.draft);

  for (const [which, status] of [
    ["active", 200],
    ["deprecated", 200],
    ["archived", 400],
  ] as const)
    await change(`revised when it is ${which}`, status, ["PUT", `/blueprints/${blueprint[which]}`], {
      key: which,
      name: "Later",
    });
  await lives(change, "blueprints", made, "publish");

  const ending = [id("bpr", 980), id("bpr", 981)] as const;
  for (const blueprintId of ending)
    await change(`${blueprintId} to archive`, 201, create, { ...about, blueprintId, key: blueprintId });
  await drafts(bench, "blueprints", [...ending, id("dtp", 951)]);
}

export async function categories(bench: Bench) {
  const change = changing(bench);
  const made = id("ctg", 900);
  const about = {
    categoryId: made,
    key: " Trading Cards ",
    name: " Trading Cards ",
    description: words,
    parentCategoryId: category.active,
    displayOrder: 3,
  };
  const [create, revise] = [
    ["POST", "/categories"],
    ["PUT", `/categories/${made}`],
  ] as const;
  await change("revised before it is there", 400, revise, about);
  await change("created", 201, create, about);
  await change("created again", 400, create, about);
  await change("created again at the other host", 400, create, about, { door: "back" });
  for (const [name, categoryId] of ids(made, field.active))
    await change(`an id that is ${name}`, 400, create, { ...about, categoryId });
  await change("a path of another kind", 400, ["PUT", `/categories/${field.active}`], about);

  let n = 910;
  for (const [status, own] of [
    ...described,
    [201, { parentCategoryId: undefined }],
    [201, { parentCategoryId: null }],
    [201, { parentCategoryId: "" }],
    [201, { parentCategoryId: ` ${category.missing}\n` }],
    [400, { parentCategoryId: " " }],
    [400, { parentCategoryId: field.active }],
    [400, { parentCategoryId: 7 }],
    [400, { parentCategoryId: "ctg" }],
    [201, { displayOrder: undefined }],
    [201, { displayOrder: null }],
    [201, { displayOrder: -2147483648 }],
    [201, { displayOrder: 2147483647 }],
    [400, { displayOrder: 2147483648 }],
    [400, { displayOrder: -2147483649 }],
    [400, { displayOrder: 1.5 }],
    [400, { displayOrder: "1" }],
    [400, { displayOrder: true }],
    [400, { displayOrder: [] }],
    // What is wrong first is told first.
    [400, { parentCategoryId: "x", displayOrder: "1" }],
    [400, { name: " ", displayOrder: "1" }],
    [201, { marketplaceFacts: undefined }],
    [201, { marketplaceFacts: {} }],
    [201, { marketplaceFacts: { ebay: { gameName: " Flesh and Blood\n" } } }],
    [201, { marketplaceFacts: { ebay: { gameName: "\u{1f409}".repeat(40) } } }],
    [400, { marketplaceFacts: { ebay: { gameName: "\u{1f409}".repeat(41) } } }],
    [400, { marketplaceFacts: null }],
    [400, { marketplaceFacts: [] }],
    [400, { marketplaceFacts: "eBay" }],
    [400, { marketplaceFacts: { ebay: 1, tcgplayer: {} } }],
    [400, { marketplaceFacts: { ebay: null } }],
    [400, { marketplaceFacts: { ebay: {} } }],
    [400, { marketplaceFacts: { ebay: { gameName: 7 } } }],
    [400, { marketplaceFacts: { ebay: { gameName: " " } } }],
    [400, { marketplaceFacts: { ebay: { gameName: "a", game: "b" } } }],
    // Both are wrong, and only one is told.
    [400, { marketplaceFacts: null, displayOrder: "1" }],
    [400, { marketplaceFacts: null, parentCategoryId: "x" }],
  ] as const)
    await change(`with ${JSON.stringify(own)}`, status, create, {
      ...about,
      categoryId: id("ctg", (n += 1)),
      key: `another ${n}`,
      ...own,
    });
  for (const written of ["-0", "4.0", "1.2E+1", "1e-7"])
    await change(
      `with the place written ${written}`,
      written === "1e-7" ? 400 : 201,
      create,
      JSON.stringify({ ...about, categoryId: id("ctg", (n += 1)), key: `another ${n}` }).replace(
        '"displayOrder":3',
        `"displayOrder":${written}`,
      ),
    );

  // A revision keeps the place it does not name, and not the parent.
  await change("revised without a place", 200, revise, { ...about, displayOrder: undefined });
  await change("revised with a place that is nothing", 200, revise, { ...about, displayOrder: null });
  await change("revised with another place", 200, revise, { ...about, displayOrder: -1 });
  await change("revised without a parent", 200, revise, { key: "cards", name: "Cards" });
  await change("revised with a parent", 200, revise, { ...about, parentCategoryId: category.draft });
  await change("revised with no place", 400, revise, { ...about, displayOrder: 0.5 });
  // It keeps what it does not name of marketplaces too.
  const game = { marketplaceFacts: { ebay: { gameName: "Flesh and Blood" } } };
  await change("revised with a game", 200, revise, { ...about, ...game });
  await change("revised without a game", 200, revise, about);
  await change("revised with a game that is nothing", 400, revise, { ...about, marketplaceFacts: null });
  await change("revised to name no game", 200, revise, { ...about, marketplaceFacts: {} });
  await change("revised at the other host", 200, revise, about, { door: "back" });

  // Nothing is under itself, however far down.
  const [child, last, absent] = [id("ctg", 970), id("ctg", 971), id("ctg", 972)];
  const under = (name: string, status: number, categoryId: string, parentCategoryId: string, own: Body = {}) =>
    change(name, status, create, { ...about, categoryId, key: categoryId, parentCategoryId, ...own });
  const move = (name: string, status: number, categoryId: string, parentCategoryId: unknown, own: Body = {}) =>
    change(name, status, ["PUT", `/categories/${categoryId}`], {
      ...about,
      key: categoryId,
      parentCategoryId,
      ...own,
    });
  await under("created under itself", 400, child, ` ${child}`, { displayOrder: "1" });
  await under("created under one", 201, child, made);
  await under("created under that one", 201, last, child);
  await move("put under itself", 400, made, made, { displayOrder: "1" });
  await move("put under itself without a name", 400, made, made, { name: " " });
  await move("put under the one below it", 400, made, child);
  await move("put under the last one below it", 400, made, last, { displayOrder: "1" });
  await under("created again under the last one below it", 400, made, last);
  await under("under one that is not there", 201, id("ctg", 973), absent);
  await move("one that is not there, put under the one below it", 400, absent, id("ctg", 973));
  await under("one that is not there, created under the one below it", 400, absent, id("ctg", 973));
  await move("one that is not there, put under itself", 400, absent, absent);
  await move("the last one, put elsewhere", 200, last, category.active);
  await move("put under what was the last one below it", 200, made, last);
  await under("created under one that is under itself", 201, id("ctg", 974), category.nameless);
  await move("one under itself, left there", 400, category.nameless, category.nameless);
  await move("one under itself, put under the one below it", 400, category.nameless, id("ctg", 974));
  await move("one under itself, put elsewhere", 200, category.nameless, null);
  await move("one that is over, put under itself", 400, category.archived, category.archived);

  for (const [which, status] of [
    ["active", 200],
    ["old", 200],
    ["deprecated", 200],
    ["archived", 400],
  ] as const)
    await change(`revised when it is ${which}`, status, ["PUT", `/categories/${category[which]}`], {
      key: which,
      name: "Later",
    });
  await lives(change, "categories", made, "publish");

  const [unused, used, parent] = [id("ctg", 980), id("ctg", 981), id("ctg", 982)];
  for (const categoryId of [unused, used, parent])
    await change(`${categoryId} to archive`, 201, create, { ...about, categoryId, key: categoryId });
  await drafts(bench, "categories", [unused, used, id("dtp", 952)]);
  const archived = (name: string, status: number) =>
    change(`a draft archived ${name}`, status, ["POST", `/categories/${parent}/archive`]);
  for (let n = 983; n < 987; n += 1) {
    const child = { ...about, categoryId: id("ctg", n), key: `under a draft ${n}`, name: `Under a draft ${n}` };
    await change(`${n} under a draft`, 201, create, { ...child, parentCategoryId: parent });
    await change(`${n} under a draft, published`, 200, ["POST", `/categories/${child.categoryId}/publish`]);
  }
  await bench.sync();
  await archived("with more under it than are named", 400);

  // A draft that is over is still a place to be under, and its own place still counts.
  const [below, kept, moved] = [id("ctg", 987), id("ctg", 988), id("ctg", 989)];
  const end = (name: string, status: number, categoryId: string) =>
    change(name, status, ["POST", `/categories/${categoryId}/archive`]);
  await under("created under a draft that was archived", 201, below, unused);
  await move("a draft that was archived, put under the one below it", 400, unused, below);
  await move("a draft that was archived, put under itself", 400, unused, unused);
  await move("a draft that was archived, put elsewhere", 400, unused, null);
  await end("a draft archived under one that is", 200, below);
  await under("a draft to keep", 201, kept, made);
  await under("created under the draft to keep", 201, moved, kept);
  await change("published under the draft to keep", 200, ["POST", `/categories/${moved}/publish`]);
  await bench.sync();
  await end("a draft archived with one published under it", 400, kept);
  await move("the draft to keep, put under the one below it", 400, kept, moved);
  await move("the published one, put under an archived one", 200, moved, below);
  await bench.sync();
  await end("a draft archived after what was under it moved", 200, kept);
}
