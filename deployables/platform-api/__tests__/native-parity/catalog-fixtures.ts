import { createHash } from "node:crypto";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, initializeConfigurationConsumer } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Fixture } from "./bench";
import { accounts, id, insert, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";

/** Marketplace, whose requests rest on what an item is in. */
export const requests = { storeId: "marketplace", incarnation: "parity" } as const;

export const dimension = {
  /** Ordered and in use, with Options that name others. */
  condition: id("dim", 1),
  /** Numbers, as JavaScript writes them. */
  size: id("dim", 2),
  draft: id("dim", 3),
  deprecated: id("dim", 4),
  archived: id("dim", 5),
  /** From before a Dimension had a kind, a way of matching, and Options with all they have now. */
  old: id("dim", 6),
  /** Its key and name hold what a search has to escape. */
  signs: id("dim", 7),
  missing: id("dim", 999),
} as const;

export const field = {
  active: id("fld", 1),
  draft: id("fld", 2),
  deprecated: id("fld", 3),
  archived: id("fld", 4),
  /** It has no name in English, so its key stands for it. */
  nameless: id("fld", 5),
  signs: id("fld", 6),
  missing: id("fld", 999),
} as const;

export const component = {
  /** In use, with rules about Fields and about Dimensions. */
  active: id("cmp", 1),
  draft: id("cmp", 2),
  /** Its only rules came and went. */
  deprecated: id("cmp", 3),
  archived: id("cmp", 4),
  /** All its rules were set at once, before a rule said when it applies. */
  old: id("cmp", 5),
  nameless: id("cmp", 6),
  signs: id("cmp", 7),
  missing: id("cmp", 999),
} as const;

export const blueprint = {
  /** In use, with all that one can have. */
  active: id("bpr", 1),
  /** It has a Component and nothing else. */
  draft: id("bpr", 2),
  deprecated: id("bpr", 3),
  archived: id("bpr", 4),
  /** From before a rule said when it applies. Its Dimensions have no order. */
  old: id("bpr", 5),
  nameless: id("bpr", 6),
  signs: id("bpr", 7),
  missing: id("bpr", 999),
} as const;

export const category = {
  active: id("ctg", 1),
  /** Under the one in use. */
  draft: id("ctg", 2),
  deprecated: id("ctg", 3),
  archived: id("ctg", 4),
  /** It says nothing of what it is under, and nothing about itself. */
  old: id("ctg", 5),
  /** Under itself, from before that was refused. */
  nameless: id("ctg", 6),
  signs: id("ctg", 7),
  missing: id("ctg", 999),
} as const;

export const template = {
  /** For everything, and in use. */
  active: id("dtp", 1),
  draft: id("dtp", 2),
  deprecated: id("dtp", 3),
  archived: id("dtp", 4),
  nameless: id("dtp", 5),
  signs: id("dtp", 6),
  missing: id("dtp", 999),
} as const;

export const referenceType = {
  /** A set, with a key that only it has and one with a dot. */
  active: id("rft", 1),
  draft: id("rft", 2),
  deprecated: id("rft", 3),
  archived: id("rft", 4),
  /** From before a type said more than its key and its name. */
  old: id("rft", 5),
  signs: id("rft", 6),
  missing: id("rft", 999),
} as const;

export const referenceRecord = {
  /** Part of another, and known by other names. */
  active: id("ref", 1),
  draft: id("ref", 2),
  deprecated: id("ref", 3),
  archived: id("ref", 4),
  /** From before a record had attributes and relationships. */
  old: id("ref", 5),
  signs: id("ref", 6),
  missing: id("ref", 999),
} as const;

export const item = {
  /** A sealed product, of the Blueprint in use. */
  box: id("cat", 1),
  /** What is in it: the same Blueprint, and still a draft. */
  pack: id("cat", 2),
  /** It has no Blueprint, so it is one product. */
  plain: id("cat", 3),
  /** Of a Blueprint whose Dimensions have no order. */
  old: id("cat", 4),
  archived: id("cat", 5),
  /** It has held something for long. */
  held: id("cat", 6),
  /** Of a Blueprint that is not there. */
  astray: id("cat", 7),
  /** In use, with all that one can have. */
  full: id("cat", 8),
  /** The same, and it stays in use. */
  kept: id("cat", 9),
  removed: id("cat", 10),
  /** It ended before an item was archived. */
  retired: id("cat", 11),
  signs: id("cat", 12),
  /** A draft with a picture that was made for it, and without a value it has to have. */
  pictured: id("cat", 13),
  missing: id("cat", 999),
} as const;

/** Barcodes as they are printed. */
export const barcodes = { kept: "4006381333931", full: "036000291452", free: "73513537" } as const;

export const contentType = { pack: "pct_pack", card: "pct_card", retired: "pct_retired" } as const;
export const inclusionPolicy = { sure: "pip_sure", retired: "pip_retired" } as const;

export const option = (n: number) => id("chc", n);
/** More records than a page has unless it is asked for more. */
export const fillers = 60;
/** What a caller wrote about a record. No log holds it. */
export const words = "parity-words-of-an-operator";

type Event = readonly [type: string, payload?: JsonObject];

const text = (en: string, others: Readonly<Record<string, string>> = {}) => ({
  defaultLocale: "en",
  values: { ...(en ? { en } : {}), ...others },
});
const all = { filterable: true, searchable: true, sortable: true };

const choice = (n: number, displayOrder: number, change: JsonObject = {}): Event => [
  "catalog.dimension.option-added",
  {
    optionId: option(n),
    code: `code-${n}`,
    label: text(`Option ${n}`),
    displayOrder,
    numericValue: null,
    status: "active",
    appliesWhen: [],
    ...change,
  },
];

function dimensionEvents(): Readonly<Record<string, readonly Event[]>> {
  const created = (dimensionId: string, key: string, change: JsonObject = {}): Event => [
    "catalog.dimension.created",
    {
      dimensionId,
      key,
      name: text(`Dimension ${key}`),
      description: text(words),
      valueKind: "unordered",
      optionMatching: "exact",
      ...change,
    },
  ];
  const [activated, deprecated, archived]: readonly Event[] = [
    ["catalog.dimension.activated"],
    ["catalog.dimension.deprecated"],
    ["catalog.dimension.archived"],
  ];
  return {
    [dimension.condition]: [
      created(dimension.condition, "condition", {
        name: text("Condition", { ja: "\u72b6\u614b", "zh-Hant-TW": "\u72c0\u614b" }),
        valueKind: "ordered",
        optionMatching: "or-better",
      }),
      choice(1, 0),
      choice(2, 1, { appliesWhen: [{ dimensionId: dimension.size, optionIds: [option(11), option(12)] }] }),
      choice(3, 2, { status: "deprecated" }),
      activated!,
    ],
    [dimension.size]: [
      created(dimension.size, "size", { valueKind: "numeric" }),
      ...[1.5, -0.25, 10, 1e21, 1e-7, 0.1].map((numericValue, n) => choice(11 + n, n, { numericValue })),
      activated!,
    ],
    [dimension.draft]: [created(dimension.draft, "finish")],
    [dimension.deprecated]: [created(dimension.deprecated, "edition"), choice(21, 0), activated!, deprecated!],
    [dimension.archived]: [created(dimension.archived, "attic"), choice(31, 0), activated!, deprecated!, archived!],
    [dimension.old]: [
      [
        "catalog.dimension.created",
        { dimensionId: dimension.old, key: "old", name: text("Old"), description: text("") },
      ],
      ["catalog.dimension.option-added", { optionId: option(41), code: "a", displayOrder: 0, status: "active" }],
      [
        "catalog.dimension.option-added",
        { optionId: option(42), code: "b", label: text("B"), displayOrder: 1, numericValue: null, status: "active" },
      ],
      ["catalog.dimension.revised", { key: "old", name: text("Old"), description: text(""), valueKind: "ordered" }],
    ],
    [dimension.signs]: [created(dimension.signs, "100%_a\\b", { name: text("50% \u201coff\u201d_\\") })],
  };
}

function fieldEvents(): Readonly<Record<string, readonly Event[]>> {
  const created = (fieldId: string, key: string, change: JsonObject = {}): Event => [
    "catalog.field.created",
    {
      fieldId,
      key,
      name: text(`Field ${key}`),
      description: text(words),
      valueType: "string",
      behavior: { filterable: false, searchable: false, sortable: false },
      ...change,
    },
  ];
  const [activated, deprecated, archived]: readonly Event[] = [
    ["catalog.field.activated"],
    ["catalog.field.deprecated"],
    ["catalog.field.archived"],
  ];
  return {
    [field.active]: [created(field.active, "set", { behavior: all }), activated!],
    [field.draft]: [created(field.draft, "number", { valueType: "number", behavior: { ...all, sortable: false } })],
    [field.deprecated]: [created(field.deprecated, "artist"), activated!, deprecated!],
    [field.archived]: [created(field.archived, "attic"), activated!, deprecated!, archived!],
    [field.nameless]: [created(field.nameless, "nameless", { name: text("", { ja: "\u540d" }) })],
    [field.signs]: [created(field.signs, "100%_a\\b", { valueType: "json" })],
    ...Object.fromEntries(
      Array.from({ length: fillers }, (_, n) => {
        const fieldId = id("fld", 100 + n);
        return [fieldId, [created(fieldId, `filler-${String(n).padStart(3, "0")}`)]];
      }),
    ),
  };
}

const life = (stream: string): readonly Event[] =>
  ["published", "deprecated", "archived"].map((step) => [`${stream}.${step}`] as const);

const rule = (dimensionId: string, options: readonly number[], change: JsonObject = {}): JsonObject => ({
  dimensionId,
  required: true,
  allowedOptionIds: options.map(option),
  appliesWhen: [],
  ...change,
});
export const inGoodCondition = [{ dimensionId: dimension.condition, optionIds: [option(1), option(2)] }];

function componentEvents(): Readonly<Record<string, readonly Event[]>> {
  const created = (componentId: string, key: string, change: JsonObject = {}): Event => [
    "catalog.component.created",
    { componentId, key, name: text(`Component ${key}`), description: text(words), ...change },
  ];
  const [activated, deprecated, archived]: readonly Event[] = [
    ["catalog.component.activated"],
    ["catalog.component.deprecated"],
    ["catalog.component.archived"],
  ];
  const fieldRule = (fieldId: string, required: boolean): Event => [
    "catalog.component.field-rule-added",
    { fieldId, required },
  ];
  return {
    [component.active]: [
      created(component.active, "print", { name: text("Print", { ja: "\u5370\u5237" }) }),
      fieldRule(field.draft, false),
      fieldRule(field.active, true),
      ["catalog.component.dimension-rule-added", rule(dimension.size, [11, 12], { appliesWhen: inGoodCondition })],
      ["catalog.component.dimension-rule-added", rule(dimension.condition, [1, 2], { required: false })],
      activated!,
    ],
    [component.draft]: [created(component.draft, "grading")],
    [component.deprecated]: [
      created(component.deprecated, "promo"),
      fieldRule(field.active, true),
      ["catalog.component.dimension-rule-added", rule(dimension.missing, [999])],
      ["catalog.component.field-rule-removed", { fieldId: field.active }],
      ["catalog.component.dimension-rule-removed", { dimensionId: dimension.missing }],
      activated!,
      deprecated!,
    ],
    [component.archived]: [
      created(component.archived, "attic"),
      fieldRule(field.missing, true),
      activated!,
      deprecated!,
      archived!,
    ],
    [component.old]: [
      [
        "catalog.component.created",
        { componentId: component.old, key: "older", name: text("Older"), description: text("") },
      ],
      [
        "catalog.component.rules-configured",
        {
          key: "old",
          name: text("Old"),
          description: text(words),
          fieldRules: [
            { fieldId: field.draft, required: false },
            { fieldId: field.active, required: true },
          ],
          dimensionRules: [
            { dimensionId: dimension.size, required: true, allowedOptionIds: [option(12), option(11)] },
            { dimensionId: dimension.condition, required: false, allowedOptionIds: [] },
          ],
        },
      ],
    ],
    [component.nameless]: [created(component.nameless, "nameless", { name: text("", { ja: "\u540d" }) })],
    [component.signs]: [created(component.signs, "100%_a\\b", { name: text("50% \u201coff\u201d_\\") })],
  };
}

function blueprintEvents(): Readonly<Record<string, readonly Event[]>> {
  const created = (blueprintId: string, key: string, change: JsonObject = {}): Event => [
    "catalog.blueprint.created",
    { blueprintId, key, name: text(`Blueprint ${key}`), description: text(words), ...change },
  ];
  const attached = (componentId: string): Event => ["catalog.blueprint.component-attached", { componentId }];
  const fieldsSet = (...fieldRules: readonly JsonObject[]): Event => ["catalog.blueprint.fields-set", { fieldRules }];
  const dimensionsSet = (...dimensionRules: readonly JsonObject[]): Event => [
    "catalog.blueprint.dimensions-set",
    { dimensionRules },
  ];
  const steps = life("catalog.blueprint");
  return {
    [blueprint.active]: [
      created(blueprint.active, "card", { name: text("Card", { ja: "\u30ab\u30fc\u30c9" }) }),
      attached(component.old),
      attached(component.active),
      fieldsSet({ fieldId: field.active, required: true }, { fieldId: field.draft, required: true }),
      dimensionsSet(rule(dimension.condition, [1, 2]), rule(dimension.size, [11], { appliesWhen: inGoodCondition })),
      [
        "catalog.blueprint.product-resolution-rules-set",
        { canonicalDimensionOrder: [dimension.size, dimension.condition] },
      ],
      steps[0]!,
    ],
    [blueprint.draft]: [created(blueprint.draft, "sealed"), attached(component.draft)],
    [blueprint.deprecated]: [
      created(blueprint.deprecated, "graded"),
      fieldsSet({ fieldId: field.active, required: true }),
      ...steps.slice(0, 2),
    ],
    [blueprint.archived]: [created(blueprint.archived, "attic"), ...steps],
    [blueprint.old]: [
      [
        "catalog.blueprint.created",
        { blueprintId: blueprint.old, key: "old", name: text("Old"), description: text("") },
      ],
      dimensionsSet(
        { dimensionId: dimension.size, required: false, allowedOptionIds: [option(12), option(11)] },
        { dimensionId: dimension.missing, required: true, allowedOptionIds: [option(999)] },
      ),
    ],
    [blueprint.nameless]: [
      created(blueprint.nameless, "nameless", { name: text("", { ja: "\u540d" }) }),
      attached(component.missing),
      ["catalog.blueprint.component-detached", { componentId: component.missing }],
    ],
    [blueprint.signs]: [created(blueprint.signs, "100%_a\\b", { name: text("50% \u201coff\u201d_\\") })],
  };
}

function categoryEvents(): Readonly<Record<string, readonly Event[]>> {
  const created = (categoryId: string, key: string, change: JsonObject = {}): Event => [
    "catalog.category.created",
    {
      categoryId,
      key,
      name: text(`Category ${key}`),
      description: text(words),
      parentCategoryId: null,
      displayOrder: 0,
      ...change,
    },
  ];
  const steps = life("catalog.category");
  return {
    [category.active]: [
      created(category.active, "cards", { name: text("Cards", { ja: "\u30ab\u30fc\u30c9" }), displayOrder: 7 }),
      steps[0]!,
    ],
    [category.draft]: [created(category.draft, "singles", { parentCategoryId: category.active, displayOrder: -2 })],
    [category.deprecated]: [created(category.deprecated, "sealed"), ...steps.slice(0, 2)],
    [category.archived]: [created(category.archived, "attic", { parentCategoryId: category.missing }), ...steps],
    [category.old]: [
      ["catalog.category.created", { categoryId: category.old, key: "old", name: "Old", displayOrder: 7 }],
    ],
    [category.nameless]: [
      created(category.nameless, "nameless", {
        name: text("", { ja: "\u540d" }),
        parentCategoryId: category.nameless,
      }),
    ],
    [category.signs]: [created(category.signs, "100%_a\\b", { parentCategoryId: category.active })],
  };
}

function templateEvents(): Readonly<Record<string, readonly Event[]>> {
  const created = (displayTemplateId: string, key: string, change: JsonObject = {}): Event => [
    "catalog.display-template.created",
    {
      displayTemplateId,
      key,
      name: text(`Template ${key}`),
      description: text(words),
      target: { kind: "global" },
      priority: 0,
      titleTemplate: "{item.title}",
      subtitleTemplate: null,
      requiredFieldKeys: [],
      ...change,
    },
  ];
  const steps = life("catalog.display-template");
  const scoped = (kind: string, targetId: string) => ({ target: { kind, id: targetId } });
  return {
    [template.active]: [
      created(template.active, "card", {
        name: text("Card", { ja: "\u30ab\u30fc\u30c9" }),
        priority: 10,
        titleTemplate: "{field.set}[ {reference.set.attributes.code}]",
        subtitleTemplate: "{reference.set.name}",
        requiredFieldKeys: ["set"],
      }),
      steps[0]!,
    ],
    [template.draft]: [created(template.draft, "sealed", { ...scoped("blueprint", "bpt_1"), priority: -3 })],
    [template.deprecated]: [created(template.deprecated, "graded", scoped("category", "cat_1")), ...steps.slice(0, 2)],
    [template.archived]: [
      created(template.archived, "attic", scoped("reference-record", referenceRecord.active)),
      ...steps,
    ],
    [template.nameless]: [created(template.nameless, "nameless", { name: text("", { ja: "\u540d" }), priority: 10 })],
    [template.signs]: [
      created(template.signs, "100%_a\\b", {
        ...scoped("catalog-item", "itm_1"),
        subtitleTemplate: "50% \u201coff\u201d_\\",
      }),
    ],
  };
}

function typeEvents(): Readonly<Record<string, readonly Event[]>> {
  const created = (referenceTypeId: string, key: string, attributeKeys: readonly string[] = []): Event => [
    "catalog.reference-type.created",
    { referenceTypeId, key, name: text(`Type ${key}`), description: text(words), attributeKeys },
  ];
  const steps = life("catalog.reference-type");
  return {
    [referenceType.active]: [created(referenceType.active, "set", ["a.b", "code"]), steps[0]!],
    [referenceType.draft]: [created(referenceType.draft, "series", ["code"])],
    [referenceType.deprecated]: [created(referenceType.deprecated, "artist"), ...steps.slice(0, 2)],
    [referenceType.archived]: [created(referenceType.archived, "attic"), ...steps],
    [referenceType.old]: [
      ["catalog.reference-type.created", { referenceTypeId: referenceType.old, key: "old", name: "Old" }],
    ],
    [referenceType.signs]: [created(referenceType.signs, "100%_a\\b", ['"quoted"', "50%"])],
  };
}

function recordEvents(): Readonly<Record<string, readonly Event[]>> {
  const created = (referenceRecordId: string, key: string, change: JsonObject = {}): Event => [
    "catalog.reference-record.created",
    {
      referenceRecordId,
      typeKey: "set",
      key,
      name: text(`Record ${key}`),
      description: text(words),
      attributes: {},
      relationships: [],
      ...change,
    },
  ];
  const steps = life("catalog.reference-record");
  const isPartOf = (referenceId: string) => ({ relationshipType: "part-of", referenceId });
  const aliased: Event = [
    "catalog.reference-record.aliases-resolved",
    {
      referenceRecordId: referenceRecord.active,
      aliasLanguageCode: "en",
      aliases: [
        {
          aliasHash: "a1",
          aliasText: "BS",
          normalizedAliasText: "bs",
          aliasType: "set-equivalent",
          confidence: "high",
          broad: false,
          providerKey: "parity",
          sourceCategory: "parity",
        },
      ],
      resolvedAliasHash: "a2",
      resolverVersion: 1,
      resolvedAt: "2026-01-02T03:04:05.000Z",
    },
  ];
  return {
    [referenceRecord.active]: [
      created(referenceRecord.active, "base", {
        name: text("Base", { ja: "\u57fa\u672c" }),
        attributes: { "a.b": null, code: "BS1", deep: { list: [1.5, 1e21, "\u{1f409}"] } },
        relationships: [
          { relationshipType: "follows", referenceId: referenceRecord.old },
          isPartOf(referenceRecord.draft),
        ],
      }),
      aliased,
      steps[0]!,
      aliased,
    ],
    [referenceRecord.draft]: [
      created(referenceRecord.draft, "first", { typeKey: "series", attributes: { code: "100%" } }),
    ],
    [referenceRecord.deprecated]: [
      created(referenceRecord.deprecated, "jungle", {
        attributes: { code: 7 },
        relationships: [isPartOf(referenceRecord.draft)],
      }),
      ...steps.slice(0, 2),
    ],
    [referenceRecord.archived]: [created(referenceRecord.archived, "attic"), ...steps],
    [referenceRecord.old]: [
      [
        "catalog.reference-record.created",
        { referenceRecordId: referenceRecord.old, typeKey: "artist", key: "old", name: "Old" },
      ],
    ],
    // One key is in two types.
    [referenceRecord.signs]: [
      created(referenceRecord.signs, "base", {
        typeKey: "100%_a\\b",
        name: text("100%_a\\b \u201coff\u201d"),
        attributes: { code: "50%_\\", '"quoted"': true },
        relationships: [{ relationshipType: '"quoted"', referenceId: "ref_\u00e9" }],
      }),
    ],
  };
}

function itemEvents(): Readonly<Record<string, readonly Event[]>> {
  const created = (itemId: string, title: string): Event => [
    "catalog.catalog-item.created",
    { itemId, languageCode: "en", title: text(title), subtitle: null, description: text(words) },
  ];
  const of = (blueprintId: string): Event => ["catalog.catalog-item.blueprint-assigned", { blueprintId }];
  const published = (blueprintId: string): Event => ["catalog.catalog-item.published", { blueprintId }];
  const happened = (what: string, payload?: JsonObject): Event => [`catalog.catalog-item.${what}`, payload];
  const complete = (itemId: string, name: string, barcode: string): readonly Event[] => [
    happened("created", {
      itemId,
      languageCode: "ja",
      title: text(name, { ja: "\u5168\u90e8" }),
      subtitle: text(`Of ${name}`),
      description: text(words),
    }),
    of(blueprint.active),
    happened("field-value-set", { fieldId: field.draft, value: 7 }),
    happened("field-value-set", { fieldId: field.active, value: "Base Set" }),
    happened("category-assigned", { categoryId: category.draft }),
    happened("category-assigned", { categoryId: category.active }),
    happened("tags-set", { tags: ["foil", "Holo"] }),
    happened("image-urls-set", { imageUrls: ["https://pictures.example/1.png"] }),
    happened("image-fallback-set", {
      imageFallback: {
        url: "https://pictures.example/none.png",
        alt: "No picture",
        usage: "permanent",
        variants: { small: { oneX: "https://pictures.example/small.png" } },
      },
    }),
    happened("external-product-reference-linked", {
      providerKey: "parity",
      externalKey: `${name.toLowerCase()}-1`,
      selectedOptions: [{ dimensionId: dimension.condition, optionId: option(1) }],
    }),
    happened("external-catalog-item-reference-linked", {
      providerKey: "other",
      externalKey: `${name.toLowerCase()}/1`,
    }),
    happened("gtin-linked", { gtin: barcode.padStart(14, "0"), productForm: "booster-box" }),
    published(blueprint.active),
  ];
  return {
    [item.box]: [created(item.box, "Box"), of(blueprint.active), published(blueprint.active)],
    [item.pack]: [created(item.pack, "Pack"), of(blueprint.active)],
    [item.plain]: [created(item.plain, "Plain")],
    [item.old]: [created(item.old, "Old"), of(blueprint.old)],
    [item.archived]: [created(item.archived, "Attic"), ["catalog.catalog-item.archived"]],
    [item.held]: [created(item.held, "Held")],
    [item.astray]: [created(item.astray, "Astray"), of(blueprint.missing)],
    [item.full]: complete(item.full, "Full", barcodes.full),
    [item.kept]: complete(item.kept, "Kept", barcodes.kept),
    [item.removed]: [created(item.removed, "Removed"), happened("draft-removed")],
    [item.retired]: [created(item.retired, "Retired"), happened("retired")],
    [item.signs]: [
      created(item.signs, "100%_a\\b"),
      happened("tags-set", { tags: ['50% "off"_\\'] }),
      happened("external-catalog-item-reference-linked", { providerKey: "100%", externalKey: "a_b\\c" }),
    ],
    [item.pictured]: [
      created(item.pictured, "Pictured"),
      of(blueprint.active),
      happened("field-value-set", { fieldId: field.draft, value: null }),
      happened("product-asset-sets-set", {
        productAssetSets: [{ kind: "product-image", sourceHash: "parity", variants: [] }],
      }),
    ],
  };
}

const inOrder = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(inOrder);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
  return Object.fromEntries(entries.map(([name, entry]) => [name, inOrder(entry)]));
};
/** The hash the Catalog gives a value, whatever order its members are in. */
export const hashed = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(inOrder(value)))
    .digest("hex");

const typeRows = [
  {
    content_type_id: contentType.pack,
    key: "pack",
    display_name: text("Pack", { ja: "\u30d1\u30c3\u30af" }),
    status: "active",
    sort_order: 10,
    discovery_search_weight: "0.50",
  },
  // One place for two, a weight as JavaScript writes it, and a name that is none.
  {
    content_type_id: contentType.card,
    key: "card",
    display_name: '"Card"',
    status: "active",
    sort_order: 10,
    discovery_search_weight: "0.0000001",
  },
  {
    content_type_id: contentType.retired,
    key: "retired",
    display_name: text("Retired"),
    status: "retired",
    sort_order: -1,
    discovery_search_weight: null,
  },
];
const policyRows = [
  {
    inclusion_policy_id: inclusionPolicy.sure,
    key: "sure",
    display_name: text("In every one"),
    status: "active",
    sort_order: 1,
  },
  {
    inclusion_policy_id: inclusionPolicy.retired,
    key: "retired",
    display_name: "7",
    status: "retired",
    sort_order: 1,
  },
];

/** An item in use waits for one of these before it has a size. */
const measureProfileRow = {
  profile_id: "pmp_parity",
  key: "parity",
  name: "Parity",
  status: "active",
  match_blueprint_id: null,
  match_category_ids: "[]",
  match_selected_options: "[]",
  match_field_values: "[]",
  measure_snapshot: JSON.stringify({
    measureVersion: "parity:v1",
    unitLengthInches: 3.5,
    unitWidthInches: 2.5,
    unitHeightInches: 0.0125,
    unitWeightOunces: 0.064,
    physicalFlags: [],
    stackBehavior: "stackable-thickness",
    source: "profile",
    confidence: "high",
  }),
  precedence: 100,
};

/** What was in the one that has held something for long, when it was last said. */
export const heldLine = { contentTypeId: contentType.pack, containedCatalogItemId: item.plain, quantity: 3 } as const;

/** Three facts: of the whole item, of its one product, and of the whole again. Only the last says all a line says now. */
function contentsEvents(): Readonly<Record<string, readonly Event[]>> {
  const said = (containerSelectedOptions: readonly JsonObject[] | null, line: JsonObject): Event => {
    const of = {
      containerCatalogItemId: item.held,
      containerSelectedOptions,
      containedCatalogItemId: item.plain,
      containedSelectedOptions: null,
      contentTypeId: contentType.pack,
      inclusionPolicyId: null,
      provenance: {},
    };
    const containerProductId = containerSelectedOptions && `${item.held}::`;
    const fact = {
      containerCatalogItemId: item.held,
      containerSelectedOptions,
      containerProductId,
      lines: [
        {
          ...of,
          lineId: `pcl_${hashed(of).slice(0, 24)}`,
          containerProductId,
          containedProductId: null,
          resolutionStatus: "resolved",
          targetLifecycleStatus: "draft",
          ...line,
        },
      ],
      resolverVersion: 1,
      resolvedAt: "2026-01-02T03:04:05.678Z",
    };
    return ["catalog.product-contents.resolved", { ...fact, resolvedFactHash: hashed(fact) }];
  };
  const now = {
    quantity: heldLine.quantity,
    contentTypeDisplayName: text("Pack", { ja: "\u30d1\u30c3\u30af" }),
    contentTypeDiscoverySearchWeight: 0.5,
    inclusionPolicyDisplayName: null,
  };
  return { [item.held]: [said(null, { quantity: 1 }), said([], { quantity: 2 }), said(null, now)] };
}

export async function seedCatalog(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    const events = createPostgresEventStore({ pool: api.pools.catalog });
    const context = {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
    } as unknown as EventStoreContext;
    for (const [kind, streams] of [
      ["dimension", dimensionEvents()],
      ["field", fieldEvents()],
      ["component", componentEvents()],
      ["blueprint", blueprintEvents()],
      ["category", categoryEvents()],
      ["display-template", templateEvents()],
      ["reference-type", typeEvents()],
      ["reference-record", recordEvents()],
      ["item", itemEvents()],
      ["product-contents", contentsEvents()],
    ] as const)
      for (const [recordId, stored] of Object.entries(streams))
        await events.appendToStream({
          streamId: `catalog.${kind}-${recordId}`,
          expectedVersion: "no_stream",
          context,
          events: stored.map(([eventType, payload = {}]) => ({ eventType, payload })),
        });
    for (const row of typeRows) await insert(api.pools.catalog, "catalog_product_content_types", row);
    for (const row of policyRows) await insert(api.pools.catalog, "catalog_product_content_inclusion_policies", row);
    await insert(api.pools.catalog, "catalog_product_measure_profiles", measureProfileRow);
    // The units of providers, which the acceptance of a proposed set goes through.
    const { providerIntegrationProfiles } = api.runtime.services.catalog as Readonly<{
      providerIntegrationProfiles: Readonly<{ seedProfileVersions: () => Promise<readonly unknown[]> }>;
    }>;
    await providerIntegrationProfiles.seedProfileVersions();
    await initializeConfigurationConsumer(api.pools.catalog, { ...requests, storeId: "catalog" });
    await initializeConfigurationConsumer(api.pools.marketplace, requests);
    await api.sync("catalog");
    return { callers, secrets: [...tokens, words] };
  } finally {
    await api.close();
  }
}
