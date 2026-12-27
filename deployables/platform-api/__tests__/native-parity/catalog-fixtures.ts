import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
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

export const option = (n: number) => id("chc", n);
/** More records than a page has unless it is asked for more. */
export const fillers = 60;
/** What a caller wrote about a record. No log holds it. */
export const words = "parity-words-of-an-operator";

type Event = readonly [type: string, payload?: Readonly<Record<string, unknown>>];

const text = (en: string, others: Readonly<Record<string, string>> = {}) => ({
  defaultLocale: "en",
  values: { ...(en ? { en } : {}), ...others },
});
const all = { filterable: true, searchable: true, sortable: true };

const choice = (n: number, displayOrder: number, change: Readonly<Record<string, unknown>> = {}): Event => [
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
  const created = (dimensionId: string, key: string, change: Readonly<Record<string, unknown>> = {}): Event => [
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
  const created = (fieldId: string, key: string, change: Readonly<Record<string, unknown>> = {}): Event => [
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
