import { sameKept } from "./agent-call-logs";
import { call, expected, nobody, same, unavailable } from "./agent-calls";
import { during, minted, throughMemberships, type Headers } from "./agent-operators";
import type { Bench } from "./bench";
import { accounts, insert } from "./callers";
import { batches, imports, sets as unitsOfBatches, stored, units } from "./catalog-batches";
import { blueprint, category, dimension, field, item, option, referenceRecord, words } from "./catalog-fixtures";
import { jobs as imported } from "./catalog-imports";
import { jobs as reviews, observations, others, own } from "./catalog-observations";
import { mappings, offers, proposals, recordOf, scope, scopes } from "./catalog-queues";
import type { Answers } from "./compare";
import { sides } from "./databases";

type Row = Readonly<Record<string, unknown>>;
/** What is given, and the words it is refused in, how many there are and are told, or nothing. */
type Asked = readonly [given: Row, found?: string | readonly [total: number, count: number]];

const internal = "Internal server error.";

/** Every tool that reads, with arguments that fit. */
const tools: Readonly<Record<string, Row>> = {
  "catalog.search-items": { limit: 2 },
  "catalog.get-item": { catalogItemId: item.kept },
  "catalog.list-fields": { limit: 2 },
  "catalog.list-reference-records": { limit: 2 },
  "catalog.list-blueprints": { limit: 2 },
  "catalog.get-blueprint": { blueprintId: blueprint.active },
  "catalog.list-categories": { limit: 2 },
  "catalog.get-category": { categoryId: category.active },
  "catalog.list-product-content-types": {},
  "catalog.list-product-content-inclusion-policies": {},
  "catalog.list-product-contents-for-container": { containerCatalogItemId: item.held },
  "catalog.list-product-containers-for-contained": { containedCatalogItemId: item.plain },
  "catalog.list-product-measure-profiles": {},
  "catalog.list-provider-refresh-schedules": {},
  "catalog.list-scope-observations": { limit: 2 },
  "catalog.list-scope-record-proposals": { limit: 2 },
  "catalog.get-scope-mapping-inbox": { limit: 2 },
  "catalog.get-scope-coverage": { scopeRecordId: scope.set },
  "catalog.list-scope-records": { limit: 2 },
  "catalog.get-scope-record": { scopeRecordId: scope.set },
  "catalog.list-source-observations": { limit: 2 },
  "catalog.list-merge-candidate-bulk-jobs": { scopeRecordId: "csr_seen" },
  "catalog.get-authoring-job": { jobId: "job_agent_own" },
  "catalog.get-scope-sync-batch": { batchId: "job_batch_open" },
};

const after = (n: number) => new Date(Date.UTC(2026, 4, 2, 3, 4, 5, 678) + n * 60_000).toISOString();
const job = (name: string, event_context: unknown, more: Row = {}): Row => ({
  job_id: `job_agent_${name}`,
  job_kind: "catalog.authoring.items.lifecycle",
  status: "running",
  payload: { kind: "catalog.authoring.items.lifecycle", action: "archive", itemIds: [item.kept] },
  progress: { phase: "running", completed: 1, total: 2, currentName: words, status: null },
  event_context,
  created_at: after(1),
  updated_at: after(2),
  ...more,
});

/** What is under way in the Catalog, and what its providers have and call it. */
async function fill({ databases }: Bench) {
  for (const [table, rows] of [
    ["catalog_scope_records", scopes],
    ["catalog_provider_scope_mappings", mappings],
    ["catalog_provider_scope_observations", offers],
    ["catalog_scope_record_proposals", proposals],
    ["catalog_source_observations", observations],
    ["catalog_source_observation_bulk_review_jobs", reviews.map(([, , row]) => row)],
    [
      "catalog_authoring_bulk_jobs",
      [
        job("own", own),
        job("done", own, { status: "completed", result: { total: 2, of: [1.5, null] }, completed_at: after(9) }),
        ...others.map(([whose, context]) => job(`of_${whose}`, context)),
      ],
    ],
    [imported, imports],
    [batches, stored],
    [units, unitsOfBatches],
  ] as const satisfies readonly (readonly [string, readonly Row[]])[])
    for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), table, row);
}

export async function everybody(bench: Bench) {
  await fill(bench);
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers))
    for (const [tool, given] of Object.entries(tools)) {
      const its = `${tool} for ${name}`;
      const answers = await same(bench.compare, its, may === null ? 401 : 200, call(tool, given, headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  await sameKept(bench, "what was kept of every caller", 200);
}

/** Whoever operates the platform, for as long as Identity says so, and what they are told of what they ask. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers))
      for (const [tool, given] of Object.entries(tools)) {
        const its = `${tool} for the ${name} ${when}`;
        const found = operates && name !== "agent without operations" && !isOfAnother(tool, when) ? null : undefined;
        const answers = await same(bench.compare, its, 200, call(tool, given, headers));
        if (!operates || name === "agent without operations") expected(bench, its, answers, unavailable);
        else if (found === null) expected(bench, its, answers, null);
      }
    if (when === during) {
      const admin = callers["platform admin"]!;
      for (const ask of [lists, contents, ones, jobs, failures]) await ask(bench, admin);
    }
    await sameKept(bench, `what was kept of operators ${when}`, when === during ? 0 : 1);
  });
}

/** The jobs and the import are of one operator, and nobody else is told of them. */
const isOfAnother = (tool: string, when: string) =>
  when.startsWith("whom") && ["catalog.get-authoring-job", "catalog.get-scope-sync-batch"].includes(tool);

async function asking(bench: Bench, headers: Headers, tool: string, asked: readonly Asked[]) {
  for (const [given, found] of asked) {
    const its = `${tool} given ${JSON.stringify(given).slice(0, 160)}`;
    const answers = await same(bench.compare, its, 200, call(tool, given, headers));
    if (found === undefined) continue;
    expected(bench, its, answers, typeof found === "string" ? found : null);
    if (typeof found === "string") continue;
    const { items = [], total } = content(answers) as Readonly<{ items?: readonly unknown[]; total?: number }>;
    const is = [total ?? items.length, items.length].join();
    bench.compare.note(its, is === found.join() ? null : `are ${is}`);
  }
  await sameKept(bench, `what was kept of ${tool}`, asked.length);
}
const content = ({ native }: Answers) =>
  native.json<Readonly<{ result?: Readonly<{ structuredContent?: unknown }> }>>().result?.structuredContent ?? {};

/** What no schema of a tool takes. */
const misfits: readonly Asked[] = [[{ limit: "3" }], [{ offset: null }], [{ search: 5 }], [{ more: 1 }]];
/** Pages, as a number may ask for them. */
const paged: readonly Asked[] = [
  [{}],
  [{ limit: 3, offset: 2 }],
  [{ limit: 0 }],
  [{ limit: -1 }],
  [{ offset: -1 }],
  [{ limit: 1.5 }],
  [{ offset: 0.5 }],
  [{ limit: 501 }],
  [{ limit: 1e300 }],
  [{ offset: 1e300 }],
  [{ limit: 9_007_199_254_740_991 }],
  [{ limit: 9_007_199_254_740_992, offset: -9_007_199_254_740_992 }],
  [{ offset: 99_999 }],
];
const texts = (name: string, ...given: readonly string[]): readonly Asked[] =>
  ["", " ", "%", "\u00e9 & a=b+c", "a\u0000b", ...given].map((text) => [{ [name]: text }] as const);
const flags = (...names: readonly string[]): readonly Asked[] =>
  names.flatMap((name) => ["true", "false", " true", "TRUE", "nothing"].map((flag) => [{ [name]: flag }] as const));

async function lists(bench: Bench, headers: Headers) {
  for (const [tool, asked] of [
    [
      "catalog.search-items",
      [
        ...texts("search", "Kept", " kept "),
        ...texts("status", "active", "archived", " draft"),
        ...texts("blueprintId", blueprint.active, ` ${blueprint.active}`),
        ...texts("tag", "foil", "Holo", 'x"y'),
        ...texts("language", "ja", "EN"),
        ...texts("source", "parity"),
        ...flags("hasImages", "hasSourceReferences"),
        [{ blueprintState: "assigned" }],
        [{ blueprintState: "missing" }],
        [{ blueprintState: "nothing" }],
        [{ status: "active", tag: "foil", limit: 1 }, [2, 1]],
      ],
    ],
    [
      "catalog.list-fields",
      [
        ...texts("search", "filler", field.active),
        ...texts("status", "draft", "archived"),
        ...texts("valueType", "json", "JSON"),
        ...flags("filterable", "searchable", "sortable"),
        [{ search: "filler", limit: 7, offset: 55 }, [60, 5]],
      ],
    ],
    [
      "catalog.list-reference-records",
      [
        ...texts("search", "base", "BS"),
        ...texts("status", "active", "archived"),
        ...texts("typeKey", "set", "Set"),
        ...texts("relationshipType", "part-of", '"quoted"'),
        ...texts("relatedReferenceId", referenceRecord.draft),
        ...texts("attributeKey", "code", "a.b"),
        [{ attributeValue: "BS1" }],
        [{ attributeKey: "code", attributeValue: "BS1" }, [1, 1]],
        [{ attributeKey: "code", attributeValue: " BS1" }],
        [{ attributeKey: "code", attributeValue: "7" }],
      ],
    ],
    [
      "catalog.list-blueprints",
      [
        ...texts("search", "card"),
        ...texts("status", "published", "archived"),
        ...flags("hasComponents", "hasFieldRules", "hasDimensionRules"),
        [{ limit: 2, offset: 1 }, [Object.keys(blueprint).length - 1, 2]],
      ],
    ],
    [
      "catalog.list-categories",
      [
        ...texts("search", "cards"),
        ...texts("status", "published", "archived"),
        ...texts("parentCategoryId", category.active, ` ${category.active}`),
        ...texts("hierarchy", "root", "child", "Root"),
        [{ parentCategoryId: category.active }, [2, 2]],
      ],
    ],
    [
      "catalog.list-scope-observations",
      [
        ...texts("providerKey", "tcgdex", " TCGdex "),
        ...texts("unitKey", "cards", "CARDS"),
        ...texts("scopeKind", "set", " set"),
        [{ providerKey: "scryfall", limit: 1 }],
      ],
    ],
    [
      "catalog.list-scope-record-proposals",
      [
        ...texts("reviewStatus", "accepted", " accepted"),
        ...texts("productDomain", "pokemon", "chess"),
        ...texts("scopeKind", "series"),
        ...texts("search", "SURGING", "sparks ssp"),
        [{ productDomain: "pokemon", limit: 1 }, [2, 1]],
      ],
    ],
    ["catalog.get-scope-mapping-inbox", [...texts("productDomain", "pokemon", " magic ", "Magic")]],
    [
      "catalog.list-scope-records",
      [
        ...texts("search", "base", " BASE set"),
        ...texts("productDomain", "magic", " magic "),
        ...texts("scopeKind", "set"),
        ...texts("status", "draft", "archived"),
        ...texts("referenceRecordId", recordOf(2)),
        [{ productDomain: "magic", limit: 2 }, [4, 2]],
      ],
    ],
    [
      "catalog.list-source-observations",
      [
        ...texts("search", "booster", "blue eyes booster"),
        ...texts("status", "eligible", " promoted"),
        ...texts("provider", "tcgdex", " scryfall "),
        ...texts("language", "ja", "JA"),
        ...texts("productLineId", "3"),
        ...texts("seriesId", "base"),
        ...texts("setId", "base1", "BASE1"),
        ...texts("expansionId", "Legend of Blue Eyes"),
        [{ provider: "tcgdex", limit: 1 }],
      ],
    ],
  ] as const satisfies readonly (readonly [string, readonly Asked[]])[])
    await asking(bench, headers, tool, [...paged, ...misfits, ...asked]);
  for (const tool of [
    "catalog.list-product-content-types",
    "catalog.list-product-content-inclusion-policies",
    "catalog.list-product-measure-profiles",
    "catalog.list-provider-refresh-schedules",
  ])
    await asking(bench, headers, tool, [[{}], [{ limit: 1 }], [{ more: null }]]);
}

const chosen = (dimensionId: string, n: number) => ({ dimensionId, optionId: option(n) });

async function contents(bench: Bench, headers: Headers) {
  const [holds, held] = [
    "catalog.list-product-contents-for-container",
    "catalog.list-product-containers-for-contained",
  ] as const;
  const one = [chosen(dimension.size, 11), chosen(dimension.condition, 1)];
  const ids = [
    ...Object.values(item),
    ` ${item.held}\u00a0`,
    item.held.toUpperCase(),
    "",
    " ",
    "nothing",
    "cat_\u0000",
  ];
  await asking(bench, headers, holds, [
    [{ containerCatalogItemId: item.held }, [1, 1]],
    [{ containerCatalogItemId: item.missing }, [0, 0]],
    ...ids.map((containerCatalogItemId) => [{ containerCatalogItemId }] as const),
    ...ids.map((containerCatalogItemId) => [{ containerCatalogItemId, containerSelectedOptions: [] }] as const),
    ...[
      one,
      [...one].reverse(),
      one.map(({ dimensionId, optionId }) => ({ dimensionId: ` ${dimensionId}`, optionId: `${optionId}\n` })),
      [chosen(dimension.size, 11), chosen(dimension.size, 12)],
      [chosen(dimension.size, 999)],
      [{ dimensionId: "", optionId: "" }],
      [{ dimensionId: "nothing", optionId: "nothing" }],
      [{ dimensionId: dimension.size }],
      [{ ...one[0], more: 1 }],
      [null],
      null,
      {},
      "[]",
    ].flatMap((containerSelectedOptions) =>
      [item.held, item.box].map(
        (containerCatalogItemId) => [{ containerCatalogItemId, containerSelectedOptions }] as const,
      ),
    ),
    [{}],
  ]);
  await asking(bench, headers, held, [
    [{ containedCatalogItemId: item.plain }, [1, 1]],
    ...ids.map((containedCatalogItemId) => [{ containedCatalogItemId }] as const),
    [{}],
  ]);
}

/** Records that are asked for by their id. */
async function ones(bench: Bench, headers: Headers) {
  for (const [tool, name, there, gone, missing] of [
    [
      "catalog.get-item",
      "catalogItemId",
      Object.values(item).filter((one) => ![item.missing, item.removed].some((none) => none === one)),
      item.missing,
      "Catalog Item not found.",
    ],
    [
      "catalog.get-blueprint",
      "blueprintId",
      Object.values(blueprint).filter((one) => one !== blueprint.missing),
      blueprint.missing,
      "Blueprint not found.",
    ],
    [
      "catalog.get-category",
      "categoryId",
      Object.values(category).filter((one) => one !== category.missing),
      category.missing,
      "Category not found.",
    ],
    ...(["catalog.get-scope-record", "catalog.get-scope-coverage"] as const).map(
      (tool) =>
        [
          tool,
          "scopeRecordId",
          Object.values(scope).filter((one) => one !== scope.missing),
          scope.missing,
          "Scope Record not found.",
        ] as const,
    ),
  ] as const) {
    const of = (given: string, words?: string): Asked => [{ [name]: given }, words];
    const asked: Asked[] = [
      ...there.map((one) => of(one)),
      of(` ${there[0]}\u00a0`),
      of(gone, missing),
      of(there[0]!.toUpperCase()),
      of(accounts.owner),
      of(`${there[0]!.slice(0, 4)}\u0000`, internal),
      ...["", " ", "nothing", "a/b", "%25"].map((one) => of(one)),
      [{}],
      [{ [name]: 5 }],
      [{ [name]: there[0], more: 1 }],
    ];
    for (const one of there) {
      const its = `${tool} of ${one}`;
      expected(bench, its, await same(bench.compare, its, 200, call(tool, { [name]: one }, headers)), null);
    }
    await asking(bench, headers, tool, asked);
  }
}

/** What is under way is told to whoever began it. */
async function jobs(bench: Bench, headers: Headers) {
  const [missing, noBatch] = ["Catalog authoring job not found.", "Scope Sync Batch not found."];
  await asking(bench, headers, "catalog.get-authoring-job", [
    [{ jobId: " job_agent_own\u00a0" }],
    [{ jobId: "job_agent_done" }],
    ...others.map(([whose]) => [{ jobId: `job_agent_of_${whose}` }, missing] as const),
    [{ jobId: "nothing" }, missing],
    [{ jobId: "" }],
    [{ jobId: " " }],
    [{ jobId: "a\u0000b" }, internal],
    [{}],
  ]);
  await asking(bench, headers, "catalog.get-scope-sync-batch", [
    ...stored.map(({ batch_id }) => [{ batchId: batch_id }] as const),
    [{ batchId: " job_batch_done " }],
    [{ batchId: "job_batch_of_user" }, noBatch],
    [{ batchId: "job_batch_of_account" }, noBatch],
    [{ batchId: "nothing" }, noBatch],
    [{ batchId: "" }, "batchId is required."],
    [{ batchId: "\ufeff" }, "batchId is required."],
    [{ batchId: "a\u0000b" }, internal],
    [{}],
  ]);
  await asking(bench, headers, "catalog.list-merge-candidate-bulk-jobs", [
    [{ scopeRecordId: " csr_seen " }],
    [{ scopeRecordId: "nothing" }, [0, 0]],
    [{ scopeRecordId: "" }, "scopeRecordId is required."],
    [{ scopeRecordId: " " }, "scopeRecordId is required."],
    [{ scopeRecordId: "a\u0000b" }],
    [{}],
    [{ scopeRecordId: "csr_seen", status: "failed" }],
  ]);
}

/** Where the Catalog cannot be read, the caller is told no more than that. */
async function failures(bench: Bench, headers: Headers) {
  const move = async (from: string, to: string) => {
    for (const side of sides) await bench.databases.on(side, "catalog").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  for (const [table, tool] of [
    ["catalog_scope_records", "catalog.list-scope-records"],
    ["catalog_product_content_types", "catalog.list-product-content-types"],
    ["catalog_authoring_bulk_jobs", "catalog.get-authoring-job"],
  ] as const) {
    await move(table, `${table}_away`);
    await asking(bench, headers, tool, [[tools[tool]!, internal]]);
    await move(`${table}_away`, table);
  }
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { compare, fixture, restart } = bench;
  const { headers } = fixture.callers.owner;
  const relay = { relayed: true };
  for (const tool of [
    "catalog.preview-bulk-publish-catalog-items",
    "catalog.create-reference-record",
    "discovery.get-item-detail",
  ])
    await same(compare, tool, 200, call(tool, {}, headers), relay);
  const [one, all] = ["catalog.get-item", "catalog.search-items"] as const;
  for (const [name, setting, isLeft] of [
    ["without the Catalog", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, () => true],
    ["with items left", { PLATFORM_API_NATIVE_EXCEPT: "GET /api/catalog/items/{id}" }, (tool: string) => tool === one],
  ] as const) {
    await restart(setting);
    for (const tool of [one, all])
      await same(compare, `${tool} ${name}`, 200, call(tool, tools[tool], headers), isLeft(tool) ? relay : {});
  }
  await restart();
  await same(compare, "an item again", 200, call(one, tools[one], headers));
  await sameKept(bench, "what was kept under every setting", 5);
}

/** No log says what an operator wrote or what proves something. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
