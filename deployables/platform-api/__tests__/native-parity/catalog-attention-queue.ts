import { everyCaller, type Bench } from "./bench";
import { others } from "./catalog-observations";
import { words } from "./catalog-fixtures";
import { admin, after, job, jobs, overview, phase, queued, type Row } from "./catalog-overview";
import { well, withScrydex } from "./catalog-readiness";
import * as fresh from "./freshness";
import type { Reply, Scrydex } from "./scrydex";

const path = "/attention-queue";
const kinds = [
  "unmapped-scope",
  "merge-conflict",
  "provider-health",
  "import-job",
  "alias-candidate",
  "stale-scope-sync",
  "missing-required-field",
] as const;
type Kind = (typeof kinds)[number];

const refused: Reply = { status: 401, text: "{}" };
const later = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

const scope = (name: string, n: number, more: Row = {}): Row => ({
  scope_record_id: `csr_queue_${name}`,
  product_domain: "pokemon",
  scope_kind: "set",
  reference_type_key: "set",
  reference_record_id: `ref_queue_${name}`,
  reference_record_key: `queue-${name}`,
  name: `Queue ${name}`,
  language_editions: ["en"],
  lifecycle_status: "active",
  updated_at: after(n),
  ...more,
});
const scopes: readonly Row[] = [
  scope("old", 2),
  scope("older", 1, { name: words, product_domain: "one-piece", scope_kind: "series" }),
  scope("same_B", 3),
  scope("same_a", 3),
  scope("needs an /escape", 4, { updated_at: "2026-03-02T03:04:05.678901Z" }),
  scope("draft", 0, { lifecycle_status: "draft" }),
  scope("read", 0, { updated_at: later(-13) }),
  scope("put_aside", 0),
];

const mapping = (name: string, n: number, more: Row = {}): Row => ({
  mapping_id: `psm_queue_${name}`,
  scope_record_id: "csr_queue_old",
  provider_key: "tcgdex",
  unit_key: `unit-${name}`,
  confidence: "candidate",
  review_status: "proposed",
  policy_version: "provider-scope-mapping-v1",
  proposed_at: after(n),
  updated_at: after(n),
  ...more,
});
const mappings: readonly Row[] = [
  mapping("named", 3, { set_name: words, set_id: "base1" }),
  mapping("by_id", 2, { set_id: "base1" }),
  mapping("bare", 1),
  mapping("empty", 1, { set_name: "", scope_record_id: "" }),
  mapping("decided", 0, { review_status: "accepted" }),
  mapping("put_aside", 0),
  mapping("back_again", 5),
];

const candidate = (name: string, n: number, more: Row = {}): Row => ({
  candidate_id: `cmc_queue_${name}`,
  scope_record_id: "csr_queue_old",
  identity_fingerprint: `identity-${name}`,
  status: "has-conflicts",
  identity_json: {},
  promotion_intent: "create-catalog-item",
  created_at: after(n),
  updated_at: after(n + 1),
  ...more,
});
const severities = (...all: readonly string[]) => all.map((severity) => ({ severity }));
const candidates: readonly Row[] = [
  candidate("blocked", 9, { conflicts_json: severities("blocking", "warning", "blocking"), status_reason: words }),
  candidate("no_list", 8, { conflicts_json: {} }),
  candidate("left", 1, { status: "stale", stale_at: after(20) }),
  candidate("left_at_no_time", 2, { status: "stale" }),
  candidate("left_empty", 0, { status: "stale", stale_at: after(0) }),
  candidate("ready", 0, { status: "ready" }),
  candidate("put_aside", 0),
  candidate("put_aside_later", 0, { status: "stale" }),
];
const member = (name: string, n: number): Row => ({
  candidate_id: `cmc_queue_${name}`,
  observation_id: `obs_queue_${name}_${n}`,
  provider_key: "tcgdex",
  external_key: `${name}-${n}`,
  source_record_hash: "hash",
  source_profile_key: "tcgdex-cards",
  source_profile_version: "v1",
  source_mapping_fingerprint: "fingerprint",
  observed_at: after(n),
  added_at: after(n),
});
const members = [
  member("blocked", 1),
  member("blocked", 2),
  member("left", 1),
  member("left_at_no_time", 1),
  member("put_aside_later", 1),
];

const alias = (name: string, n: number, more: Row = {}): Row => ({
  alias_hash: `hash-${name}`,
  target_kind: "catalog-item",
  target_id: `itm_queue_${name}`,
  target_key: `item:${name}`,
  alias_text: `Alias ${name}`,
  normalized_alias_text: `alias ${name}`,
  alias_language_code: "en",
  alias_type: "official",
  confidence: "high",
  provider_key: "tcgdex",
  source_category: "provider",
  source_profile_key: "tcgdex-cards",
  source_profile_version: "v1",
  mapping_fingerprint: "fingerprint",
  first_observed_at: after(n),
  updated_at: after(n),
  ...more,
});
const aliases: readonly Row[] = [
  alias("one", 2, { alias_text: words }),
  alias("of_a_set", 1, { target_kind: "reference-record" }),
  alias("of_nothing", 0, { target_id: null }),
  // It is counted, and not told.
  alias("of_no_name", 0, { target_id: "" }),
  alias("decided", 0),
  alias("put_aside", 0),
];
const decided: Row = {
  alias_hash: "hash-decided",
  catalog_item_id: "itm_queue_decided",
  target_field: "title",
  alias_text: "Alias decided",
  normalized_alias_text: "alias decided",
  alias_language_code: "en",
  alias_type: "official",
  confidence: "high",
  review_status: "accepted",
  provider_key: "tcgdex",
  source_category: "provider",
  source_profile_key: "tcgdex-cards",
  source_profile_version: "v1",
  mapping_fingerprint: "fingerprint",
  policy_version: "v1",
};

const field = (name: string, more: Row = {}): Row => ({
  field_id: `fld_queue_${name}`,
  key: `queue-${name}`,
  name: `Queue ${name}`,
  ...more,
});
const required = (name: string) => ({ fieldId: `fld_queue_${name}`, required: true });
const blueprint = (name: string, ...rules: readonly unknown[]): Row => ({
  blueprint_id: `blp_queue_${name}`,
  key: `queue-${name}`,
  name: `Blueprint ${name}`,
  status: "active",
  field_rules: rules,
});
const blueprints: readonly Row[] = [
  blueprint(
    "card",
    required("artist"),
    required("rarity"),
    required("artist"),
    required("gone"),
    { fieldId: "fld_queue_free", required: false },
    { fieldId: "", required: true },
    { required: true },
  ),
  { ...blueprint("resting", required("artist")), status: "draft" },
  { ...blueprint("no_rules"), field_rules: {} },
];
const records: readonly Row[] = [
  { reference_record_id: "rec_queue_base", type_key: "set", key: "queue-base", name: " Base & Set + é " },
  { reference_record_id: "rec_queue_blank", type_key: "set", key: "queue-blank", name: "  " },
];
const has = (name: string, value: unknown = "x") => ({ fieldId: `fld_queue_${name}`, value });
const inSet = (id: string, value: Row) => ({ fieldId: id, value });
const base = inSet("fld_seed_set", { referenceId: "rec_queue_base" });

type Draft = Readonly<{ name: string; values: unknown; item?: Row; page?: Row; from?: "product" | "item" | null }>;
const drafts: readonly Draft[] = [
  { name: "one", values: [base, has("rarity"), has("gone")], page: { title: "One of the BASE & set + É" } },
  { name: "two", values: [base], page: { subtitle: "base & set + é" } },
  { name: "not_found", values: [base, has("artist"), has("rarity")], page: { title: "Nothing" } },
  {
    name: "by_expansion",
    values: [inSet("fld_seed_expansion", { reference_record_id: "rec_queue_base" }), has("artist"), has("gone")],
    page: { title: "Base & Set + é" },
    from: "item",
  },
  {
    name: "set_before_expansion",
    values: [
      inSet("fld_seed_expansion", { referenceId: "rec_queue_base" }),
      inSet("fld_seed_set", { referenceId: "no" }),
    ],
  },
  { name: "blank_set", values: [inSet("fld_seed_set", { referenceId: "rec_queue_blank" }), has("rarity")] },
  { name: "no_list", values: {} },
  { name: "whole", values: [has("artist"), has("rarity"), has("gone")] },
  { name: "of_nobody", values: [], from: null },
  { name: "resting", values: [], item: { blueprint_id: "blp_queue_resting" } },
  { name: "no_rules", values: [], item: { blueprint_id: "blp_queue_no_rules" } },
  { name: "no_blueprint", values: [], item: { blueprint_id: null } },
  { name: "sold", values: [], item: { status: "active" } },
  { name: "listed_as_sold", values: [], page: { status: "active" } },
];

const aside = (item_key: string, kind: Kind, more: Row = {}): Row => ({
  item_key: `${kind}:${item_key}`,
  kind,
  disposition: "dismissed",
  reason: "said so",
  actor: "usr_1",
  updated_at: after(0),
  ...more,
});
const until = (deferred_until: string) => ({ disposition: "deferred", deferred_until });

type Queue = Readonly<{
  counts: Readonly<{ byKind: Readonly<Record<Kind, number>> }>;
  coverage: Readonly<Record<Kind, Readonly<{ totalKind: string }>>>;
  items: readonly Readonly<{ kind: Kind; itemKey: string }>[];
}>;

const queue = (bench: Bench, scrydex: Scrydex) => {
  const it = overview(bench, scrydex);
  const ask = async (name: string, query = "", status = 200, relayed = false) => {
    const { native } = await bench.compare.same(name, status, bench.at(`${path}${query}`, admin), { relayed });
    return native;
  };
  /** Everything that waits, and what does not. */
  const fill = async () => {
    await it.add("catalog_scope_records", scopes);
    await it.add("catalog_provider_scope_mappings", mappings);
    await it.add("catalog_merge_candidates", candidates);
    await it.add("catalog_merge_candidate_observations", members);
    await it.add("catalog_source_observation_alias_candidates", aliases);
    await it.add("catalog_item_aliases", [decided]);
    await it.add("catalog_fields", [field("artist"), field("rarity", { name: "  " }), field("free")]);
    await it.add("catalog_blueprints", blueprints);
    await it.add("catalog_reference_records", records);
    for (const [n, { name, values, item, page, from = "product" }] of drafts.entries()) {
      const catalog_item_id = `itm_queue_${name}`;
      const updated_at = after(drafts.length - n);
      const common = { catalog_item_id, status: "draft", blueprint_id: "blp_queue_card", updated_at };
      await it.add("catalog_items", [{ ...common, field_values: JSON.stringify(values), ...item }]);
      await it.add("catalog_admin_catalog_item_list_pages", [
        { catalog_item_id, status: "draft", title: name, updated_at, ...page },
      ]);
      if (from !== null)
        await it.add(`catalog_external_${from === "item" ? "catalog_item" : "product"}_references`, [
          { provider_key: "tcgdex", external_key: `queue-${name}`, catalog_item_id },
        ]);
    }
    const open = { ...queued, ...phase("queued") };
    const left = { status: "running", completed_at: null, ...phase("processing") };
    await it.add(jobs, [
      job("queue_open", 1, open),
      job("queue_left", 2, left),
      job("queue_left_before", 1, left),
      job("queue_left /aside", 1, left),
      job("queue_of_no_unit", 3, left, { profileSnapshot: null, scope: { provider: "scrydex", setName: words } }),
      job("queue_done", 4),
      ...others.map(([name, event_context], n) => job(`queue_of_another_${name}`, 10 + n, { ...left, event_context })),
    ]);
    await it.add("catalog_attention_dismissals", [
      aside("psm_queue_put_aside", "unmapped-scope"),
      aside("psm_queue_back_again", "unmapped-scope", until(later(-1))),
      aside("cmc_queue_put_aside", "merge-conflict"),
      aside("cmc_queue_put_aside_later", "merge-conflict", until(later(1))),
      aside("hash-put_aside", "alias-candidate"),
      aside("csr_queue_put_aside", "stale-scope-sync"),
      aside("job_overview_queue_left /aside", "import-job"),
      aside("blp_queue_card:no-set:fld_queue_artist", "missing-required-field", until(later(1))),
    ]);
  };
  return { ...it, ask, fill };
};

/** Every caller, what may be asked for, and what waits in each of the seven places. */
export const listed = withScrydex(async (bench, scrydex) => {
  const { start, fill, ask } = queue(bench, scrydex);
  scrydex.answer(refused);
  await start();
  await ask("the queue of a new Catalog");
  await fill();
  await everyCaller(bench, "catalog.view", [["GET", path, 200]]);
  const all = (await ask("everything")).json<Queue>();
  for (const kind of kinds)
    bench.compare.note(`everything, ${kind}`, all.counts.byKind[kind] > 0 ? null : "is not among what waits");
  const told = all.items.map(({ itemKey }) => itemKey).join("\n");
  bench.compare.note(
    "everything",
    /put_aside|\/aside|of_another|decided|draft$/mu.test(told) ? "tells too much" : null,
  );
  for (const kind of kinds)
    for (const query of [`?kind=${kind}`, `?kind=${kind}&limit=1`, `?kind=${kind}&limit=2&offset=1`])
      await ask(query, query);
  for (const query of [
    "?limit=1",
    "?limit=1&offset=1",
    "?offset=1000",
    "?limit=0",
    "?limit=-1&offset=-1",
    "?limit=201",
    "?limit=2.9&offset=0.9",
    "?limit=0x2&offset=1e0",
    "?limit=ten&offset=ten",
    "?limit=Infinity&offset=-Infinity",
    "?limit=%20&offset=",
    "?offset=1e99",
    "?limit=1&limit=2",
    "?%6cimit=1&limit=2",
    "?kind=",
    "?kind=%20%20",
    "?kind=%20import-job%20",
  ])
    await ask(query, query);
  for (const query of ["?kind=other", "?kind=Import-job", "?kind=other&kind=import-job"]) await ask(query, query, 400);
});

/** What is not all there is, and what only the TypeScript API tells as it is stored. */
export const oddly = withScrydex(async (bench, scrydex) => {
  const { start, add, both, ask } = queue(bench, scrydex);
  scrydex.answer(well);
  await start();
  const left = { status: "running", completed_at: null, ...phase("processing") };
  await add(
    jobs,
    Array.from({ length: 52 }, (_, n) => job(`queue_more_${n}`, n, left)),
  );
  const { coverage } = (await ask("more jobs than are read")).json<Queue>();
  const { totalKind } = coverage["import-job"];
  bench.compare.note("more jobs than are read", totalKind === "lower-bound" ? null : `are ${totalKind}`);
  await ask("the last of them", "?kind=import-job&offset=45");
  await both(`DELETE FROM ${jobs}`);
  await add(jobs, [job("queue_half", 1, left, { profileSnapshot: { providerKey: "tcgdex" } })]);
  await ask("a job with half a profile", "", 200, true);
  await both(`DELETE FROM ${jobs}`);
  await ask("no job at all");
  const inForce = "provider_key = 'tcgdex' AND lifecycle = 'active'";
  await both(`UPDATE catalog_provider_integration_profile_versions SET active = false WHERE ${inForce}`);
  await ask("no version of TCGdex in force", "", 500);
  await both(`UPDATE catalog_provider_integration_profile_versions SET active = true WHERE ${inForce}`);
});

/** A read that names a change waits for every projection of the Catalog. */
export const readAfter = withScrydex(async (bench, scrydex) => {
  const { start } = queue(bench, scrydex);
  const { compare, databases } = bench;
  scrydex.answer(well);
  await start();
  await bench.sync();
  const { rows } = await databases.on("typescript", "catalog").query<{ name: string; version: number; last: string }>(
    `SELECT projection_name AS name, subscription_version::int AS version,
        (SELECT max(global_position)::text FROM event_store_events) AS last
      FROM event_subscription_checkpoints WHERE source_context_name = 'catalog' ORDER BY projection_name`,
  );
  compare.note("the projections of the Catalog", rows.length >= 20 ? null : `are ${rows.length}`);
  const position = Number(rows[0]?.last);
  const read = () => fresh.after(bench, path, { catalog: position }, admin);
  await compare.same("the queue when none is behind", 200, read());
  for (const { name, version } of rows) {
    await fresh.applied(bench, "catalog", "catalog", position - 1, [[name, version]]);
    await compare.same(`the queue when ${name} is behind`, 503, read());
    await fresh.applied(bench, "catalog", "catalog", position, [[name, version]]);
  }
});
