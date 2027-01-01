import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { contentType, inclusionPolicy, item, words } from "./catalog-fixtures";
import { sides } from "./databases";

type Row = Readonly<Record<string, unknown>>;

const admin = "platform admin";
/** Reads of the Catalog, and nothing that changes it. */
const reader = "platform admin's agent of the catalog only";
/** Times that follow each other, so that no list is left to choose an order. */
const after = (n: number) => new Date(Date.UTC(2026, 1, 2, 3, 4, 5, 678) + n * 60_000).toISOString();

const addTo = async ({ databases }: Bench, table: string, rows: readonly Row[]) => {
  for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), table, row);
};
const onBoth = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "catalog").query(sql, [...values]);
};
/** JSON in a text of JSON, as an older release stored it. */
const twice = (value: unknown) => JSON.stringify(JSON.stringify(value));

export const observation = (name: string, n: number, more: Row = {}): Row => ({
  observation_id: `obs_seen_${name}`,
  provider_key: "tcgdex",
  external_key: `base-${n}`,
  source_url: "https://provider.example/cards",
  language_code: "en",
  source_record_hash: `hash-${n}`,
  observed_at: after(n),
  source_profile_key: "cards",
  source_profile_version: "v1",
  source_mapping_fingerprint: "f",
  normalized: { kind: "card", name: `Card ${n}` },
  source_payload: {},
  updated_at: after(n + 1),
  ...more,
});
const reference = (providerKey: string, externalKey: string) => ({ providerKey, externalKey });
const held = (lines: readonly unknown[], more: Row = {}) => ({
  kind: "provider-product",
  name: "Booster Box",
  skuReferences: [],
  productContentsPromotion: { lines },
  ...more,
});

const lines = [
  {
    contentTypeId: contentType.pack,
    containedCatalogItemId: item.pack,
    inclusionPolicyId: inclusionPolicy.sure,
    quantity: 36,
    containedSelectedOptions: [
      { dimensionId: "dim_language", optionId: "opt_en" },
      { dimensionId: "{optionId}", optionId: "a" },
    ],
    provenance: { zeta: 1, Alpha: 2, sourceUrl: "x", rawText: "y", "\u00e9": 3, " ": 4, apiToken: "z" },
  },
  {
    contentTypeId: " ",
    candidateContentTypeIds: [contentType.card, contentType.card, " "],
    candidateCatalogItemIds: [item.plain, item.kept],
    inclusionPolicyId: "pip_unknown",
    quantity: 1.5,
  },
  { contentTypeId: "pct_unknown", candidateCatalogItemIds: [item.plain], inclusionPolicyId: "", quantity: "3" },
  {
    contentTypeId: null,
    candidateContentTypeIds: ["a", "b"],
    containedCatalogItemId: ` ${item.kept} `,
    inclusionPolicyId: inclusionPolicy.retired,
    provenance: ["list"],
  },
  {},
];

export const observations: readonly Row[] = [
  observation("full", 1, {
    sync_run_id: "run_1",
    source_updated_at: after(-10),
    normalized: {
      kind: "card",
      name: words,
      setId: "base1",
      setName: "Base Set",
      expansionId: "BASE1",
      expansionName: "Base Set",
      cardNumber: "4/102",
      seriesId: "base",
      productLineName: "Pok\u00e9mon",
      productCategoryName: "Cards",
      productLineId: "3",
      languageCode: "en",
      imageUrls: [
        "http://assets.tcgdex.net/en/base/base1/4",
        7,
        "https://elsewhere.example/4.png",
        "https://assets.tcgdex.net/en/base/base1/4/high.png?",
        "https://assets.tcgdex.net/second.png",
      ],
      externalCatalogItemReferences: [reference("a", "b:c"), reference("a:b", "c"), reference("tcgdex", "base1-4")],
      externalProductReferences: [reference("tcgdex", "base1-4"), reference("scryfall", "{provider}")],
      mergeIdentity: {
        tcg: "pokemon",
        productLineId: "4",
        productLineName: "Pok\u00e9mon",
        setName: "Base Set",
        printedProductName: words,
        collectorNumber: "4",
        languageCode: "en",
        productForm: "",
        barcode: null,
      },
      numbers: { whole: 1.0, half: 0.5, huge: 1e21, tiny: 1e-7 },
    },
    source_payload: {
      id: "base1-4",
      detail: { productLineId: "5", name: "Charizard" },
      prices: { low: 1 },
      variants: [{ price: 3, name: "holo" }, { nested: { apiKey: "k", Seller: "s", kept: [1, null, true] } }],
      accessToken: "t",
      authorization: null,
    },
  }),
  observation("changed", 2, {
    provider_key: "scryfall",
    language_code: "ja",
    status: "changed",
    status_reason: "The provider changed the name.",
    promotion_profile_version: "v2",
    normalized: {
      kind: "card",
      name: "Lightning Bolt",
      setName: "Alpha",
      cardNumber: " ",
      imageUrls: ["https://cards.scryfall.io/a.jpg?1562404626"],
    },
    source_payload: { productLineId: "3", marketplace: "m" },
  }),
  observation("promoted", 3, {
    status: "promoted",
    promoted_catalog_item_id: item.kept,
    promoted_reference_record_id: "ref_1",
    promoted_at: after(30),
    promotion_profile_key: "promote",
    promotion_profile_version: "v3",
    promotion_plan_fingerprint: "plan",
    normalized: held(lines, { skuReferences: [{ sku: 1 }, { sku: 2 }], providerProductId: "p-3" }),
  }),
  observation("rejected", 4, { status: "rejected", status_reason: "", normalized: held(lines.slice(0, 2)) }),
  observation("linked", 5, { promoted_catalog_item_id: item.plain, normalized: held(lines) }),
  observation("ready", 6, { normalized: held(lines.slice(0, 1), { productContentsEvidence: { a: 1 } }) }),
  observation("retained", 7, {
    provider_key: "ygoprodeck",
    normalized: held([], {
      productContentsEvidence: [],
      setName: null,
      expansionName: "Legend of Blue Eyes",
      imageUrls: ["https://user@images.ygoprodeck.com/a.jpg", "https://images.ygoprodeck.com:444/a.jpg"],
    }),
  }),
  observation("bare", 8, {
    provider_key: "parity",
    normalized: { kind: "set", name: "Base", setId: "base1", imageUrls: "none", mergeIdentity: {} },
    source_payload: ["price", { price: 1 }, "token"],
  }),
  observation("same_time", 8, {
    external_key: "base-8b",
    source_payload: JSON.stringify("a price in a text"),
    language_code: "de",
  }),
];

/** What providers said of cards and products, one after the other and each by itself. */
export async function seen(bench: Bench) {
  const { compare, at } = bench;
  await addTo(bench, "catalog_source_observations", observations);
  const all = "/source-observations";
  for (const query of [
    "",
    "?limit=2",
    "?limit=2&offset=1",
    "?limit=0",
    "?limit=-1",
    "?limit=2.9",
    "?limit=%203%20",
    "?limit=0x3",
    "?limit=1e1",
    "?limit=ten",
    "?limit=Infinity",
    "?limit=",
    "?limit=99999",
    "?offset=3",
    "?offset=-2",
    "?offset=1.5",
    "?offset=1e300",
    "?provider=tcgdex",
    "?provider=%20scryfall%20",
    "?provider=TCGdex",
    "?source=scryfall",
    "?source=scryfall&provider=tcgdex",
    "?provider=%20&source=scryfall",
    "?language=ja",
    "?language=JA",
    "?productLineId=3",
    "?productLineId=5",
    "?productLineId=4",
    "?seriesId=base",
    "?setId=base1",
    "?setId=BASE1",
    "?setId=BASE1&provider=tcgdex",
    "?setId=base%20set&provider=tcgdex",
    "?setId=Base%20Set",
    "?expansionId=base1&setId=nothing",
    "?expansionId=Legend%20of%20Blue%20Eyes",
    "?status=observed",
    "?status=eligible",
    "?status=eligible&limit=1",
    "?status=%20promoted",
    "?status=Promoted",
    "?status=nothing",
    "?search=booster",
    "?search=BOOSTER%20box",
    "?search=blue%20eyes%20booster",
    "?search=base-8b",
    "?search=%25",
    "?search=%27%20%26%20!",
    "?search=%20",
    "?search=booster&status=rejected&provider=tcgdex&language=en&limit=1",
    "?status=observed&status=promoted",
    "?unknown=1",
  ])
    await compare.same(`observations${query}`, 200, at(`${all}${query}`, admin));
  for (const row of observations) {
    const one = `${all}/${String(row.observation_id)}`;
    await compare.same(one, 200, at(one, admin));
    for (const caller of [admin, reader] as const)
      await compare.same(`${one}/evidence by ${caller}`, 200, at(`${one}/evidence`, caller));
  }
  for (const one of ["nothing", "a%20b", "%25", "OBS_SEEN_FULL", "bulk-jobs", "merge-candidate-bulk-jobs"])
    for (const rest of ["", "/evidence"])
      await compare.same(`observation ${one}${rest}`, 404, at(`${all}/${one}${rest}`, admin));

  // The names of kinds of contents are English ones first, then those of the default language, then keys.
  const named = "UPDATE catalog_product_content_types SET display_name = $1::jsonb WHERE content_type_id = $2";
  const evidence = `${all}/obs_seen_linked/evidence`;
  for (const [title, name] of [
    ["another language", { defaultLocale: "ja", values: { ja: "\u30d1\u30c3\u30af" } }],
    ["an empty text", { defaultLocale: "en", values: { en: "" } }],
    ["a language that has none", { defaultLocale: "de", values: { ja: "x" } }],
    ["an older text", "Pack"],
  ] as const) {
    await onBoth(bench, named, [JSON.stringify(name), contentType.pack]);
    await compare.same(`contents named in ${title}`, 200, at(evidence, admin));
  }
  // Where the names cannot be read, their ids are told.
  await onBoth(bench, "ALTER TABLE catalog_product_content_types RENAME TO names_away");
  await compare.same("contents whose names cannot be read", 200, at(evidence, admin));
  await onBoth(bench, "ALTER TABLE names_away RENAME TO catalog_product_content_types");
}

export const candidate = (name: string, n: number, more: Row = {}): Row => ({
  candidate_id: `cmc_seen_${name}`,
  scope_record_id: "csr_seen",
  identity_fingerprint: `seen-${n}`,
  status: "ready",
  identity_json: { collectorNumber: String(n) },
  promotion_intent: "create-catalog-item",
  created_at: after(n),
  updated_at: after(n),
  ...more,
});
const candidates: readonly Row[] = [
  candidate("full", 1, {
    sync_run_ids_json: ["run_1", "run_2"],
    status: "has-conflicts",
    status_reason: "Two providers disagree.",
    identity_json: { collectorNumber: "4", setName: "not told", tcg: "pokemon", numbers: [1.0, 1e21] },
    matched_catalog_item_id: item.kept,
    matched_product_ids_json: ["prd_1"],
    proposed_catalog_item_facts_json: { name: words, setName: "Base 100%_a\\b", productLineName: "Pok\u00e9mon" },
    proposed_external_catalog_item_references_json: [reference("a", "b")],
    proposed_external_product_references_json: [reference("c", "d")],
    conflicts_json: [{ field: "name" }],
    warnings_json: [{ code: "w" }],
    field_provenance_json: [{ field: "name", from: "tcgdex" }],
  }),
  candidate("promoted", 2, {
    status: "promoted",
    applied_catalog_item_id: item.plain,
    applied_mode: "create",
    application_approval_version: 4,
    application_plan_fingerprint: "plan",
    last_stream_version: 7,
    proposed_catalog_item_facts_json: { expansionName: "Alpha", name: null },
  }),
  candidate("stale", 3, { status: "stale", stale_at: after(40), promotion_intent: "link-existing-catalog-item" }),
  candidate("deferred", 4, { status: "deferred", scope_record_id: "csr_other" }),
  candidate("rejected", 4, { status: "rejected", identity_json: { collectorNumber: 9 } }),
];
export const member = (of: string, name: string, n: number, more: Row = {}): Row => ({
  candidate_id: `cmc_seen_${of}`,
  observation_id: `obs_seen_${name}`,
  provider_key: "tcgdex",
  external_key: `base-${n}`,
  source_record_hash: `hash-${n}`,
  source_profile_key: "cards",
  source_profile_version: "v1",
  source_mapping_fingerprint: "f",
  observed_at: after(n),
  added_at: after(n + 1),
  ...more,
});

/** What the sayings of several providers were joined to. */
export async function joined(bench: Bench) {
  const { compare, at } = bench;
  await addTo(bench, "catalog_merge_candidates", candidates);
  await addTo(bench, "catalog_merge_candidate_observations", [
    member("full", "full", 1, { sync_run_id: "run_1" }),
    member("full", "changed", 2, { observed_at: "2026-02-02T03:04:05.123456Z" }),
    member("promoted", "changed", 2),
    member("stale", "gone", 3),
    member("deferred", "retained", 7),
  ]);
  for (const query of [
    "",
    "?limit=2",
    "?limit=2&offset=1",
    "?limit=0",
    "?limit=-1",
    "?limit=3rows",
    "?limit=0x3",
    "?limit=%20%2B2.9",
    `?limit=${"9".repeat(30)}`,
    "?offset=1rows",
    "?offset=-1",
    "?offset=99999",
    `?offset=${"9".repeat(30)}`,
    "?status=ready",
    "?status=has-conflicts",
    "?status=%20ready",
    "?status=nothing",
    "?syncRunId=run_2",
    "?syncRunId=%20run_2%20",
    "?syncRunId=run",
    "?identityFingerprint=seen-1",
    "?scopeRecordId=csr_other",
    `?matchedCatalogItemId=${item.kept}`,
    "?search=cmc_seen",
    "?search=BASE",
    "?search=100%25_a%5Cb",
    "?search=%25",
    "?search=_",
    "?search=alpha",
    "?search=9",
    "?search=%20",
    "?provider=tcgdex",
    "?provider=scryfall&language=ja",
    "?provider=scryfall&language=en",
    "?productLineId=5",
    "?productLineId=3",
    "?productLineName=Pok%C3%A9mon",
    "?expansionId=Legend%20of%20Blue%20Eyes",
    "?setId=base1",
    "?setId=BASE1&expansionId=%20",
    "?setId=base1&status=promoted",
    "?setId=base1&search=seen&limit=1",
    "?status=ready&status=stale",
    "?unknown=1",
  ])
    await compare.same(`joined${query}`, 200, at(`/source-observations/merge-candidates${query}`, admin));
}

const context = (user: string, account: string, tenantId = "tnt_identity") => ({
  tenantId,
  audit: { performedByUserId: user, forAccountId: account },
});
export const own = context(id("usr", 9), accounts.platform);
export const others = [
  ["user", context(id("usr", 1), accounts.platform)],
  ["account", context(id("usr", 9), accounts.owner)],
  ["tenant", context(id("usr", 9), accounts.platform, "tnt_other")],
  ["nobody", null],
] as const;
export const work = (name: string, n: number, more: Row = {}): Row => ({
  job_id: `job_seen_${name}`,
  job_kind: "promote",
  status: "running",
  payload: { action: "promote", selectionMode: "explicit", observationIds: ["obs_seen_full"], scope: {} },
  progress: { phase: "running", completed: 1, total: 4, currentName: words },
  event_context: own,
  created_at: after(n),
  updated_at: after(n + 1),
  ...more,
});
const app = "merge-candidate-promote-application-v1";
const ofScope = (kind: string, more: Row = {}): Row => ({
  job_kind: kind,
  payload: { scopeRecordId: "csr_seen", ...(kind === app ? { promotionApplicationVersion: 1 } : {}) },
  ...more,
});
const none = { appliedCatalogItemId: null, appliedMode: null, approvalVersion: null, planFingerprint: null };
const applied = {
  promoted: 1,
  deferred: 0,
  skippedNotEligible: 1,
  failed: 1,
  outcomes: [
    {
      candidateId: "a",
      status: "promoted",
      appliedCatalogItemId: item.kept,
      appliedMode: "create",
      approvalVersion: 1,
      planFingerprint: "p",
    },
    { candidateId: "b", status: "skipped-not-eligible", disposition: "reference-only", ...none },
    { candidateId: "c", status: "failed", failureDiagnosticCode: "promotion-plan-blocked:missing-title", ...none },
  ],
};
const cancelled = {
  status: "failed",
  error_message: "Operator cancelled candidate review job.",
  completed_at: after(90),
};
const promoted = { requested: 4, promoted: 2, skipped: 1, failed: 1, outcomes: [{ observationId: "a", n: 1.5 }] };

/** The jobs of either family, with what each caller is told of them. */
export const jobs: readonly (readonly [status: number, outcome: number, row: Row])[] = [
  [200, 202, work("open", 1, { started_at: after(2) })],
  [
    200,
    404,
    work("queued", 2, {
      job_kind: "reapply",
      status: "queued",
      payload: {
        action: "reapply",
        selectionMode: "scope",
        observationIds: [],
        reason: words,
        scope: { search: " a ", status: "", provider: "tcgdex", setId: "base1", expansionId: " ", seriesId: null },
        profileSnapshot: [{ key: "cards", version: 1.0 }],
        reapplyProfileMode: "original-source-profile",
        promoteAsDraft: true,
      },
    }),
  ],
  [
    200,
    404,
    work("reject", 3, {
      job_kind: "reject",
      status: "completed",
      payload: twice({ action: "reject", scope: { expansionId: "x", setId: "y" }, reapplyProfileMode: "?" }),
      progress: twice({ completed: 1, total: 1 }),
      result: twice({ rejected: 1 }),
      event_context: twice(own),
      completed_at: after(9),
    }),
  ],
  [200, 200, work("done", 4, { status: "completed", result: promoted, completed_at: after(9) })],
  [200, 200, work("failed", 5, { status: "failed", error_message: words, completed_at: after(9) })],
  [200, 200, work("uneven", 6, { status: "completed" })],
  [200, 200, work("lost", 7, { status: "completed" })],
  [200, 404, work("candidate", 8, ofScope("merge-candidate-promote", { result: { promoted: 1 } }))],
  [200, 404, work("candidate_defer", 9, ofScope("merge-candidate-defer", { status: "queued" }))],
  [
    200,
    404,
    work("candidate_applied", 10, ofScope(app, { status: "completed", result: applied, completed_at: after(50) })),
  ],
  [200, 404, work("candidate_open", 11, ofScope(app, { payload: { promotionApplicationVersion: 1, reason: words } }))],
  [
    200,
    404,
    work("candidate_failed", 12, ofScope(app, { status: "failed", error_message: "No.", completed_at: after(51) })),
  ],
  [200, 404, work("candidate_cancelled", 13, ofScope("merge-candidate-promote", cancelled))],
  [200, 404, work("candidate_cancelled_early", 14, ofScope("merge-candidate-defer", { ...cancelled, progress: {} }))],
  [404, 404, work("other_kind", 15, { job_kind: "import" })],
  ...others.flatMap(([whose, event_context], n) => [
    [404, 404, work(`of_another_${whose}`, 20 + n, { event_context })] as const,
    [
      404,
      404,
      work(
        `candidate_of_another_${whose}`,
        30 + n,
        ofScope("merge-candidate-promote", { status: "failed", event_context }),
      ),
    ] as const,
  ]),
];
const event = (name: string, sequence: number, snapshot: unknown): Row => ({
  job_id: `job_seen_${name}`,
  sequence,
  event_name: "job",
  snapshot,
  created_at: after(100 + sequence),
});
const said = (status: string, more: Row = {}) => ({
  action: "promote",
  status,
  progress: { completed: 4, total: 4 },
  result: null,
  errorMessage: null,
  ...more,
});

/** What an operator's own decisions about many sayings have come to. */
export async function decisions(bench: Bench) {
  const { compare, at } = bench;
  const all = "/source-observations";
  const [active, failed] = [
    `${all}/bulk-jobs/active`,
    `${all}/merge-candidate-bulk-jobs/failed?scopeRecordId=csr_seen`,
  ];
  const ask = (path: string, status = 200) => compare.same(path, status, at(path, admin));
  for (const path of [active, `${active}?status=completed`, failed]) await ask(path);
  await addTo(
    bench,
    "catalog_source_observation_bulk_review_jobs",
    jobs.map(([, , row]) => row),
  );
  await addTo(bench, "catalog_source_observation_bulk_review_job_events", [
    event("open", 1, said("queued")),
    event("open", 2, said("running")),
    event("reject", 1, said("completed", { action: "reject" })),
    event("done", 1, said("running")),
    event("done", 12, said("completed", { result: promoted })),
    event(
      "failed",
      3,
      said("failed", { errorMessage: words, result: { requested: 5, promoted: 1, skipped: 1, failed: 0 } }),
    ),
    event("uneven", 2, twice(said("completed", { result: { requested: 2, promoted: 0, skipped: 0, failed: 2 } }))),
    event("lost", 2, said("completed", { result: { rejected: 3 } })),
  ]);
  for (const [status, outcome, row] of jobs) {
    const one = `${all}/bulk-jobs/${String(row.job_id)}`;
    await ask(one, status);
    await ask(`${one}/outcome`, outcome);
  }
  for (const one of ["nothing", "a%20b", "ACTIVE", "active%20", "evidence"])
    for (const rest of ["", "/outcome"]) await ask(`${all}/bulk-jobs/${one}${rest}`, 404);
  for (const query of [
    "",
    "?scopeRecordId=csr_seen",
    "?scopeRecordId=%20csr_seen%20",
    "?scopeRecordId=nothing",
    "?scopeRecordId=%20",
    "?kind=merge-candidate-promote",
    "?kind=merge-candidate-defer",
    "?kind=merge-candidate-defer&scopeRecordId=csr_seen",
    "?status=completed",
    "?status=completed&kind=merge-candidate-defer",
    "?status=completed&scopeRecordId=csr_seen",
    "?unknown=1",
  ])
    await ask(`${active}${query}`);
  for (const query of [
    `?kind=${app}`,
    "?kind=promote",
    "?status=failed",
    "?status=queued",
    "?status=Completed",
    "?cursor=a",
    "?status=completed&cursor=a",
    "?status=completed&cursor=WyJhIiwiYiJd",
    "?status=completed&cursor=e30",
    "?status=failed&cursor=a",
  ])
    await ask(`${active}${query}`, 400);
  await ask(failed);
  for (const query of ["", "?scopeRecordId=", "?scopeRecordId=%20"])
    await ask(`${all}/merge-candidate-bulk-jobs/failed${query}`, 400);
  await ask(`${all}/merge-candidate-bulk-jobs/failed?scopeRecordId=nothing`);
  for (const caller of [reader, "owner"] as const)
    for (const path of [active, failed, `${all}/bulk-jobs/job_seen_open`, `${all}/bulk-jobs/job_seen_done/outcome`])
      await compare.same(`${path} by ${caller}`, caller === "owner" ? 403 : 200, at(path, caller));

  // How far the promotion of a set is, whoever started it.
  const promotion = (scope: string) => `${all}/scopes/${scope}/promotion`;
  const way = (scope: string, name: string, n: number, more: Row = {}) =>
    work(`way_${name}`, n, { job_kind: app, payload: { scopeRecordId: `csr_way_${scope}` }, ...more });
  const queued = { status: "queued", progress: { phase: "queued", completed: 0, total: 4, counts: { failed: 0 } } };
  const byAnother = { event_context: others[0][1] };
  await addTo(bench, "catalog_source_observation_bulk_review_jobs", [
    way("queued", "queued", 101, { ...queued, job_kind: "merge-candidate-promote" }),
    way("two", "two_own", 103, queued),
    way("two", "two_other", 102, { ...queued, ...byAnother }),
    way("two", "two_ended", 104, { status: "completed", result: applied, completed_at: after(105) }),
    way("running", "running_late", 107, queued),
    way("running", "running", 106, { progress: { completed: 3, total: 4, counts: { failed: 2 } }, ...byAnother }),
    way("ended", "ended_first", 108, { status: "completed", result: applied, completed_at: after(120) }),
    way("ended", "ended", 109, {
      status: "failed",
      error_message: "No.",
      result: { failed: 3 },
      completed_at: after(110),
    }),
    way("done", "done", 110, { status: "completed", result: applied, completed_at: after(111), ...byAnother }),
    way("stopped", "stopped", 111, cancelled),
    way("bare", "bare", 112, { progress: {}, event_context: others[2][1] }),
    way("same", "same_b", 113, queued),
    way("same", "same_a", 113, { ...queued, event_context: others[1][1] }),
    way("deferred", "deferred", 114, { ...queued, job_kind: "merge-candidate-defer" }),
    way("odd", "odd", 115, { progress: { completed: "some", total: 4 } }),
  ]);
  // Promoted cards an import changed since: at which moments it stored what, and what the last promotion said.
  const changed = "changed";
  const cards: readonly (readonly [set: string, name: string, more: Row, stored: readonly [string, number][]])[] = [
    [
      "done",
      "changed",
      {},
      [
        [changed, 109],
        [changed, 111],
      ],
    ],
    ["done", "recorded", {}, [["recorded", 111]]],
    ["done", "refreshed", {}, [["refreshed", 111]]],
    ["done", "before", {}, [[changed, 109]]],
    ["done", "at_once", {}, [[changed, 110]]],
    ["done", "unit_failed", {}, []],
    ["done", "result_failed", {}, []],
    ["done", "skipped", {}, []],
    ["done", "no_item", { applied_catalog_item_id: null }, [[changed, 111]]],
    ["done", "ready", { status: "ready" }, [[changed, 111]]],
    ["done", "differs", {}, []],
    ["ended", "between", {}, [[changed, 109]]],
    ["stopped", "differs", {}, []],
    ["stopped", "same", {}, [[changed, 112]]],
    ["never", "differs", {}, []],
  ];
  const named = ([set, name]: (typeof cards)[number]) => `way_${set}_${name}`;
  await addTo(
    bench,
    "catalog_merge_candidates",
    cards.map((card, n) =>
      candidate(named(card), n, {
        scope_record_id: `csr_way_${card[0]}`,
        status: "promoted",
        applied_catalog_item_id: item.plain,
        ...card[2],
      }),
    ),
  );
  await addTo(
    bench,
    "catalog_merge_candidate_observations",
    cards.map((card, n) => member(named(card), named(card), n)),
  );
  await addTo(
    bench,
    "catalog_source_observations",
    cards.map((card, n) =>
      observation(named(card), n, {
        external_key: named(card),
        ...(card[1] === "differs" ? { source_record_hash: "another" } : {}),
      }),
    ),
  );
  for (const card of cards) {
    const stream = `catalog.source-observation-obs_seen_${named(card)}`;
    if (card[3].length === 0) continue;
    await addTo(bench, "event_store_streams", [
      { stream_id: stream, current_version: card[3].length, updated_at: after(1) },
    ]);
    await addTo(
      bench,
      "event_store_events",
      card[3].map(([type, moment], index) => ({
        event_id: `${stream}:${index + 1}`,
        stream_id: stream,
        stream_version: index + 1,
        tenant_id: "tnt_identity",
        stream_context_name: "catalog",
        stream_category: "source-observation",
        event_type: `catalog.source-observation.${type}`,
        payload: {},
        occurred_at: after(moment),
        recorded_at: after(moment),
        performed_by_user_id: id("usr", 1),
        for_account_id: accounts.platform,
      })),
    );
  }
  await addTo(
    bench,
    "catalog_source_observation_bulk_review_work_units",
    (
      [
        ["unit_failed", "failed", null],
        ["result_failed", "completed", { status: "failed" }],
        ["skipped", "completed", { status: "skipped-not-eligible" }],
      ] as const
    ).map(([name, state, result]) => ({
      job_id: "job_seen_way_done",
      unit_id: `cmc_seen_way_done_${name}`,
      payload: {},
      state,
      result,
      created_at: after(110),
      updated_at: after(111),
    })),
  );
  const newer: Readonly<Record<string, number>> = {
    csr_way_done: 4,
    csr_way_ended: 1,
    csr_way_stopped: 1,
    csr_way_never: 1,
  };
  for (const [scope, job] of [
    ["csr_seen", "job_seen_candidate"],
    ["csr_way_queued", "job_seen_way_queued"],
    ["csr_way_two", null],
    ["csr_way_running", null],
    ["csr_way_ended", "job_seen_way_ended"],
    ["csr_way_done", null],
    ["csr_way_stopped", "job_seen_way_stopped"],
    ["csr_way_bare", null],
    ["csr_way_same", null],
    ["csr_way_deferred", undefined],
    ["csr_way_never", undefined],
    ["%20csr_seen", undefined],
    ["nothing", undefined],
  ] as const) {
    const path = promotion(scope);
    const { typescript } = await compare.same(path, 200, at(path, admin));
    const said = JSON.parse(typescript.text) as { promotion: Row | null; newerCards: number };
    const told = said.promotion?.ownJobId;
    compare.note(`whose promotion of ${scope}`, told === job ? null : `${String(told)}, not ${String(job)}`);
    const count = newer[scope] ?? 0;
    compare.note(`newer cards of ${scope}`, said.newerCards === count ? null : `${said.newerCards}, not ${count}`);
  }
  await ask(promotion("csr_way_odd"), 500);
  for (const caller of [reader, "owner"] as const)
    await compare.same(
      `a promotion by ${caller}`,
      caller === "owner" ? 403 : 200,
      at(promotion("csr_way_two"), caller),
    );
  for (const [table, column, start] of [
    ["catalog_source_observation_bulk_review_work_units", "job_id", "job_seen_way_"],
    ["catalog_source_observation_bulk_review_jobs", "job_id", "job_seen_way_"],
    ["catalog_merge_candidates", "candidate_id", "cmc_seen_way_"],
    ["catalog_source_observations", "observation_id", "obs_seen_way_"],
    ["event_store_events", "stream_id", "catalog.source-observation-obs_seen_way_"],
    ["event_store_streams", "stream_id", "catalog.source-observation-obs_seen_way_"],
  ] as const)
    await onBoth(bench, `DELETE FROM ${table} WHERE starts_with(${column}, $1)`, [start]);

  // Many that ended at two moments: a page is followed by the next, and no job is on both.
  await onBoth(
    bench,
    `INSERT INTO catalog_source_observation_bulk_review_jobs
      SELECT (jsonb_populate_record(row, jsonb_build_object('job_id', 'job_many_' || lpad(n::text, 3, '0'),
        'created_at', row.created_at + n * interval '1 minute',
        'completed_at', row.completed_at + (n % 2) * interval '1 microsecond'))).*
      FROM catalog_source_observation_bulk_review_jobs row, generate_series(1, 120) n
      WHERE row.job_id = 'job_seen_candidate_applied'`,
  );
  let cursor: string | undefined;
  let pages = 0;
  do {
    const query = `?status=completed&scopeRecordId=csr_seen${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
    const { typescript } = await compare.same(
      `the jobs that ended, page ${pages + 1}`,
      200,
      at(`${active}${query}`, admin),
    );
    cursor = (JSON.parse(typescript.text) as { cursor?: string }).cursor;
    pages += 1;
  } while (cursor !== undefined && pages < 9);
  compare.note("the jobs that ended", pages === 3 ? null : `${pages} pages, not 3`);
  await onBoth(
    bench,
    "UPDATE catalog_source_observation_bulk_review_jobs SET status = 'running', completed_at = NULL WHERE job_id LIKE 'job_many_%'",
  );
  await ask(`${active}?scopeRecordId=csr_seen`);
  await onBoth(
    bench,
    "UPDATE catalog_source_observation_bulk_review_jobs SET status = 'failed' WHERE job_id LIKE 'job_many_%'",
  );
  await ask(failed);

  // Fifty observation jobs are read, whosever they are.
  await onBoth(bench, "DELETE FROM catalog_source_observation_bulk_review_jobs WHERE job_id LIKE 'job_many_%'");
  await addTo(
    bench,
    "catalog_source_observation_bulk_review_jobs",
    Array.from({ length: 50 }, (_, n) =>
      work(`before_${n}`, n - 60, { event_context: context(id("usr", 1), accounts.owner) }),
    ),
  );
  await ask(active);
  await onBoth(bench, "DELETE FROM catalog_source_observation_bulk_review_jobs WHERE job_id LIKE 'job_seen_before_%'");

  // A job that ended without saying what became of each card is told by nobody.
  await addTo(bench, "catalog_source_observation_bulk_review_jobs", [
    work(
      "unlike",
      60,
      ofScope(app, { status: "completed", result: { ...applied, promoted: 2 }, completed_at: after(60) }),
    ),
  ]);
  await ask(`${all}/bulk-jobs/job_seen_unlike`, 500);
  await ask(`${active}?status=completed`, 500);
  await onBoth(bench, "DELETE FROM catalog_source_observation_bulk_review_jobs WHERE job_id = 'job_seen_unlike'");
}

/** The reads beside an observation that ask a provider, which stay with the TypeScript API. */
export async function neighbours(bench: Bench) {
  const { compare, at } = bench;
  for (const [path, status] of [
    ["/integration-options", 401],
    ["/workbench-surfaces/evidence", 401],
  ] as const)
    await compare.same(`relayed: ${path}`, status, at(`/source-observations${path}`, "nobody"), { relayed: true });
}
