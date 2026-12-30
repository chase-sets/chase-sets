import { everyCaller, type Bench } from "./bench";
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
} from "./catalog-fixtures";

const about = { key: "new", name: "New", valueType: "string", behavior: {} };

/** Each route is asked for what is not there, so nothing changes. */
export async function callers(bench: Bench) {
  const ofDimension = `/dimensions/${dimension.missing}`;
  const ofOption = `${ofDimension}/options/${option(999)}`;
  const ofField = `/fields/${field.missing}`;
  const [ofTemplate, ofType, ofRecord] = [
    `/display-templates/${template.missing}`,
    `/reference-types/${referenceType.missing}`,
    `/reference-records/${referenceRecord.missing}`,
  ] as const;
  const [ofComponent, ofBlueprint, ofCategory] = [
    `/components/${component.missing}`,
    `/blueprints/${blueprint.missing}`,
    `/categories/${category.missing}`,
  ] as const;
  const ofContainer = `/product-contents/containers/${item.missing}`;
  const ofItem = `/items/${item.missing}`;
  await everyCaller(bench, "catalog.view", [
    ["GET", "/product-contents/content-types", 200],
    ["GET", "/product-contents/inclusion-policies", 200],
    ["GET", ofContainer, 200],
    ["GET", `${ofContainer}/authoring`, 200],
    ["GET", `/product-contents/contained/${item.missing}`, 200],
    ["GET", "/items?limit=1", 200],
    ["GET", ofItem, 404],
    ["GET", `/items/gtin-lookup/${barcodes.kept}`, 200],
    ["GET", `/items/gtin-lookup/${barcodes.free}`, 404],
    ["GET", "/components?limit=1", 200],
    ["GET", ofComponent, 404],
    ["GET", "/blueprints?limit=1", 200],
    ["GET", ofBlueprint, 404],
    ["GET", "/categories?limit=1", 200],
    ["GET", ofCategory, 404],
    ["GET", "/dimensions?limit=1", 200],
    ["GET", ofDimension, 404],
    ["GET", "/fields?limit=1", 200],
    ["GET", ofField, 404],
    ["GET", "/display-templates?limit=1", 200],
    ["GET", ofTemplate, 404],
    ["GET", "/reference-types?limit=1", 200],
    ["GET", ofType, 404],
    ["GET", "/reference-records?limit=1", 200],
    ["GET", ofRecord, 404],
    ["GET", "/scope-records?limit=1", 200],
    ["GET", "/scope-records/nothing", 404],
    ["GET", "/scope-records/nothing/journey", 404],
    ["GET", "/alias-review?limit=1", 200],
    ["GET", "/provider-scope-mappings/inbox", 200],
    ["GET", "/provider-scope-discovery/scope-observations", 200],
    ["GET", "/provider-scope-discovery/canonical-scope-record-proposals", 200],
    ["GET", "/bulk-authoring-jobs/active", 200],
    ["GET", "/bulk-authoring-jobs/nothing", 404],
    ["GET", "/bulk-authoring-jobs/nothing/events", 404],
  ]);
  const behavior = { filterable: true, searchable: true, sortable: true };
  const fieldRule = { fieldId: field.active, required: true };
  const dimensionRule = { dimensionId: dimension.size, required: true, allowedOptionIds: [] };
  await everyCaller(bench, "catalog.manage", [
    ["POST", "/alias-review/commands", 400],
    ["POST", "/provider-scope-mappings/commands", 400],
    ["POST", "/provider-scope-mappings/propose", 400],
    ["POST", "/provider-scope-discovery/canonical-scope-record-proposals/nothing/accept", 400],
    ["PUT", ofContainer, 400],
    ["DELETE", ofContainer, 400],
    ["POST", "/items", 400],
    ["POST", "/items/bulk-lifecycle/preview", 400],
    ["POST", "/items/bulk-edit/preview", 400],
    ["POST", "/items/bulk-remove-drafts/preview", 400],
    ["POST", "/items/bulk-publish/preview", 400],
    ["POST", `${ofItem}/publish`, 400],
    ["DELETE", ofItem, 400],
    ["POST", `${ofItem}/blueprint`, 400, { body: { blueprintId: blueprint.active } }],
    ["PUT", `${ofItem}/fields/${field.active}`, 400, { body: { value: 1 } }],
    ["DELETE", `${ofItem}/fields/${field.active}`, 400],
    ["PUT", `${ofItem}/metadata`, 400, { body: { title: "New" } }],
    ["PUT", `${ofItem}/tags`, 400, { body: { tags: [] } }],
    ["PUT", `${ofItem}/image-urls`, 400, { body: { imageUrls: [] } }],
    ["PUT", `${ofItem}/image-fallback`, 400, { body: { url: "a", alt: "b" } }],
    ["DELETE", `${ofItem}/image-fallback`, 400],
    ["PUT", `${ofItem}/external-product-references/a/b`, 400],
    ["DELETE", `${ofItem}/external-product-references/a/b`, 400],
    ["PUT", `${ofItem}/external-catalog-item-references/a/b`, 400],
    ["DELETE", `${ofItem}/external-catalog-item-references/a/b`, 400],
    ["PUT", `${ofItem}/gtins/${barcodes.free}`, 400],
    ["DELETE", `${ofItem}/gtins/${barcodes.free}`, 400],
    ["POST", `${ofItem}/archive`, 400],
    ["POST", "/components", 400],
    ["POST", "/components/bulk-lifecycle/preview", 400],
    ["PUT", ofComponent, 400, { body: about }],
    ["POST", `${ofComponent}/field-rules`, 400, { body: fieldRule }],
    ["DELETE", `${ofComponent}/field-rules/${field.active}`, 400],
    ["POST", `${ofComponent}/dimension-rules`, 400, { body: dimensionRule }],
    ["DELETE", `${ofComponent}/dimension-rules/${dimension.size}`, 400],
    ["POST", `${ofComponent}/activate`, 400],
    ["POST", `${ofComponent}/deprecate`, 400],
    ["POST", `${ofComponent}/archive`, 400],
    ["POST", "/blueprints", 400],
    ["POST", "/blueprints/bulk-lifecycle/preview", 400],
    ["PUT", ofBlueprint, 400, { body: about }],
    ["POST", `${ofBlueprint}/components/${component.active}`, 400],
    ["DELETE", `${ofBlueprint}/components/${component.active}`, 400],
    ["PUT", `${ofBlueprint}/fields`, 400, { body: { fieldRules: [fieldRule] } }],
    ["PUT", `${ofBlueprint}/dimensions`, 400, { body: { dimensionRules: [dimensionRule] } }],
    ["PUT", `${ofBlueprint}/product-resolution-rules`, 400, { body: { canonicalDimensionOrder: [] } }],
    ["POST", "/categories", 400],
    ["POST", "/categories/bulk-lifecycle/preview", 400],
    ["PUT", ofCategory, 400, { body: about }],
    ["POST", "/dimensions", 400],
    ["POST", "/dimensions/bulk-lifecycle/preview", 400],
    ["PUT", ofDimension, 400, { body: about }],
    ["POST", `${ofDimension}/options`, 400],
    ["PUT", `${ofDimension}/options/order`, 400],
    ["PUT", ofOption, 400, { body: { code: "a", label: "A" } }],
    ["POST", `${ofOption}/deprecate`, 400],
    ["POST", `${ofOption}/reactivate`, 400],
    ["POST", `${ofDimension}/activate`, 400],
    ["POST", `${ofDimension}/deprecate`, 400],
    ["POST", `${ofDimension}/archive`, 400],
    ["POST", "/fields", 400],
    ["POST", "/fields/bulk-lifecycle/preview", 400],
    ["PUT", ofField, 400, { body: { ...about, behavior } }],
    ["POST", `${ofField}/activate`, 400],
    ["POST", `${ofField}/deprecate`, 400],
    ["POST", `${ofField}/archive`, 400],
    ["POST", "/display-templates", 400],
    ["PUT", ofTemplate, 400, { body: { ...about, target: {}, titleTemplate: "a" } }],
    ["POST", "/reference-types", 400],
    ["POST", "/reference-types/bulk-lifecycle/preview", 400],
    ["PUT", ofType, 400, { body: about }],
    ["POST", "/reference-records", 400],
    ["POST", "/reference-records/bulk-lifecycle/preview", 400],
    ["PUT", ofRecord, 400, { body: { ...about, typeKey: "set" } }],
    ...[ofBlueprint, ofCategory, ofTemplate, ofType, ofRecord].flatMap((one) =>
      ["publish", "deprecate", "archive"].map((step) => ["POST", `${one}/${step}`, 400] as const),
    ),
  ]);
}

/** What has a list and an answer about one. */
export const kinds = [
  "dimensions",
  "fields",
  "components",
  "blueprints",
  "categories",
  "items",
  "display-templates",
  "reference-types",
  "reference-records",
] as const;

/** Everything a list can be held to, and every way to write a number of rows. */
export async function lists(bench: Bench) {
  const { compare, at } = bench;
  const listed = async (query: string) => {
    for (const kind of kinds) await compare.same(`${kind}${query}`, 200, at(`/${kind}${query}`, "platform admin"));
  };
  for (const query of [
    "",
    "?",
    "?limit=2",
    "?limit=1000",
    "?limit=0",
    "?limit=-3",
    "?limit=0.5",
    "?limit=2.9",
    "?limit=ten",
    "?limit=",
    "?limit=%203%20",
    "?limit=0x3",
    "?limit=1e1",
    "?limit=1_0",
    "?limit=Infinity",
    "?limit=2&limit=3",
    "?limit=3&offset=2",
    "?offset=5",
    "?offset=-1",
    "?offset=1.9",
    "?offset=9999",
    "?offset=1e300",
    "?offset=five",
    "?status=draft",
    "?status=active",
    "?status=archived",
    "?status=Draft",
    "?status=none",
    "?status=",
    "?status=%20draft",
    "?status=draft&status=active",
    "?valueKind=numeric",
    "?valueKind=ordered&status=active&search=cond",
    "?valueType=number",
    "?valueType=string&limit=500",
    "?filterable=true",
    "?filterable=false&limit=5",
    "?filterable=TRUE&limit=5",
    "?filterable=1&limit=5",
    "?searchable=true&sortable=false",
    "?sortable=true",
    "?hasFieldRules=true",
    "?hasFieldRules=false&limit=3",
    "?hasFieldRules=TRUE",
    "?hasFieldRules=",
    "?hasDimensionRules=true&status=active",
    "?hasDimensionRules=false",
    "?hasComponents=true",
    "?hasComponents=false&hasFieldRules=false&hasDimensionRules=true",
    "?hierarchy=root",
    "?hierarchy=child",
    "?hierarchy=child&status=draft&search=s",
    "?hierarchy=Root",
    `?parentCategoryId=${category.active}`,
    `?parentCategoryId=${category.active}&hierarchy=root`,
    `?parentCategoryId=${category.missing}&hierarchy=child`,
    "?parentCategoryId=",
    "?targetKind=global",
    "?targetKind=blueprint&status=draft",
    "?targetKind=",
    "?typeKey=set",
    "?typeKey=SET",
    "?attributeKey=code",
    "?attributeKey=code&attributeValue=bs1",
    "?attributeKey=code&attributeValue=%25",
    "?attributeKey=code&attributeValue=%5F&status=draft",
    "?attributeKey=code&attributeValue=7&typeKey=set",
    "?attributeKey=deep&attributeValue=list",
    "?attributeKey=a.b",
    "?attributeKey=a.b&attributeValue=x",
    "?attributeKey=%22quoted%22",
    "?attributeKey=50%25",
    "?attributeValue=bs1",
    "?relationshipType=part-of",
    "?relationshipType=%22quoted%22",
    `?relatedReferenceId=${referenceRecord.draft}`,
    `?relationshipType=follows&relatedReferenceId=${referenceRecord.draft}`,
    "?relatedReferenceId=ref_%C3%A9",
    "?status=removed",
    `?blueprintId=${blueprint.active}&status=active`,
    `?blueprintId=${blueprint.missing}`,
    "?blueprintId=",
    "?blueprintState=missing",
    "?blueprintState=assigned&limit=3",
    "?blueprintState=Missing",
    "?language=ja",
    "?language=JA",
    "?tag=foil",
    "?tag=Foil",
    "?tag=50%25%20%22off%22_%5C",
    "?source=parity",
    "?source=other&status=active&tag=Holo",
    "?source=100%25",
    "?source=PARITY",
    "?hasSourceReferences=true",
    "?hasSourceReferences=false&status=draft",
    "?hasSourceReferences=TRUE&limit=2",
    "?hasImages=true",
    "?hasImages=true&missingRequiredFields=false",
    "?hasImages=false&limit=3",
    "?missingRequiredFields=true",
    "?missingRequiredFields=false&blueprintState=assigned",
    "?missingRequiredFields=1",
    "?unknown=1&=2&&",
  ])
    await listed(query);
  for (const search of [
    "condition",
    "COND",
    "size",
    "set",
    "filler-0",
    "HOLO",
    "of kept",
    "kept-1",
    "FULL/",
    "Parit",
    "a_b\\c",
    '\\"off',
    "Field filler",
    "%",
    "_",
    "\\",
    "%_",
    "100%_a\\b",
    "\u201coff\u201d",
    "' OR 1=1 --",
    " ",
    " set",
    "\u72b6\u614b",
    "\u{1f409}",
    "a".repeat(2_000),
    // An item is also found by its description, and by its whole id but no part of one.
    "OF-AN-Operator",
    item.signs,
    item.signs.slice(0, -1),
    item.signs.toUpperCase(),
  ])
    await listed(`?search=${encodeURIComponent(search)}`);
  for (const search of ["a+b", "a%2Bb", "%zz", "%E0%A4%A"]) await listed(`?search=${search}`);
}

export async function details({ compare, at }: Bench) {
  for (const [name, ids] of [
    ["dimensions", dimension],
    ["fields", field],
    ["components", component],
    ["blueprints", blueprint],
    ["categories", category],
    ["items", item],
    ["display-templates", template],
    ["reference-types", referenceType],
    ["reference-records", referenceRecord],
  ] as const)
    for (const [which, id] of Object.entries(ids))
      await compare.same(
        `${name}: ${which}`,
        which === "missing" || (name === "items" && which === "removed") ? 404 : 200,
        at(`/${name}/${id}?limit=0`, "platform admin"),
      );
  for (const [name, status, written] of [
    ["as it is printed", 200, barcodes.kept],
    ["as it is kept", 200, barcodes.kept.padStart(14, "0")],
    ["with something else in it", 200, "4-006381 333931x"],
    ["of another length", 200, barcodes.full],
    ["of no item", 404, barcodes.free],
    ["with another last digit", 404, "4006381333932"],
    ["with a digit less", 404, "400638133393"],
    ["without a digit", 404, "none"],
    [
      "with digits of another script",
      404,
      "\u0664\u0660\u0660\u0666\u0663\u0668\u0661\u0663\u0663\u0663\u0669\u0663\u0661",
    ],
  ] as const)
    await compare.same(
      `a barcode ${name}`,
      status,
      at(`/items/gtin-lookup/${encodeURIComponent(written)}`, "platform admin"),
    );
  // A detail does not ask whether its id could be one.
  for (const id of ["bulk-lifecycle", "DIM_1", field.active, dimension.draft.toLowerCase(), "a%20b", "%22"])
    await compare.same(`dimension ${id}`, 404, at(`/dimensions/${id}`, "platform admin"));
}

/** What would happen to the records named, or to all that a list holds. */
export async function previews({ compare, at }: Bench) {
  for (const [kind, ids, begin, other] of [
    ["dimensions", dimension, "activate", "publish"],
    ["fields", field, "activate", "publish"],
    ["components", component, "activate", "publish"],
    ["blueprints", blueprint, "publish", "activate"],
    ["categories", category, "publish", "activate"],
    ["items", item, "archive", "publish"],
    ["reference-types", referenceType, "publish", "activate"],
    ["reference-records", referenceRecord, "publish", "activate"],
  ] as const) {
    const ask = (name: string, status: number, body: unknown) =>
      compare.same(
        `${kind}: ${name}`,
        status,
        at(`/${kind}/bulk-lifecycle/preview`, "platform admin", { method: "POST", body }),
      );
    const every = Object.values<string>(ids);
    // An item is only archived here. Its publication is another preview.
    if (kind === "items") await ask("deprecate", 400, { action: "deprecate", selection: { ids: every } });
    for (const action of kind === "items" ? [begin] : [begin, "deprecate", "archive"]) {
      await ask(`${action} what is named`, 200, { action, selection: { mode: "ids", ids: every } });
      for (const query of [
        {},
        null,
        [],
        "draft",
        { status: "draft" },
        { status: " active " },
        { search: " a " },
        { search: "100%" },
        { filterable: "true", valueKind: "ordered" },
        { sortable: "yes", status: 7 },
        { valueType: "string", valueKind: "numeric" },
        { hasFieldRules: "true" },
        { hasFieldRules: "false", hasDimensionRules: " false " },
        { hasComponents: "true", hasDimensionRules: true },
        { hierarchy: "child", parentCategoryId: ` ${category.active} ` },
        { hierarchy: "root" },
        { attributeKey: "code" },
        { attributeKey: "code", attributeValue: "bs1" },
        { typeKey: "set", relationshipType: "part-of" },
        { relatedReferenceId: referenceRecord.draft, attributeKey: 7 },
        { blueprintState: "missing", hasImages: "false" },
        { missingRequiredFields: " true ", language: " en " },
        { tag: "foil", source: "parity", hasSourceReferences: "true" },
      ])
        await ask(`${action} what ${JSON.stringify(query)} lists`, 200, {
          action,
          selection: { mode: "filter", query, ids: every },
        });
    }
    await ask("one that is named again", 200, {
      action: begin,
      selection: { ids: [` ${every[2]} `, every[0], every[2], "", " ", 7, null, "nothing"] },
    });
    for (const [name, body] of [
      ["no action", { selection: { ids: every } }],
      ["an action that is nothing", { action: null, selection: { ids: every } }],
      ["an unknown action", { action: other, selection: { ids: every } }],
      ["another case", { action: begin.toUpperCase(), selection: { ids: every } }],
      ["a number for an action", { action: 1.5, selection: { ids: every } }],
      ["a list for an action", { action: [begin, null, [1]], selection: {} }],
      ["an object for an action", { action: {}, selection: {} }],
      ["no selection", { action: begin }],
      ["a selection that is nothing", { action: begin, selection: null }],
      ["a text for a selection", { action: begin, selection: "filter" }],
      ["a list for a selection", { action: begin, selection: every }],
      ["another mode", { action: begin, selection: { mode: "all", query: {} } }],
      ["no ids", { action: begin, selection: { mode: "ids", ids: [] } }],
      ["a text for ids", { action: begin, selection: { ids: every[0] } }],
      ["only blanks", { action: begin, selection: { ids: [" ", ""] } }],
      ["a list that holds nothing", { action: begin, selection: { mode: "filter", query: { status: "none" } } }],
      ["a list for a body", []],
      ["a number for a body", 7],
      ["a body cut short", `{"action":"${begin}"`],
      ["no body", ""],
    ] as const)
      await ask(name, 400, body);
    await ask("an action in a list", 200, { action: [begin], selection: { ids: every } });
  }
}
