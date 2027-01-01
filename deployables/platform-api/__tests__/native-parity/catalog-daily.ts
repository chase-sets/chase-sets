import { createHash } from "node:crypto";
import { everyCaller, type Bench } from "./bench";
import type { CallerName } from "./callers";
import { words } from "./catalog-fixtures";
import { candidate, member, observation, observations, others, own, work } from "./catalog-observations";
import { admin, after, job, jobs, phase, queued, type Row } from "./catalog-overview";
import { card } from "./catalog-promotion-fixtures";
import { never, once, sameHost, well, withScrydex } from "./catalog-readiness";
import { inForce, page, surfaces, workbench } from "./catalog-workbench";
import type { Scrydex } from "./scrydex";

const daily = "/catalog/integrations";
const reviews = "catalog_source_observation_bulk_review_jobs";
const versions = "catalog_provider_integration_profile_versions";

type Unit = Readonly<{
  providerKey: string;
  unitKey: string;
  requirement: string;
  eligibility: string;
  needsCreditLimit: boolean;
  childExecutionScope: Row;
}>;
type Told = Readonly<{
  readModel: Readonly<{
    catalogSync: Readonly<{ scope: Row; preview: Readonly<{ units: readonly Unit[] }> }>;
    sourceObservationReview: Readonly<{ rows: readonly unknown[] }>;
    mergeCandidateReview: Readonly<{ rows: readonly unknown[] }>;
    promotionPreview: Readonly<{ currentFingerprint: string | null }>;
    promotionResult: Readonly<{ jobId: string }> | null;
  }>;
  readModelFailures: readonly string[];
  catalogSyncScope: Row | null;
}>;

const record = (name: string, kind: string, more: Row = {}): Row => ({
  scope_record_id: `csr_daily_${name}`,
  product_domain: "pokemon",
  scope_kind: kind,
  reference_type_key: kind,
  reference_record_id: `ref_daily_${name}`,
  reference_record_key: `daily-${name}`,
  name: `Daily ${name}`,
  language_editions: ["en", "ja"],
  lifecycle_status: "active",
  updated_at: after(1),
  ...more,
});
const line = { product_line_scope_record_id: "csr_daily_line" };
const records: readonly Row[] = [
  record("line", "product-line", { name: "Pok\u00e9mon", language_editions: [] }),
  record("series", "series", line),
  record("set", "set", { ...line, series_scope_record_id: "csr_daily_series" }),
  record("other_line", "product-line", { product_domain: "one-piece", name: "One Piece", language_editions: [] }),
  record("paid", "set", { product_domain: "one-piece", product_line_scope_record_id: "csr_daily_other_line" }),
  record("alone", "expansion", { language_editions: [" ja "], lifecycle_status: "draft", product_domain: "magic" }),
];
/** Of the set that was imported, so that a page that selects it lists them. */
const cards = [1, 2, 3, 4, 5, 6].map((n) =>
  observation(`daily_card_${n}`, 40 + n, {
    normalized: {
      kind: "card",
      name: `Card ${n}`,
      seriesId: "base",
      setId: "base1",
      setName: "Base Set",
      expansionId: "base1",
      expansionName: "Base Set",
      cardNumber: String(n),
      productLineId: "3",
      productLineName: "Pok\u00e9mon",
      languageCode: "en",
    },
  }),
);
/** One whose provider names the game and the set by their records, which is how a record's page asks. */
const ofRecord = observation("daily_of_record", 50, {
  normalized: {
    kind: "card",
    name: "Card 7",
    productLineId: "csr_daily_line",
    productLineName: "pokemon",
    expansionId: "csr_daily_set",
    expansionName: "Daily set",
    languageCode: "en",
  },
});
/** What the page needs of a candidate to tell it: what it is, and which observation says so. */
const proven = (n: number, setName = "Daily set"): Row => ({
  proposed_catalog_item_facts_json: { name: `Card ${n}`, setName, productLineName: "Pok\u00e9mon" },
  identity_json: {
    scopeRecordId: "csr_daily_set",
    collectorNumber: String(n),
    languageCode: "en",
    productForm: null,
    variantKey: null,
    barcode: null,
  },
  field_provenance_json: [
    {
      fieldPath: "name",
      value: `Card ${n}`,
      providerKey: "tcgdex",
      observationId: `obs_seen_daily_card_${n}`,
      sourceProfileVersion: "v1",
      confidence: "exact",
      evidence: { path: "name" },
    },
  ],
});
const candidates: readonly Row[] = [
  candidate("daily_ready", 1, {
    ...proven(1),
    scope_record_id: "csr_daily_set",
    matched_product_ids_json: ["prd_1"],
  }),
  candidate("daily_torn", 2, {
    ...proven(3),
    scope_record_id: "csr_daily_set",
    status: "has-conflicts",
    sync_run_ids_json: ["job_daily_sync"],
    conflicts_json: [{ code: "set", severity: "blocking", message: words, fieldPath: null, observationIds: [] }],
  }),
  candidate("daily_done", 3, {
    ...proven(4),
    status: "promoted",
    applied_catalog_item_id: "itm_daily",
    applied_mode: "create",
  }),
];
const members: readonly Row[] = [
  member("daily_ready", "daily_card_1", 41),
  member("daily_ready", "daily_card_2", 42),
  member("daily_torn", "daily_card_3", 43),
  member("daily_ready", "daily_of_record", 50),
  member("daily_torn", "daily_of_record", 50),
];

/** What a job of a promotion says it did, with a reason that gives something away. */
const did = (...outcomes: readonly Row[]) => ({
  requested: outcomes.length,
  promoted: outcomes.filter(({ status }) => status === "promoted").length,
  skipped: outcomes.filter(({ status }) => status === "skipped").length,
  failed: outcomes.filter(({ status }) => status === "failed").length,
  outcomes,
});
const ended = { status: "completed", completed_at: after(9) };
const promotions: readonly Row[] = [
  work("daily_done", 1, {
    ...ended,
    result: did(
      { observationId: "obs_seen_full", status: "promoted", catalogItemId: "itm_1", referenceRecordId: "ref_1" },
      { observationId: "obs_seen_changed", status: "promoted", catalogItemId: "itm_1", referenceRecordId: null },
      { observationId: "obs_seen_ready", status: "skipped", reason: "It is promoted." },
      { observationId: "obs_seen_linked", status: "failed", reason: `api_key=hidden-1 was refused, ${words}` },
      { observationId: "obs_seen_bare", status: "failed", reason: "x".repeat(300) },
    ),
  }),
  work("daily_uneven", 2, { ...ended, result: { requested: 4, promoted: 1, skipped: 0, failed: 0, outcomes: [] } }),
  work("daily_without", 3, { ...ended }),
  work("daily_failed", 4, { status: "failed", error_message: words, completed_at: after(9) }),
  work("daily_open", 5, { started_at: after(2) }),
  work("daily_reject", 6, { ...ended, job_kind: "reject", payload: { action: "reject", scope: {} } }),
  ...others.map(([whose, event_context], n) =>
    work(`daily_of_another_${whose}`, 10 + n, { ...ended, event_context, result: did() }),
  ),
];

/** What a page reads of a job is the last event of it. */
const said = promotions.map(({ job_id, status, payload, result = null, error_message = null }) => ({
  job_id,
  sequence: 3,
  event_name: "job",
  snapshot: {
    action: (payload as Row).action,
    status,
    progress: { completed: 4, total: 4 },
    result,
    errorMessage: error_message,
  },
  created_at: after(9),
}));

export const working = (bench: Bench, scrydex: Scrydex) => {
  const it = workbench(bench, scrydex);
  const { compare, at } = bench;
  const told = async (
    name: string,
    location: string,
    { status = 200, relayed = false, by = admin as CallerName } = {},
  ) => compare.same(name, status, at(page(location, "daily"), by), { relayed, told: sameHost });
  /** The page, where it is all there, with what `is` says of it. */
  const ask = async (name: string, location: string, is?: (told: Told) => string | null, failures = "") => {
    const { native } = await told(name, location);
    if (native.status !== 200) return null;
    const own = native.json<Told>();
    const failed = own.readModelFailures.join();
    compare.note(name, failed === failures ? null : `is told without ${failed || "nothing"}`);
    compare.note(name, is?.(own) ?? null);
    return own;
  };
  const without = async (table: string, run: () => Promise<unknown>) => {
    await it.both(`ALTER TABLE ${table} RENAME TO is_gone`);
    try {
      await run();
    } finally {
      await it.both(`ALTER TABLE is_gone RENAME TO ${table}`);
    }
  };
  return { ...it, told, ask, without };
};
type Working = ReturnType<typeof working>;

/** Records, what was imported and what is made of it, the same on both sides. */
export async function store({ databases }: Bench, { add, both, scope }: Working) {
  // The phases before this one leave scopes and imports of their own, one of which no page can be told with. One
  // phase of this file leaves the rest to the next.
  const { rows } = await databases
    .on("typescript", "catalog")
    .query("SELECT 1 FROM catalog_scope_records WHERE scope_record_id = $1", [records[0]!.scope_record_id]);
  if (rows.length > 0) return;
  for (const table of ["integration_scope_summaries", "candidate_observations", "candidates"])
    await both(`DELETE FROM catalog_${table.startsWith("cand") ? "merge" : "source_observation"}_${table}`);
  await both(`DELETE FROM ${jobs}`);
  await add("catalog_scope_records", records);
  await add("catalog_source_observations", [...observations, ...cards, ofRecord]);
  await add("catalog_merge_candidates", candidates);
  await add("catalog_merge_candidate_observations", members);
  await add(reviews, promotions);
  await add("catalog_source_observation_bulk_review_job_events", said);
  await scope({
    provider_key: "tcgdex",
    language_code: "en",
    expansion_id: "base1",
    expansion_name: "Base Set",
    series_id: "base",
    series_name: "Base",
  });
  await scope({
    provider_key: "tcgdex",
    language_code: "ja",
    expansion_id: "SV1a",
    expansion_name: "Triplet Beat",
    series_id: "SV",
    series_name: "Scarlet & Violet",
  });
}

const some =
  (what: string, of: (told: Told) => number, expected: (count: number) => boolean) =>
  (told: Told): string | null =>
    expected(of(told)) ? null : `tells ${of(told)} ${what}`;
const listed = (n: number) =>
  some(
    "observations",
    ({ readModel }) => readModel.sourceObservationReview.rows.length,
    (count) => count === n,
  );
const isAnyListed = some(
  "observations",
  ({ readModel }) => readModel.sourceObservationReview.rows.length,
  (count) => count > 0,
);
const joined = (n: number) =>
  some(
    "candidates",
    ({ readModel }) => readModel.mergeCandidateReview.rows.length,
    (count) => count === n,
  );

/** The daily page: whom it is told, of which selection, and with which lists. */
export const dailyPage = withScrydex(async (bench, scrydex) => {
  const it = working(bench, scrydex);
  const { start, asks, told, ask } = it;
  const { compare, at } = bench;
  scrydex.answer(well);
  await start();
  await store(bench, it);
  await everyCaller(bench, "catalog.view", [["GET", page(daily, "daily"), 200]], sameHost);
  asks("every caller", once);
  await compare.same("no location", 400, at(`${surfaces}/daily`, admin));
  for (const location of ["/elsewhere", "/catalog", "//elsewhere.example/catalog/"])
    await told(`the location ${location}`, location, { status: 400 });

  await ask("no selection", daily, listed(0));
  await ask("a provider", `${daily}?providerKey=tcgdex`);
  const base = `${daily}?providerKey=tcgdex&importScope=en:base:base1`;
  await ask("a provider's set", base, isAnyListed);
  await ask("two of them", `${base}&reviewLimit=2`, listed(2));
  await ask("the next two", `${base}&reviewLimit=2&reviewOffset=3`, listed(2));
  await ask("what no filter finds", `${daily}?providerKey=tcgdex&filter.search=nowhere`, listed(0));
  for (const query of [
    "providerKey=tcgdex&reviewLimit=1000&reviewOffset=1000",
    "providerKey=tcgdex&importScope=en:base1",
    "providerKey=tcgdex&filter.status=eligible",
    "providerKey=tcgdex&filter.status=promoted&importScope=en:base1",
    "providerKey=tcgdex&filter.status=has-conflicts",
    "providerKey=tcgdex&filter.search=booster%20box",
    "providerKey=tcgdex&importScope=ja:SV:SV1a",
    "providerKey=tcgdex&languageCode=en&productLineId=3&expansionId=base1&expansionName=Base%20Set",
    "providerKey=scryfall&languageCode=ja",
    "providerKey=nobody",
    "source=tcgdex&language=en&setId=base1",
    "source=nobody",
    "providerKey=tcgdex&selectedObservationIds=obs_seen_full,obs_seen_promoted,obs_nothing",
    "providerKey=tcgplayer&productId=42",
    "section=promotion&providerKey=tcgdex&importScope=en:base1",
    "productLineName=mtg&languageCode=en",
  ])
    await ask(query, `${daily}?${query}`);
  const { profile_version: version, ingestion_unit_key: unit } = await inForce(bench, "tcgdex");
  const of = new URLSearchParams({ providerKey: "tcgdex", unitKey: unit, importScope: "en:base1" });
  await ask("a unit", `${daily}?${of}`);
  await ask("a unit's version", `${daily}?${of}&profileVersion=${encodeURIComponent(version)}`);
  await ask("a version that is gone", `${daily}?${of}&profileVersion=gone`);

  // The page of a Scope Record: it says what is selected, whatever the address does.
  await ask("a set's page", "/catalog/scopes/csr_daily_set", joined(2));
  await ask("the page of a set with a run", "/catalog/scopes/csr_daily_set?jobId=job_daily_sync", joined(2));
  for (const place of [
    "csr_daily_line",
    "csr_daily_series",
    "csr_daily_series?languageCode=ja",
    "csr_daily_alone",
    "csr_daily_set?providerKey=tcgdex&expansionId=other&filter.setId=other",
    "csr_daily_set?importScope=en:csr_daily_set&providerKey=tcgdex",
    "csr_daily_set?importScope=en:base1&providerKey=tcgdex",
    "%63sr_daily_set/",
  ])
    await ask(`the page of ${place}`, `/catalog/scopes/${place}`);
  for (const place of ["csr_nothing", "CSR_daily_set", "%20csr_daily_set"])
    await told(`the page of ${place}`, `/catalog/scopes/${place}`, { status: 404 });
  await ask("the page of all records", "/catalog/scopes");
  await ask("a record that is named", `${daily}?scopeRecordId=csr_daily_set&productLineName=pokemon`, joined(2));

  // What came of a promotion is told to whom it belongs.
  const isOf = (id: string | null) => (page: Told) => {
    const own = page.readModel.promotionResult?.jobId ?? null;
    return own === id ? null : `tells the result of ${own}`;
  };
  const result = async (name: string, id: string | null) =>
    ask(`the result of ${name}`, `${daily}?providerKey=tcgdex&jobId=job_seen_${name}`, isOf(id));
  await result("daily_done", "job_seen_daily_done");
  for (const name of ["daily_open", "daily_reject", "nothing", ...others.map(([whose]) => `daily_of_another_${whose}`)])
    await result(name, null);
  for (const name of ["daily_failed", "daily_without"])
    await ask(`the result of ${name}`, `${daily}?providerKey=tcgdex&jobId=job_seen_${name}`);
  await ask("the candidates of a run", `${daily}?jobId=job_daily_sync`);
  await told("a result that does not add up", `${daily}?providerKey=tcgdex&jobId=job_seen_daily_uneven`, {
    status: 500,
  });
  asks("the addresses", never);

  // An address that asks for evidence is left to the TypeScript API, which makes a check of its own.
  await told("evidence", `${daily}?evidenceRef=scope%2Fcsr_daily_set`, { relayed: true });
  asks("the page with evidence", { typescript: 1, native: 0 });
});

/** What a promotion of the selection would do. Only who may promote is told. */
export const dailyPromotion = withScrydex(async (bench, scrydex) => {
  const it = working(bench, scrydex);
  const { start, add, ask, told } = it;
  scrydex.answer(well);
  await start();
  await store(bench, it);
  const fresh = ["1", "2", "3"].map((n) => card(`obs_daily_${n}`, n));
  await add("catalog_source_observations", fresh);
  const ids = fresh.map(({ observation_id }) => String(observation_id));
  const previewed =
    (is: boolean) =>
    ({ readModel }: Told) =>
      (readModel.promotionPreview.currentFingerprint !== null) === is ? null : `tells ${is ? "no" : "a"} preview`;
  const select = (selected: readonly string[], more = "") =>
    `${daily}?providerKey=tcgdex&promotionPreviewId=preview_1&selectedObservationIds=${selected.join()}${more}`;
  await ask("a promotion of some", select(ids), previewed(true));
  await ask("a promotion of some as drafts", select(ids, "&promoteAsDraft=true"), previewed(true));
  for (const [name, location] of [
    ["one", select([ids[0]!])],
    ["some that are gone", select([ids[0]!, "obs_nothing"])],
    ["some that are promoted", select([ids[0]!, "obs_seen_promoted"])],
    ["what cannot be promoted", select(["obs_seen_bare", "obs_seen_retained"])],
    ["a scope", `${daily}?providerKey=tcgdex&importScope=en:synthetic-promoted&promotionPreviewId=p`],
    ["a wider scope", `${daily}?providerKey=tcgdex&promotionPreviewId=p`],
    ["everything", `${daily}?promotionPreviewId=p`],
    ["what a filter finds", `${daily}?providerKey=tcgdex&filter.search=synthetic&promotionPreviewId=p`],
  ] as const)
    await ask(`a promotion of ${name}`, location);
  const reader = "platform admin's agent of the catalog only";
  const { native } = await told("a promotion, for who only reads", select(ids), { by: reader });
  bench.compare.note("a promotion, for who only reads", previewed(false)(native.json<Told>()));
});

/** What a sync of a set would ask each provider for. */
export const dailySync = withScrydex(async (bench, scrydex) => {
  const it = working(bench, scrydex);
  const { start, add, both, asks, ask, without } = it;
  const { compare, databases } = bench;
  scrydex.answer(well);
  await start();
  await store(bench, it);
  const activeUnits = async (games: readonly string[]) => {
    const { rows } = await databases.on("typescript", "catalog").query<{ provider_key: string; unit: string }>(
      `SELECT DISTINCT provider_key, ingestion_unit_key AS unit FROM ${versions}
        WHERE active AND split_part(ingestion_unit_key, ':', 2) = ANY($1) ORDER BY 1, 2`,
      [games],
    );
    return rows;
  };
  const rows = await activeUnits(["pokemon", "one-piece"]);
  // Scrydex, whose requests cost credits, says nothing of the first game.
  const isPaid = (unit: string) => unit.split(":")[1] === "one-piece";
  const mapping = ({ provider_key, unit }: (typeof rows)[number], n: number): Row => ({
    mapping_id: `psm_daily_${n}`,
    scope_record_id: isPaid(unit) ? "csr_daily_paid" : "csr_daily_set",
    provider_key,
    unit_key: unit,
    confidence: "exact",
    review_status: n % 2 ? "accepted" : "auto-accepted",
    policy_version: "provider-scope-mapping-v1",
    language_coordinates: { languageCode: "en" },
    proposed_at: after(n),
    updated_at: `2026-03-02T03:04:${String(10 + n)}.123456Z`,
    ...(provider_key === "tcgplayer"
      ? { product_line_id: isPaid(unit) ? "68" : "3", set_name: "Daily Set" }
      : { set_id: "base1", series_id: "base", set_name: "Base Set" }),
  });
  const set = "/catalog/scopes/csr_daily_set";
  const costly = "/catalog/scopes/csr_daily_paid";
  const paid = (told: Told | null) => {
    const units = told?.readModel.catalogSync.preview.units ?? [];
    return units.filter(({ providerKey, eligibility }) => providerKey === "scrydex" && eligibility === "eligible");
  };
  const limited = (is: boolean) => (told: Told) => {
    const own = paid(told);
    if (own.length === 0) return "plans nothing with Scrydex";
    return own.every(({ needsCreditLimit }) => needsCreditLimit === is) ? null : `limits ${is ? "too few" : "some"}`;
  };
  await ask("a set nobody mapped", set);
  await ask("a set that costs credits and nobody mapped", costly);
  await add("catalog_provider_scope_mappings", rows.map(mapping));
  await ask("a set that is mapped", set);
  const planned = await ask("a set that costs credits", costly, limited(true));
  const { catalogSyncScope: scope } = planned ?? {};
  compare.note("a set that costs credits", scope ? null : "has no scope to sync");
  await ask("its series", "/catalog/scopes/csr_daily_series");
  await ask("its game", "/catalog/scopes/csr_daily_line?languageCode=en");
  await ask("another language of it", `${set}?languageCode=ja`);
  await ask("one provider of it", `${costly}?providerKey=scrydex`);

  // Where the marketplace lists its set: once, and twice.
  const free = rows.filter(({ unit }) => !isPaid(unit));
  const names = (id: string, label: string, units = free, line = "3"): readonly Row[] =>
    units
      .filter(({ provider_key }) => provider_key === "tcgplayer")
      .map(({ unit }) => ({
        provider_key: "tcgplayer",
        unit_key: unit,
        scope_kind: "set",
        source_query_kind: "set-names",
        language_code: "en",
        external_id: id,
        label,
        parents: [line],
        metadata: { productLineId: line, setNameId: `9${id.length}`, active: true, grantId: "g", cleanSetName: id },
        observation_hash: "h",
        scan_id: "s",
        scanned_at: after(1),
      }));
  await add("catalog_provider_scope_observations", names("Daily Set", "DS: Daily Set"));
  // The mapping of the sealed products is an English one, and the page names no form that would keep them out.
  const sealed = "tcgplayer:pokemon:sealed-product:source-observation-import";
  const hasSealed = (is: boolean) => (told: Told) => {
    const { scope, preview } = told.readModel.catalogSync;
    if (scope.productForm) return `names the form ${String(scope.productForm)}`;
    return preview.units.some((unit) => unit.unitKey === sealed) === is ? null : `has ${is ? "no" : "the"} sealed unit`;
  };
  await ask("a set the marketplace lists", set, hasSealed(true));
  await ask("another language of a set the marketplace lists", `${set}?languageCode=ja`, hasSealed(false));
  await add("catalog_provider_scope_observations", names("Another", "Daily Set"));
  await ask("a set the marketplace lists twice", set);

  // A unit whose requests are paid for may be selected once an import of it was settled.
  const imported = job("settled", 1, {}, { action: "import" });
  await add(jobs, [imported, job("goes_on", 2, { ...queued, ...phase("queued") })]);
  const keyed = (productForm: string | null, languageCode: string | null) => {
    const text = JSON.stringify({
      languageCode,
      productDomain: "one-piece",
      productForm,
      reference: "csr_daily_paid",
      referenceKind: (scope?.reference as Row | undefined)?.kind,
    });
    return createHash("sha256").update(text).digest("hex");
  };
  const settled = paid(planned).map(({ unitKey, childExecutionScope }) => ({
    scope_key: keyed(unitKey.split(":")[2] ?? null, "en"),
    provider_key: "scrydex",
    unit_key: unitKey,
    product_domain: "one-piece",
    display_name: "Scrydex",
    role: "primary",
    requirement: "required",
    child_execution_scope: childExecutionScope,
    state: "settled",
    last_job_id: imported.job_id,
    updated_at: after(4),
  }));
  await add("catalog_scope_sync_state", settled);
  await ask("a set that was imported", costly, limited(false));
  await both("UPDATE catalog_scope_sync_state SET state = 'stale'");
  await ask("a set that is to be imported again", costly, limited(true));
  await both("UPDATE catalog_scope_sync_state SET state = 'settled', child_execution_scope = '{}'");
  await ask("a set that was imported another way", costly, limited(true));

  // Without the limits no unit is offered that spends credits, and without the mappings there is no plan.
  await without("catalog_scope_sync_state", () => ask("without the limits", costly, limited(true)));
  await without("catalog_provider_scope_mappings", () => ask("without the mappings", costly));
  // For each unit of Scrydex in a plan, and a set has three, the TypeScript also asks what is left of the account.
  asks("the plans", { typescript: 19, native: 1 });

  // The page of a set of a game whose cards the extension reads has the unit for that too, once the marketplace lists
  // the set that the mapping names.
  const ofDuels = { product_domain: "yugioh" };
  await add("catalog_scope_records", [
    record("duels_line", "product-line", { ...ofDuels, name: "Yu-Gi-Oh!", language_editions: [] }),
    record("duels", "set", { ...ofDuels, product_line_scope_record_id: "csr_daily_duels_line" }),
  ]);
  const duels = await activeUnits(["yugioh"]);
  await add(
    "catalog_provider_scope_mappings",
    duels.map((row, n) => ({
      ...mapping(row, 20 + n),
      scope_record_id: "csr_daily_duels",
      ...(row.provider_key === "tcgplayer"
        ? { product_line_id: "2" }
        : { set_id: "LOB", series_id: null, set_name: "LOB" }),
    })),
  );
  const unitOf = (game: string) => `tcgplayer:${game}:single-card:source-observation-import`;
  const unitKey = unitOf("yugioh");
  const offeredBy = (unitKey: string, form: string | null, is: boolean) => (told: Told) => {
    const { scope, preview } = told.readModel.catalogSync;
    if ((scope.productForm ?? null) !== form) return `names the form ${String(scope.productForm)}`;
    const own = preview.units.find((unit) => unit.unitKey === unitKey);
    if (!is) return own ? "has the unit for the cards" : null;
    const how = own && `${own.requirement} and ${own.eligibility}`;
    return how === "optional and eligible" ? null : `has the unit for the cards: ${how ?? "no"}`;
  };
  const offered = (is: boolean) => offeredBy(unitKey, "single-card", is);
  const saysLine = (line: string | null) =>
    both("UPDATE catalog_provider_scope_mappings SET product_line_id = $1 WHERE unit_key = $2", [line, unitKey]);
  // The provider in the address has units that the page selects by itself.
  const place = "/catalog/scopes/csr_daily_duels?providerKey=ygoprodeck";
  await ask("a set whose cards nobody can ask for", place, offered(false));
  await add("catalog_provider_scope_observations", names("Daily Set", "DD: Daily Set", duels, "2"));
  await ask("a set whose cards can be asked for", place, offered(true));
  await ask("the cards of another language", `${place}&languageCode=ja`, offered(false));
  await saysLine(null);
  await ask("the cards by a mapping without a game", place, offered(true));
  await saysLine("3");
  await ask("the cards by a mapping of another game", place, offered(false));
  asks("the plans with the cards", never);

  // A set whose import units are of two forms has that unit too, as its page names no form.
  const twoForms = `${costly}?providerKey=scrydex`;
  const beside = (is: boolean) => offeredBy(unitOf("one-piece"), null, is);
  await ask("a set of two forms whose cards nobody can ask for", twoForms, beside(false));
  const paidFor = rows.filter(({ unit }) => isPaid(unit));
  await add("catalog_provider_scope_observations", names("Daily Set", "OP: Daily Set", paidFor, "68"));
  await ask("a set of two forms whose cards can be asked for", twoForms, beside(true));
  await ask("the cards of two forms in another language", `${twoForms}&languageCode=ja`, beside(false));
  await ask("all providers of a set of two forms", costly);
  asks("the plans of two forms", { typescript: 9, native: 0 });
});

/** Lists that cannot be read, and one that is not all there is. */
export const dailyWithout = withScrydex(async (bench, scrydex) => {
  const it = working(bench, scrydex);
  const { start, add, both, ask, told, without } = it;
  scrydex.answer(well);
  await start();
  await store(bench, it);
  const place = `${daily}?providerKey=tcgdex&importScope=en:base:base1&jobId=job_seen_daily_done`;
  const set = "/catalog/scopes/csr_daily_set?providerKey=tcgdex";
  await without("catalog_merge_candidate_observations", () =>
    ask("without the candidates", set, joined(0), "merge-candidate-review"),
  );
  await without("catalog_source_observation_integration_scope_summaries", () =>
    ask("without the scopes", place, isAnyListed, "integration-scopes"),
  );
  await without(jobs, () => ask("without the jobs", place, isAnyListed, "control-plane-overview"));
  await without(reviews, () =>
    ask("without the promotions", place, ({ readModel }) => (readModel.promotionResult ? "has a result" : null)),
  );
  const missing = "control-plane-overview,provider-profiles,source-observation-review,merge-candidate-review";
  await without("catalog_source_observations", () => ask("without the observations", place, listed(0), missing));
  await without(versions, () => told("without the versions", place));
  await without("catalog_scope_records", () => told("without the records", set, { status: 500 }));
  await add("catalog_source_observations", [
    observation("daily_odd", 90, { normalized: { kind: "card", name: "An odd one", imageUrls: "none" } }),
  ]);
  await ask("with all of it", place, isAnyListed);
  await add("catalog_merge_candidates", [
    candidate("daily_bare", 9, { ...proven(4, "Base Set"), field_provenance_json: [] }),
  ]);
  await add("catalog_merge_candidate_observations", [member("daily_bare", "daily_card_4", 44)]);
  await ask("a candidate that no observation speaks for", place, joined(0), "merge-candidate-review");
  await add(jobs, [job("half", 500, { event_context: own }, { profileSnapshot: { providerKey: "tcgdex" } })]);
  await told("a job with half a profile", daily, { relayed: true });
  await both(`DELETE FROM ${jobs} WHERE job_id = 'job_overview_half'`);
});
