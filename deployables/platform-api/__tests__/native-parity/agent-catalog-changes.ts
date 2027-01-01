import { sameKept } from "./agent-call-logs";
import { expected, nobody, told, unavailable, wrong } from "./agent-calls";
import {
  changes as changesOf,
  doors,
  found,
  granted,
  inProgress,
  internal,
  operator,
  unknown,
  type Done,
  type Row,
} from "./agent-changing";
import { forget, sameKeys } from "./agent-kept-keys";
import { during, minted, throughMemberships } from "./agent-operators";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { tables } from "./catalog-changes";
import {
  blueprint,
  category,
  component,
  dimension,
  field,
  inGoodCondition,
  item,
  option,
  referenceRecord,
  words,
} from "./catalog-fixtures";
import { decide, putIn } from "./catalog-items";
import { sides } from "./databases";
import { events } from "./identity-attempts";

/** What an operator agrees to, in the words of each. */
const sentences = {
  "catalog.create-category": "Create Category.",
  "catalog.revise-category": "Revise Category.",
  "catalog.publish-category": "Publish Category.",
  "catalog.deprecate-category": "Deprecate Category.",
  "catalog.archive-category": "Archive Category.",
  "catalog.create-blueprint": "Create Blueprint.",
  "catalog.revise-blueprint": "Revise Blueprint.",
  "catalog.attach-component": "Attach Component.",
  "catalog.detach-component": "Detach Component.",
  "catalog.set-blueprint-fields": "Set Blueprint Fields.",
  "catalog.set-blueprint-dimensions": "Set Blueprint Dimensions.",
  "catalog.set-blueprint-product-resolution-rules": "Set Blueprint Product Resolution Rules.",
  "catalog.publish-blueprint": "Publish Blueprint.",
  "catalog.deprecate-blueprint": "Deprecate Blueprint.",
  "catalog.archive-blueprint": "Archive Blueprint.",
  "catalog.create-reference-record": "Create Reference Record.",
  "catalog.publish-reference-record": "Publish Reference Record.",
  "catalog.create-item": "Create Catalog Item.",
  "catalog.revise-item-metadata": "Revise Catalog Item Metadata.",
  "catalog.assign-blueprint": "Assign Blueprint.",
  "catalog.assign-category": "Assign Category.",
  "catalog.remove-category": "Remove Category.",
  "catalog.set-field-value": "Set Field Value.",
  "catalog.clear-field-value": "Clear Field Value.",
  "catalog.set-tags": "Set Tags.",
  "catalog.set-image-urls": "Set Image Urls.",
  "catalog.set-image-fallback": "Set Image Fallback.",
  "catalog.clear-image-fallback": "Clear Image Fallback.",
  "catalog.link-external-catalog-item-reference": "Link External Catalog Item Reference.",
  "catalog.unlink-external-catalog-item-reference": "Unlink External Catalog Item Reference.",
  "catalog.link-external-product-reference": "Link External Product Reference.",
  "catalog.unlink-external-product-reference": "Unlink External Product Reference.",
  "catalog.publish-item": "Publish Catalog Item.",
  "catalog.archive-item": "Archive Catalog Item.",
  "catalog.remove-draft-item": "Remove Draft Catalog Item.",
} as const;
type Change = keyof typeof sentences;

const text = (en: string, more: Readonly<Record<string, unknown>> = {}) => ({
  defaultLocale: "en",
  values: { en, ...more },
});
const about = { name: text("Agents'"), description: text(words) };
const oneCategory = { categoryId: category.missing };
const oneBlueprint = { blueprintId: blueprint.missing };
const oneRecord = { referenceRecordId: referenceRecord.missing };
const oneItem = { catalogItemId: item.missing };
const reference = { ...oneItem, providerKey: "agents", externalKey: "1" };
const picture = { url: "https://pictures.example/a.png", alt: "A", usage: "permanent", variants: {} };

/** Each with arguments that fit, about a record that is not there. */
const ofNothing: Readonly<Record<Change, Row>> = {
  "catalog.create-category": { ...oneCategory, ...about, key: "agents" },
  "catalog.revise-category": { ...oneCategory, ...about, key: "agents", parentCategoryId: null },
  "catalog.publish-category": oneCategory,
  "catalog.deprecate-category": oneCategory,
  "catalog.archive-category": oneCategory,
  "catalog.create-blueprint": { ...oneBlueprint, ...about, key: "agents" },
  "catalog.revise-blueprint": { ...oneBlueprint, ...about, key: "agents" },
  "catalog.attach-component": { ...oneBlueprint, componentId: component.active },
  "catalog.detach-component": { ...oneBlueprint, componentId: component.active },
  "catalog.set-blueprint-fields": { ...oneBlueprint, fieldRules: [] },
  "catalog.set-blueprint-dimensions": { ...oneBlueprint, dimensionRules: [] },
  "catalog.set-blueprint-product-resolution-rules": { ...oneBlueprint, canonicalDimensionOrder: [] },
  "catalog.publish-blueprint": oneBlueprint,
  "catalog.deprecate-blueprint": oneBlueprint,
  "catalog.archive-blueprint": oneBlueprint,
  "catalog.create-reference-record": { ...oneRecord, ...about, typeKey: "artist", key: "agents" },
  "catalog.publish-reference-record": oneRecord,
  "catalog.create-item": { ...oneItem, title: text("Agents'") },
  "catalog.revise-item-metadata": { ...oneItem, title: text("Agents'"), subtitle: null },
  "catalog.assign-blueprint": { ...oneItem, blueprintId: blueprint.active },
  "catalog.assign-category": { ...oneItem, categoryId: category.active },
  "catalog.remove-category": { ...oneItem, categoryId: category.active },
  "catalog.set-field-value": { ...oneItem, fieldId: field.active, value: 1 },
  "catalog.clear-field-value": { ...oneItem, fieldId: field.active },
  "catalog.set-tags": { ...oneItem, tags: [] },
  "catalog.set-image-urls": { ...oneItem, imageUrls: [] },
  "catalog.set-image-fallback": { ...oneItem, imageFallback: picture },
  "catalog.clear-image-fallback": oneItem,
  "catalog.link-external-catalog-item-reference": reference,
  "catalog.unlink-external-catalog-item-reference": reference,
  "catalog.link-external-product-reference": { ...reference, selectedOptions: [] },
  "catalog.unlink-external-product-reference": reference,
  "catalog.publish-item": oneItem,
  "catalog.archive-item": oneItem,
  "catalog.remove-draft-item": oneItem,
};
const changes = Object.keys(ofNothing) as readonly Change[];

const { asks, alike, change } = changesOf("catalog", sentences, told);

/** Changes one record again and again, each of which stores one event unless it is said to store none. */
const following = (bench: Bench, one: Row) => {
  let version = 0;
  return (name: string, tool: Change, given: Row, status = "draft", stored: 0 | 1 = 1) => {
    const done: Done = { version: (version += stored), status, stored };
    return change(bench, name, tool, { ...one, ...given }, done);
  };
};

/** Whoever does not operate the platform is told nothing of what these do. */
export async function everybody(bench: Bench) {
  const before = await events(bench, "native", "catalog");
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers))
    for (const tool of changes) {
      const its = `${tool} for ${name}`;
      const answers = await alike(bench, its, may === null ? 401 : 200, asks(tool, ofNothing[tool], headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  found(bench, "the events of who may not", await events(bench, "native", "catalog"), before);
  await sameKept(bench, "what was kept of every caller", 200);
  await granted(bench, 1, "platform-admin", accounts.owner);
}

/** What is refused before anything is looked for, and what is not there. */
export async function misfits(bench: Bench) {
  for (const tool of changes) {
    const fits = ofNothing[tool];
    for (const [name, given] of [
      ["more than it takes", { ...fits, more: 1 }],
      ["nothing but its key", {}],
      ["no consent", { ...fits, confirmed: false }],
    ] as const)
      await change(bench, `${tool} given ${name}`, tool, given, null);
    if (!tool.startsWith("catalog.create-")) await change(bench, `${tool} of nothing`, tool, fits, null);
    const [name, one] = Object.entries(fits)[0] as [string, string];
    const kind = one.slice(0, 3);
    // Only this one asks first whether it was given any.
    const isNeeded = (odd: string) => tool === "catalog.publish-reference-record" && odd.trim() === "";
    for (const odd of ["", " ", "nothing", field.active, one.toUpperCase()])
      await change(
        bench,
        `${tool} of ${JSON.stringify(odd)}`,
        tool,
        { ...fits, [name]: odd },
        isNeeded(odd) ? `${name} is required.` : `${name} must start with ${kind}_.`,
      );
  }

  const rule = { dimensionId: dimension.size, required: true, allowedOptionIds: [option(11)] };
  const [create, revise] = ["catalog.create-category", "catalog.revise-category"] as const;
  const [metadata, publish] = ["catalog.revise-item-metadata", "catalog.publish-item"] as const;
  const dimensions = "catalog.set-blueprint-dimensions";
  const both = { name: text("a", { de: 1, fr: null }), description: text("b", { de: [], fr: {}, ja: true }) };
  for (const [tool, given] of [
    [create, { parentCategoryId: field.active }],
    [create, { ...both, displayOrder: 2 ** 31 }],
    [create, { ...both, parentCategoryId: "nothing" }],
    [create, { displayOrder: -(2 ** 31) - 1 }],
    [create, { displayOrder: 2 ** 53 }],
    [create, { displayOrder: -(2 ** 53) }],
    [revise, { parentCategoryId: "" }],
    [revise, { parentCategoryId: field.active, name: both.name }],
    ["catalog.revise-blueprint", both],
    ["catalog.attach-component", { componentId: field.active }],
    ["catalog.attach-component", { componentId: "", blueprintId: "" }],
    ["catalog.set-blueprint-fields", { fieldRules: [{ fieldId: dimension.size, required: true }] }],
    [dimensions, { dimensionRules: [{ ...rule, dimensionId: field.active }] }],
    [dimensions, { dimensionRules: [rule, { ...rule, allowedOptionIds: [option(11), "1"] }] }],
    [dimensions, { dimensionRules: [{ ...rule, appliesWhen: [{ dimensionId: "1", optionIds: [] }] }] }],
    [dimensions, { dimensionRules: [{ ...rule, appliesWhen: [{ dimensionId: dimension.size, optionIds: ["1"] }] }] }],
    ["catalog.set-blueprint-product-resolution-rules", { canonicalDimensionOrder: [field.active] }],
    [metadata, { title: text("a", { de: 1 }) }],
    [metadata, { title: { defaultLocale: "en", values: {} } }],
    [metadata, { title: { defaultLocale: "", values: { " ": " " } } }],
    ["catalog.assign-blueprint", { blueprintId: "1" }],
    ["catalog.assign-category", { categoryId: "1" }],
    ["catalog.set-field-value", { fieldId: "1" }],
    ["catalog.clear-field-value", { requiredFieldIds: [field.active, "1"] }],
    [publish, { expectedVersion: -1, requiredFieldIds: ["1"] }],
    [publish, { expectedVersion: 1.5 }],
    [publish, { expectedVersion: 2 ** 53 }],
    [publish, { expectedVersion: "none" }],
    [publish, { requiredFieldIds: ["1"] }],
  ] as const satisfies readonly (readonly [Change, Row])[])
    await change(bench, `${tool} given ${JSON.stringify(given)}`, tool, { ...ofNothing[tool], ...given }, null);
  await sameKept(bench, "what was kept of misfits", 300);
  await sameKeys(bench, "the keys of misfits", 100);
}

export async function categories(bench: Bench) {
  const made = { categoryId: id("ctg", 700) };
  const next = following(bench, made);
  const [create, revise] = ["catalog.create-category", "catalog.revise-category"] as const;
  const names = { key: " agents ", name: text(" Agents' ", { ja: "\u4ee3\u7406", "no such": " " }) };
  const under = { parentCategoryId: ` ${category.active}\u00a0`, displayOrder: 2 ** 31 - 1 };
  await next("a category", create, { ...names, ...under, categoryId: ` ${made.categoryId}\n` });
  await change(bench, "a category, once more", create, { ...made, ...names }, null);
  const later = { ...names, description: text(words), parentCategoryId: null };
  await next("a category under nothing", revise, later);
  await next("a category in another place", revise, { ...later, displayOrder: -(2 ** 31) });
  await change(
    bench,
    "a category under itself",
    revise,
    { ...made, ...later, parentCategoryId: made.categoryId },
    null,
  );
  await next("a category without a key", revise, { ...later, key: " " });
  await change(bench, "a draft that ends", "catalog.deprecate-category", made, null);
  await next("a category in use", "catalog.publish-category", {}, "active");
  await change(bench, "a category in use, once more", "catalog.publish-category", made, null);
  await next("a category that ends", "catalog.deprecate-category", {}, "deprecated");
  await next("a category put away", "catalog.archive-category", {}, "archived");
  const unused = following(bench, { categoryId: id("ctg", 701) });
  await unused("a category under an empty text", create, { ...names, parentCategoryId: "" });
  await unused("a draft put away", "catalog.archive-category", {}, "archived");
  await sameKept(bench, "what was kept of categories", 20);
  await sameKeys(bench, "the keys of categories", 10);
}

export async function blueprints(bench: Bench) {
  const made = { blueprintId: id("bpr", 700) };
  const next = following(bench, made);
  const [attach, detach] = ["catalog.attach-component", "catalog.detach-component"] as const;
  const [setFields, setDimensions, setOrder] = [
    "catalog.set-blueprint-fields",
    "catalog.set-blueprint-dimensions",
    "catalog.set-blueprint-product-resolution-rules",
  ] as const;
  await next("a blueprint", "catalog.create-blueprint", { ...about, key: "agents" });
  await change(bench, "a blueprint, once more", "catalog.create-blueprint", { ...made, ...about, key: "agents" }, null);
  await next("a blueprint without a description", "catalog.revise-blueprint", { key: "agents'", name: text("B") });
  const print = { componentId: ` ${component.active} ` };
  await next("a component", attach, print);
  await change(bench, "a component, once more", attach, { ...made, ...print }, null);
  await next("no component", detach, print);
  await change(bench, "no component, once more", detach, { ...made, ...print }, null);
  await next("fields", setFields, { fieldRules: [{ fieldId: ` ${field.active}`, required: true }] });
  const rules = [
    { dimensionId: dimension.condition, required: true, allowedOptionIds: [option(2), option(1)] },
    { dimensionId: dimension.size, required: false, allowedOptionIds: [option(11)], appliesWhen: inGoodCondition },
  ];
  await next("dimensions", setDimensions, { dimensionRules: rules });
  const order = { canonicalDimensionOrder: [dimension.size, dimension.condition] };
  await next("their order", setOrder, order);
  await change(
    bench,
    "an order that names one twice",
    setOrder,
    { ...made, canonicalDimensionOrder: [dimension.size, dimension.size] },
    null,
  );
  await next("a blueprint in use", "catalog.publish-blueprint", {}, "active");
  await next("a blueprint that ends", "catalog.deprecate-blueprint", {}, "deprecated");
  await next("a blueprint put away", "catalog.archive-blueprint", {}, "archived");
  await change(bench, "fields of what is put away", setFields, { ...made, fieldRules: [] }, null);
  await sameKept(bench, "what was kept of blueprints", 20);
  await sameKeys(bench, "the keys of blueprints", 10);
}

export async function records(bench: Bench) {
  const made = { referenceRecordId: id("ref", 700) };
  const next = following(bench, made);
  const [create, publish] = ["catalog.create-reference-record", "catalog.publish-reference-record"] as const;
  const names = {
    typeKey: " artist ",
    key: " agents ",
    name: text(" Agents' ", { ja: "\u4ee3\u7406", "no such": " " }),
  };
  const attributes = { code: " 1 ", "a.b": null, deep: { list: [1.5, true] } };
  const relationships = [
    { relationshipType: "part-of", referenceId: referenceRecord.draft },
    { relationshipType: "follows", referenceId: `${referenceRecord.old} ` },
  ];
  const all = { ...names, description: text(words), attributes, relationships };
  await next("a record", create, { ...all, referenceRecordId: ` ${made.referenceRecordId}\n` });
  await change(bench, "a record, once more", create, { ...made, ...all }, null);
  const other = { referenceRecordId: id("ref", 701) };
  for (const [name, given] of [
    ["without a key", { key: " " }],
    ["without a type", { typeKey: " " }],
    ["without a name", { name: { defaultLocale: "en", values: {} } }],
    ["with a key another set has", { typeKey: "set", key: "base" }],
  ] as const)
    await change(bench, `a record ${name}`, create, { ...other, ...all, ...given }, null);
  await next("a record in use", publish, { referenceRecordId: `${made.referenceRecordId} ` }, "active");
  await change(bench, "a record in use, once more", publish, made, null);
  await change(bench, "a record put away, in use", publish, { referenceRecordId: referenceRecord.archived }, null);
  await following(bench, other)("a record of little", create, { typeKey: "artist", key: "b", name: text("B") });
  await sameKept(bench, "what was kept of records", 9);
  await sameKeys(bench, "the keys of records", 9);
}

export async function items(bench: Bench) {
  const made = { catalogItemId: id("cat", 700) };
  const next = following(bench, made);
  const [create, revise] = ["catalog.create-item", "catalog.revise-item-metadata"] as const;
  const title = text(" Agents' ", { ja: "\u4ee3\u7406" });
  await next("an item", create, { title, languageCode: "JA", catalogItemId: `${made.catalogItemId} ` });
  await change(bench, "an item, once more", create, { ...made, title }, null);
  const [subtitle, description] = [text("Of theirs"), text(words)];
  await next("an item with all its texts", revise, { title, subtitle, description });
  await next("an item without a subtitle", revise, { title, subtitle: null });
  await next("a blueprint of it", "catalog.assign-blueprint", { blueprintId: blueprint.active });
  const within = { categoryId: ` ${category.active}` };
  await next("in a category", "catalog.assign-category", within);
  await change(bench, "in it once more", "catalog.assign-category", { ...made, ...within }, null);
  await next("out of it", "catalog.remove-category", within);
  await change(bench, "out of it once more", "catalog.remove-category", { ...made, ...within }, null);

  const [set, clear] = ["catalog.set-field-value", "catalog.clear-field-value"] as const;
  for (const value of [" Base Set ", "", null, true, 0, -2.5, 1e21, [1, "a", null], { b: 1, a: { "10": 2, "9": [] } }])
    await next(`the value ${JSON.stringify(value)}`, set, { fieldId: field.active, value });
  await next("no value", clear, { fieldId: field.active, requiredFieldIds: [` ${field.active}`] });
  await change(bench, "no value, once more", clear, { ...made, fieldId: field.active }, null);
  const kept = { catalogItemId: item.kept, fieldId: field.active };
  await change(bench, "no value of one in use, which it has to have", clear, { ...kept, requiredFieldIds: [] }, null);
  await change(bench, "no value of one in use, without a list", clear, kept, null);

  await next("tags", "catalog.set-tags", { tags: [" b ", "a", "B", "a", ""] });
  await next("pictures", "catalog.set-image-urls", { imageUrls: ["https://pictures.example/2.png", " x ", ""] });
  const [fallback, none] = ["catalog.set-image-fallback", "catalog.clear-image-fallback"] as const;
  const sizes = { " large ": { oneX: " a ", twoX: "" }, small: {}, "10": { oneX: "b" }, "9": { twoX: "c" } };
  await next("a picture for none", fallback, { imageFallback: { ...picture, usage: "loading-only", variants: sizes } });
  await change(bench, "one without an address", fallback, { ...made, imageFallback: { ...picture, url: " " } }, null);
  await next("no picture for none", none, {});
  await change(bench, "no picture for none, once more", none, made, null);

  const chosen = (dimensionId: string, optionId: string) => ({ dimensionId, optionId });
  const selectedOptions = [chosen(` ${dimension.size}`, option(11)), chosen(dimension.condition, `${option(1)} `)];
  for (const [kind, more] of [
    ["product", { selectedOptions }],
    ["catalog-item", {}],
  ] as const) {
    const [link, unlink] = [
      `catalog.link-external-${kind}-reference`,
      `catalog.unlink-external-${kind}-reference`,
    ] as const;
    // A name is what it says, and nothing in it is read as an address is.
    const signs = { providerKey: " \u00c9%41/b ", externalKey: "a/B%25?c=d#e" };
    await next(`a ${kind} elsewhere`, link, { ...signs, ...more });
    await change(bench, `a ${kind} without a name`, link, { ...made, ...signs, externalKey: " ", ...more }, null);
    await next(`no ${kind} elsewhere`, unlink, signs);
    await change(bench, `no ${kind} elsewhere, once more`, unlink, { ...made, ...signs }, null);
  }
  const twice = { providerKey: "a", externalKey: "b", selectedOptions: [selectedOptions[0], selectedOptions[0]] };
  await change(bench, "one dimension twice", "catalog.link-external-product-reference", { ...made, ...twice }, null);
  await next("a draft removed", "catalog.remove-draft-item", {}, "removed");
  await change(bench, "a tag of what is removed", "catalog.set-tags", { ...made, tags: [] }, null);
  await sameKept(bench, "what was kept of items", 40);
  await sameKeys(bench, "the keys of items", 20);
}

/** An item is published once it has all that its Blueprint asks for. */
export async function publishing(bench: Bench) {
  const made = { catalogItemId: id("cat", 710) };
  const next = following(bench, made);
  const publish = "catalog.publish-item";
  const lacks = async (name: string, what: string) => {
    const answers = await change(bench, name, publish, made, null);
    found(bench, `${name}: its words`, wrong(answers)?.includes(what), true);
  };
  const [title, set] = [text("To publish"), "catalog.set-field-value"] as const;
  await next("an item to publish", "catalog.create-item", { title, subtitle: text("Of theirs") });
  await change(bench, "without a blueprint", publish, made, null);
  await next("a blueprint for it", "catalog.assign-blueprint", { blueprintId: blueprint.active });
  await lacks("without its values", `Missing fields: ${field.active}, ${field.draft}`);
  await next("its set", set, { fieldId: field.active, value: "Base Set" });
  await next("its number", set, { fieldId: field.draft, value: 7 });
  await change(bench, "before anything shows it", publish, made, null);
  await bench.sync();
  for (const expectedVersion of ["no_stream", 0, 3, 5])
    await change(bench, `the version ${expectedVersion}`, publish, { ...made, expectedVersion }, null);
  const hints = { blueprintIsActive: false, requiredFieldIds: [field.nameless] };
  await next("published", publish, { expectedVersion: 4, ...hints }, "active");
  await change(bench, "published again", publish, { ...made, expectedVersion: "any" }, null);
  await change(bench, "one in use removed", "catalog.remove-draft-item", made, null);
  await next("one in use put away", "catalog.archive-item", {}, "archived");
  await sameKept(bench, "what was kept of publishing", 10);
  await sameKeys(bench, "the keys of publishing", 6);
}

/** Requests that rest on what an item is in come to an end before that changes. */
export async function decided(bench: Bench) {
  const [assign, remove] = ["catalog.assign-category", "catalog.remove-category"] as const;
  const given = { catalogItemId: item.plain, categoryId: putIn };
  const both = (request: string) => Promise.all(sides.map((side) => decide(bench, side, request)));
  const outcome = async (request: string, wanted: string) => {
    for (const side of sides) {
      const { rows } = await bench.databases
        .on(side, "marketplace")
        .query<{ status: string }>("SELECT status FROM event_request_terminals WHERE request_id = $1", [request]);
      found(bench, `${request}, ${side}`, rows[0]?.status, wanted);
    }
  };
  for (const [request, tool, version] of [
    ["a request before an agent's category", assign, 2],
    ["a request before an agent takes it out", remove, 3],
  ] as const) {
    for (const open of await both(request)) await open();
    await change(bench, `a change after ${request}`, tool, given, { version, status: "draft" });
    await outcome(request, "ABORTED");
  }
  const lost = "an agent's request nobody can say the end of";
  const opening = await both(lost);
  await change(bench, `a change after ${lost}`, assign, given, null);
  for (const open of opening) await open();
  await change(bench, `a change once ${lost} was found`, assign, given, { version: 4, status: "draft" });
  await outcome(lost, "ABORTED");
  await sameKept(bench, "what was kept of requests", 4);
  await sameKeys(bench, "the keys of requests", 4);
}

/** Where the Catalog fails, nobody knows what came of the change, and its key stays used. */
export async function failures(bench: Bench) {
  const move = async (from: string, to: string) => {
    for (const side of sides) await bench.databases.on(side, "catalog").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  for (const [table, tool, given] of [
    ["event_store_events", "catalog.clear-field-value", { catalogItemId: item.kept, fieldId: field.active }],
    ["event_store_streams", "catalog.set-tags", { catalogItemId: item.plain, tags: ["a"] }],
  ] as const) {
    const ask = asks(tool, given, operator(bench));
    await move(table, `${table}_away`);
    const its = `${tool} without ${table}`;
    expected(bench, its, await alike(bench, its, 200, ask), `${internal} ${unknown}`);
    await move(`${table}_away`, table);
    for (const door of doors)
      expected(bench, `${its}, ${door}`, await alike(bench, `${its}, ${door}`, 200, ask, door), inProgress);
  }
  await sameKept(bench, "what was kept of failures", 2);
  await sameKeys(bench, "the keys of failures", 2);
}

/** Both sides have stored the same, in every column. */
export async function stored(bench: Bench) {
  const { compare, databases, sync } = bench;
  await sync();
  for (const [name, sql] of Object.entries(tables))
    await compare.rows(name, (side) => databases.on(side, "catalog"), sql);
}

/** One key changes something once, however many ask at once. */
export async function crowds(bench: Bench) {
  const ask = asks("catalog.set-tags", { catalogItemId: item.plain, tags: ["at once"] }, operator(bench))("native");
  const before = await events(bench, "native", "catalog");
  const crowd = Array.from({ length: 8 }, () => ask);
  const once = await atOnce(bench, "one key many times", [200], crowd);
  const odd = once.map((native) => wrong({ native, typescript: native }));
  found(bench, "what else is told of one key", odd.filter((it) => it !== null && it !== inProgress).length, 0);
  found(bench, "the events of one key", await events(bench, "native", "catalog"), before + 1);
  await forget(bench);
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, isOperator) => {
    const some = ["catalog.publish-category", "catalog.archive-blueprint", "catalog.archive-item"] as const;
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? changes.filter((one) => !one.startsWith("catalog.create-")) : some) {
        const its = `${tool} for the ${name} ${when}`;
        const may = isOperator && name !== "agent without operations" && name !== "agent that reads";
        const answers = await alike(bench, its, 200, asks(tool, ofNothing[tool], headers));
        bench.compare.note(its, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
      }
  });
  await forget(bench);
}

/** No log says what an operator wrote or what proves something. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, said] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted, "Agents'", "Base Set", "changed 1"])
      compare.note(name, said.includes(one) ? "holds what it must not" : null);
}
