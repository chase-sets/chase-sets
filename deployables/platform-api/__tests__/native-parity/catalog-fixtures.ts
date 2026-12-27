import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { Fixture } from "./bench";
import { accounts, id, seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";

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
      ["display-template", templateEvents()],
      ["reference-type", typeEvents()],
      ["reference-record", recordEvents()],
    ] as const)
      for (const [recordId, stored] of Object.entries(streams))
        await events.appendToStream({
          streamId: `catalog.${kind}-${recordId}`,
          expectedVersion: "no_stream",
          context,
          events: stored.map(([eventType, payload = {}]) => ({ eventType, payload })),
        });
    await api.sync("catalog");
    return { callers, secrets: [...tokens, words] };
  } finally {
    await api.close();
  }
}
