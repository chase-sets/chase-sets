import { seedCatalogProviderIntegrationProfileVersions } from "@chase-sets/catalog/server";
import { everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { words } from "./catalog-fixtures";
import { sides } from "./databases";

type Row = Readonly<Record<string, unknown>>;

const admin = "platform admin";
const profiles = "catalog_provider_integration_profile_versions";
const time = (n: number) => new Date(Date.UTC(2026, 3, 2, 3, 4, 5, 678) + n * 60_000).toISOString();

const set = (name: string, domain: string, kind: string, more: Row = {}): Row => ({
  scope_record_id: `csr_covered_${name}`,
  product_domain: domain,
  scope_kind: kind,
  reference_type_key: kind,
  reference_record_id: `ref_covered_${name}`,
  reference_record_key: `covered-${name}`,
  name: `Covered ${name}`,
  language_editions: ["en"],
  lifecycle_status: "active",
  updated_at: time(0),
  ...more,
});
const games = ["pokemon", "magic", "yugioh", "one-piece", "lorcana"];
const kinds = ["product-line", "series", "expansion", "set"];
const sets: readonly Row[] = [
  set("full", "pokemon", "set", { release_date: "1999-01-09", official_set_code: "BS1", name: words }),
  set("declined", "pokemon", "set", { release_date: "infinity", lifecycle_status: "draft" }),
  set("other", "pokemon", "set"),
  ...games.flatMap((game) => kinds.map((kind) => set(`${game}_${kind}`, game, kind))),
];

const mapping = (n: number, provider: string, unit: string, status: string, more: Row = {}): Row => ({
  mapping_id: `psm_covered_${String(n).padStart(2, "0")}`,
  scope_record_id: "csr_covered_full",
  provider_key: provider,
  unit_key: unit,
  confidence: "exact",
  review_status: status,
  policy_version: "provider-scope-mapping-v1",
  proposed_at: time(n),
  updated_at: time(n),
  ...more,
});
const language = { languageCode: "ja", providerLanguageCode: " ", providerLocale: "ja-JP", providerLanguageId: 7 };
const mappings: readonly Row[] = [
  // The first accepted one by unit is told, before a newer one that waits and one that sorts before it.
  mapping(1, "tcgdex", "a", "proposed", { confidence: "high", set_id: "waits" }),
  mapping(2, "tcgdex", "b", "accepted", {
    set_id: "base1",
    set_name: "Base",
    language_coordinates: language,
    provenance: { source: "matcher", sourceId: " ", mappingFingerprint: "f" },
    evidence: { score: 1.5, note: words },
    last_actor: "usr_somebody",
    last_reason: words,
    reviewed_at: time(20),
  }),
  mapping(3, "tcgdex", "B", "auto-accepted", { set_id: "base1", series_id: "base" }),
  mapping(4, "tcgdex", "c", "accepted", { set_name: "Base Set", product_line_id: "3" }),
  // Those of one provider that nobody accepted.
  mapping(5, "waiting", "b", "proposed", {
    confidence: "candidate",
    language_coordinates: '"text"',
    provenance: '"x"',
  }),
  mapping(6, "waiting", "a", "rejected", { evidence: [1] }),
  mapping(7, "asked", "a", "proposed"),
  mapping(8, "gone", "a", "revoked"),
  mapping(9, "Asked", "a", "accepted", { set_id: "nothing" }),
  mapping(10, "\u00e9tude", "a", "accepted", { set_id: "read" }),
  mapping(11, "none", "a", "accepted", { disposition: "no-equivalent", disposition_reason: words }),
  mapping(12, "tcgdex", "a", "accepted", { scope_record_id: "csr_covered_other", set_id: "elsewhere" }),
];

const candidate = (n: number, more: Row = {}): Row => ({
  candidate_id: `cmc_covered_${n}`,
  scope_record_id: "csr_covered_full",
  identity_fingerprint: `covered-${n}`,
  status: "ready",
  identity_json: { productForm: "single" },
  promotion_intent: "create-catalog-item",
  ...more,
});
const member = (n: number, provider: string, observation: string): Row => ({
  candidate_id: `cmc_covered_${n}`,
  observation_id: `obs_covered_${observation}`,
  provider_key: provider,
  external_key: observation,
  source_record_hash: "h",
  source_profile_key: "p",
  source_profile_version: "v1",
  source_mapping_fingerprint: "f",
  observed_at: time(1),
  added_at: time(1),
});
const summary = (provider: string, expansion: string, total: number, promoted: number, more: Row = {}): Row => ({
  provider_key: provider,
  language_code: "en",
  product_line_id: "",
  product_line_name: "",
  series_id: "",
  series_name: "",
  expansion_id: expansion,
  expansion_name: "",
  total_observations: total,
  observed_observations: 0,
  changed_observations: 0,
  promoted_observations: promoted,
  rejected_observations: 0,
  first_observed_at: time(1),
  latest_observed_at: time(1),
  updated_at: time(1),
  ...more,
});

/** What each provider has of a set, whether or not anybody said what it calls the set. */
export async function covered(bench: Bench) {
  const { compare, databases, at } = bench;
  const onBoth = async (sql: string, values: readonly unknown[] = []) => {
    for (const side of sides) await databases.on(side, "catalog").query(sql, [...values]);
  };
  const addTo = async (table: string, rows: readonly Row[]) => {
    for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), table, row);
  };
  const about = (name: string) => `/provider-scope-mappings/coverage/csr_covered_${name}`;
  type Provider = Readonly<{
    providerKey: string;
    unitKey: string | null;
    state: string;
    mapping: unknown;
    mappings: readonly Readonly<{ unitKey: string }>[];
    unitsWithoutMapping: readonly string[];
    syncedObservations: number;
    promotedObservations: number;
  }>;
  const ask = async (called: string, name: string) => {
    const { native } = await compare.same(`${called}: ${name}`, 200, at(about(name), admin));
    return native.status === 200 ? native.json<{ providers: readonly Provider[] }>().providers : [];
  };

  await onBoth(`TRUNCATE ${profiles} CASCADE`);
  await addTo("catalog_scope_records", sets);
  await everyCaller(bench, "catalog.view", [
    ["GET", about("full"), 200],
    ["GET", about("missing"), 404],
  ]);
  for (const path of ["%20", "a%20b", "%22"])
    await compare.same(`a set called ${path}`, 404, at(`/provider-scope-mappings/coverage/${path}`, admin));
  const padded = about("full").replace("csr", "%20csr");
  await compare.same("a set with blanks around it", 200, at(`${padded}%20`, admin));
  await compare.same("a set with a line end after it", 200, at(`${padded}%0A`, admin), { relayed: true });
  compare.note("nobody", (await ask("without profiles", "full")).length === 0 ? null : "is told");

  await addTo("catalog_provider_scope_mappings", mappings);
  const named = (await ask("with names", "full")).find((one) => one.providerKey === "tcgdex");
  const units = named?.mappings.map((one) => one.unitKey).join(" ");
  compare.note("every unit that has a name", units === "a b B c" ? null : `is ${units}`);
  await addTo("catalog_merge_candidates", [
    candidate(1, { status: "promoted", applied_catalog_item_id: "cat_covered" }),
    candidate(2),
    candidate(3, { scope_record_id: "csr_covered_other" }),
  ]);
  await addTo("catalog_merge_candidate_observations", [
    member(1, "tcgdex", "1"),
    member(1, "tcgdex", "2"),
    // One that two cards hold counts once.
    member(2, "tcgdex", "2"),
    member(2, "tcgdex", "3"),
    member(2, "waiting", "4"),
    member(3, "\u00e9tude", "5"),
  ]);
  const far = async (called: string, wanted: Readonly<Record<string, string>>) => {
    for (const { providerKey, state, syncedObservations, promotedObservations } of await ask(called, "full"))
      if (wanted[providerKey] !== undefined) {
        const told = `${state} ${syncedObservations} ${promotedObservations}`;
        compare.note(`${called}: ${providerKey}`, told === wanted[providerKey] ? null : `is ${told}`);
      }
  };
  await far("with cards", { tcgdex: "settled 3 2", waiting: "not-offered 0 0", asked: "available 0 0" });
  await addTo("catalog_source_observation_integration_scope_summaries", [
    summary("tcgdex", "base1", 2, 1),
    summary("tcgdex", "base1", 2, 1, { language_code: "ja" }),
    summary("tcgdex", "base1", 4, 0, { series_id: "base" }),
    summary("tcgdex", "Base Set", 8, 1, { product_line_id: "3" }),
    summary("tcgdex", "Base Set", 100, 100),
    summary("tcgdex", "elsewhere", 100, 100),
    summary("\u00e9tude", "read", 5, 0),
    summary("waiting", "", 100, 100),
  ]);
  await far("with imports", { tcgdex: "settled 16 3", "\u00e9tude": "synced 5 0", Asked: "mapped 0 0" });

  for (const side of sides) await seedCatalogProviderIntegrationProfileVersions(databases.on(side, "catalog"));
  const everybody = await ask("with profiles", "declined");
  const unasked = everybody.filter((one) => one.mapping === null && one.unitKey !== null);
  compare.note("who was never asked", unasked.length > 0 ? null : "is not told");
  const isEach = unasked.every((one) => one.unitsWithoutMapping.includes(String(one.unitKey)));
  compare.note("the units without a name", isEach ? null : "are not all told");
  const serving: Provider[] = [];
  for (const game of games)
    for (const kind of kinds) serving.push(...(await ask("by game and kind", `${game}_${kind}`)));
  compare.note("who serves games", serving.length > 5 ? null : `are ${serving.length}`);
  const isMore = serving.some((one) => one.unitsWithoutMapping.length > 1);
  compare.note("who serves one with several units", isMore ? null : "is not there");
  await ask("with all of it", "full");

  // The provider has no such set, said under its own name and under another, for one unit and for all.
  const without = (n: number, provider: string, unit: string, status: string) =>
    mapping(n, provider, unit, status, {
      scope_record_id: "csr_covered_declined",
      disposition: "no-equivalent",
      disposition_reason: "None",
    });
  for (const [n, { providerKey, unitKey }] of unasked.entries()) {
    const [name, status] = n % 2 ? ["another", "rejected"] : [providerKey, "accepted"];
    await addTo("catalog_provider_scope_mappings", [without(30 + n, name, String(unitKey), status)]);
    const left = await ask(`without ${n + 1}`, "declined");
    const isThere = left.some((one) => one.unitKey === unitKey && one.mapping === null);
    compare.note(`the unit ${String(unitKey)}`, isThere ? "is still wanted" : null);
  }

  // A version counts while it, its lifecycle and its profile are active, and as far as it can do what is needed.
  const [one] = await ask("one unit", "other").then((all) => all.filter(({ mapping }) => mapping === null));
  compare.note("a unit to change", one ? null : "is not there");
  const given = "ingestion_unit_key = $1 AND active";
  for (const [name, change] of [
    ["a stopped profile", `profile_json = jsonb_set(profile_json, '{status}', '"draft"')`],
    ["no scopes", `profile_json = jsonb_set(profile_json, '{status}', '"active"') || '{"supportedScopes": []}'`],
    ["the names of sets", `profile_json = profile_json || '{"supportedScopes": ["set-name", 7]}'`],
    ["nothing to publish", `profile_json = profile_json || '{"capabilities": ["source-observation-import"]}'`],
    ["nothing to import", `profile_json = profile_json || '{"capabilities": ["catalog-item-promotion"]}'`],
    ["no longer active", "lifecycle = 'deprecated', active = false"],
  ] as const) {
    await onBoth(`UPDATE ${profiles} SET ${change} WHERE ${given}`, [one?.unitKey]);
    await ask(name, "other");
  }
}
