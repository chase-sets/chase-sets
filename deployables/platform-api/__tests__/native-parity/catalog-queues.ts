import type { Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import { item, referenceRecord, words } from "./catalog-fixtures";
import { sides } from "./databases";
import { ended, goingOn, jobId, uncounted, type Store } from "./job-streams";

type Row = Readonly<Record<string, unknown>>;

const admin = "platform admin";
const day = 24 * 60 * 60 * 1_000;
/** A time some days ago, for both sides alike. */
const now = Date.now();
const ago = (days: number) => new Date(now - days * day).toISOString();
/** Times that follow each other, so that no list is left to choose an order. */
const after = (n: number) => new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 678) + n * 60_000).toISOString();

const onBoth = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "catalog").query(sql, [...values]);
};
const addTo = async ({ databases }: Bench, table: string, rows: readonly Row[]) => {
  for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), table, row);
};
/** A text as JSON: only an object is written as JSON by itself. */
const written = (text: string) => JSON.stringify(text);

export const scope = {
  line: id("csr", 1),
  /** In three languages, with names and cards that wait. */
  set: id("csr", 2),
  bare: id("csr", 3),
  deprecated: id("csr", 4),
  archived: id("csr", 5),
  /** Its languages are not a list. */
  odd: id("csr", 6),
  stale: id("csr", 7),
  settled: id("csr", 8),
  /** One of its names has a source without a policy. */
  broken: id("csr", 9),
  linked: id("csr", 10),
  /** It has more names than are read. */
  many: id("csr", 11),
  missing: id("csr", 999),
} as const;
const recordOf = (n: number) => id("ref", 700 + n);

const scopes: readonly Row[] = (
  [
    [1, "pokemon", "product-line", "Cards", ["en"], {}],
    [
      2,
      "pokemon",
      "set",
      "Base Set",
      ["ja", "en", "de", "ja", "\u4e2d"],
      { release_date: "1999-01-09", official_set_code: "BS1" },
    ],
    [3, "magic", "expansion", "100%_a\\b", [], { lifecycle_status: "draft" }],
    [4, "yugioh", "series", "Legend", ["en", "fr"], { lifecycle_status: "deprecated" }],
    [
      5,
      "one-piece",
      "set",
      "Romance",
      [1, null, "en", { a: 1 }],
      { lifecycle_status: "archived", release_date: "infinity" },
    ],
    [6, "lorcana", "set", "Chapter", { en: true }, { release_date: "0099-02-28", official_set_code: "" }],
    [7, "magic", "set", "Alpha", ["en"], { updated_at: ago(14.01) }],
    [8, "magic", "set", "Beta", ["en"], { updated_at: ago(14.01), lifecycle_status: "paused" }],
    [9, "magic", "set", "Gamma", ["en", "ja"], { updated_at: ago(13.99) }],
    [10, "pokemon", "expansion", "Jungle", ["pt-BR", "ja"], { updated_at: ago(13.99) }],
    [11, "pokemon", "expansion", "Fossil", ["en", "ja"], {}],
  ] as const
).map(([n, domain, kind, name, languages, more]) => ({
  scope_record_id: id("csr", n),
  product_domain: domain,
  scope_kind: kind,
  reference_type_key: kind,
  reference_record_id: recordOf(n),
  reference_record_key: `parity-${n}`,
  name,
  parent_scope_record_id: n === 2 ? id("csr", 1) : null,
  product_line_scope_record_id: n === 2 ? id("csr", 1) : null,
  series_scope_record_id: n === 2 ? id("csr", 4) : null,
  language_editions: languages,
  lifecycle_status: "active",
  updated_at: ago(1),
  ...more,
}));

const candidate = (n: number, more: Row): Row => ({
  alias_hash: `parity-${String(n).padStart(3, "0")}`,
  target_kind: "catalog-item",
  target_id: item.kept,
  target_key: "title",
  alias_text: words,
  normalized_alias_text: words,
  alias_language_code: "en",
  source_language_code: "ja",
  alias_type: "official-equivalent",
  confidence: "exact",
  provider_key: "tcgdex",
  observation_id: `obs_${n}`,
  source_category: "curated-operator-mapping",
  source_profile_key: "cards",
  source_profile_version: "v1",
  mapping_fingerprint: "f",
  evidence: {},
  first_observed_at: after(n),
  updated_at: after(n),
  ...more,
});
const ofRecord = (n: number, more: Row = {}): Row => ({
  target_kind: "reference-record",
  target_id: recordOf(n),
  target_key: "set",
  alias_type: "set-equivalent",
  alias_text: "Base",
  ...more,
});
const candidates: readonly Row[] = (
  [
    {},
    { alias_language_code: "EN", source_language_code: "id", source_category: "official-english-source" },
    { source_language_code: " ID ", confidence: "candidate" },
    { source_language_code: null, alias_language_code: "id", observation_id: null },
    { source_language_code: "", alias_language_code: "id" },
    {
      target_id: item.plain,
      source_category: "machine-translation",
      alias_type: "generated-translation",
      confidence: "generated",
    },
    {
      target_id: item.plain,
      source_category: "romanization",
      evidence: { nativeName: "\u30d4\u30ab\u30c1\u30e5\u30a6", providerId: 25, evidenceKind: true },
    },
    {
      target_id: item.pack,
      source_category: "species-reference",
      alias_type: "species-name",
      evidence: { nativeName: " ", sourceName: 1.5, providerId: "sv1-25", evidenceKind: "" },
    },
    {
      target_id: item.pack,
      source_category: "provider-localized-name",
      alias_type: "provider-localized-name",
      evidence: { nativeName: "no" },
    },
    { target_id: item.old, source_category: "provider-same-id-localized-endpoint", evidence: ["nativeName"] },
    { target_id: null, observation_id: "" },
    { target_id: "", alias_text: "" },
    { target_id: item.missing, alias_text: "", evidence: written("nativeName") },
    ofRecord(2, { alias_language_code: "ja" }),
    ofRecord(2, { alias_language_code: "ja", alias_text: "Second" }),
    ofRecord(2, { alias_language_code: "de", alias_text: "Basis" }),
    ofRecord(2, { alias_language_code: "\u4e2d", alias_text: "\u57fa" }),
    ofRecord(2, { target_kind: "catalog-item", alias_language_code: "ja" }),
    ofRecord(4, { alias_language_code: "fr" }),
    ofRecord(10, { alias_language_code: "ja" }),
    ofRecord(10, { alias_language_code: "pt-BR" }),
    ofRecord(2, { target_id: null, target_key: "expansion", alias_text: "" }),
    ofRecord(2, { target_id: null, target_key: "expansion", alias_text: "Later" }),
    ofRecord(0, { target_key: "expansion", alias_type: "series-equivalent" }),
    ofRecord(0, {
      target_key: "series",
      alias_type: "series-equivalent",
      provider_key: "\u00c5",
      source_profile_key: "_a",
    }),
    ofRecord(0, {
      target_id: referenceRecord.active,
      target_key: "series",
      provider_key: "Zz",
      source_profile_version: "v2",
    }),
  ] satisfies readonly Row[]
).map((more, index) => candidate(index + 1, more));

const decided = (n: number, status: string, days: number): Row => {
  const { target_id, target_key, ...own } = candidates[n - 1]!;
  const kept = Object.entries(own).filter(([name]) => !["first_observed_at", "target_kind"].includes(name));
  return {
    ...Object.fromEntries(kept),
    ...(n < 14
      ? { catalog_item_id: target_id, target_field: target_key }
      : { reference_record_id: target_id, type_key: target_key }),
    review_status: status,
    last_actor: "usr_somebody",
    last_reason: words,
    policy_version: "alias-source-governance-v1",
    proposed_at: ago(days + 1),
    reviewed_at: ago(days),
    updated_at: ago(days),
  };
};

/** A card that waits, of one of the sets. */
const card = (n: number, set: string, status: string, more: Row = {}): Row => ({
  candidate_id: `cmc_${n}`,
  scope_record_id: set,
  identity_fingerprint: `f-${n}`,
  status,
  identity_json: { productForm: "single" },
  promotion_intent: "create-catalog-item",
  ...more,
});
const cards: readonly Row[] = [
  card(1, scope.set, "ready"),
  card(2, scope.set, "promoted"),
  card(3, scope.set, "promoted", { applied_catalog_item_id: item.kept }),
  card(4, scope.set, "has-conflicts"),
  card(5, scope.set, "deferred"),
  card(6, scope.set, "rejected"),
  // One that still has what it was made of, and one that does not.
  card(7, scope.set, "stale"),
  card(8, scope.set, "stale"),
  // The set itself, a card that is called what a set is, and one whose observation is gone.
  card(9, scope.set, "ready", { identity_json: { productForm: "magic-set-reference" } }),
  card(10, scope.set, "ready", { identity_json: { productForm: "magic-set-reference" } }),
  card(11, scope.set, "ready", { identity_json: { productForm: "lorcana-set-reference" } }),
  card(12, scope.set, "ready", { identity_json: {} }),
  card(13, scope.settled, "promoted", { applied_catalog_item_id: item.kept }),
  card(14, scope.stale, "has-conflicts"),
  card(15, scope.linked, "ready"),
  card(16, scope.odd, "stale"),
  card(17, scope.deprecated, "ready"),
];
const observations: readonly Row[] = ["magic-set-reference", "card"].map((kind, n) => ({
  observation_id: `obs_parity_${n}`,
  provider_key: "parity",
  external_key: String(n),
  source_url: "https://provider.example",
  language_code: "en",
  source_record_hash: "h",
  observed_at: after(n),
  source_profile_key: "p",
  source_profile_version: "v1",
  source_mapping_fingerprint: "f",
  normalized: { kind },
  source_payload: {},
}));
const members: readonly Row[] = (
  [
    [7, "obs_parity_1"],
    [9, "obs_parity_0"],
    [10, "obs_parity_0"],
    [10, "obs_parity_1"],
    [11, "obs_parity_9"],
    [16, "obs_parity_1"],
  ] as const
).map(([n, observation]) => ({
  candidate_id: `cmc_${n}`,
  observation_id: observation,
  provider_key: "parity",
  external_key: observation,
  source_record_hash: "h",
  source_profile_key: "p",
  source_profile_version: "v1",
  source_mapping_fingerprint: "f",
  observed_at: after(1),
  added_at: after(1),
}));

/** The other names there are to review, and what was decided about some. */
export async function names(bench: Bench) {
  const { compare, at } = bench;
  const review = (query = "") => at(`/alias-review${query}`, admin);
  await compare.same("no names to review", 200, review());
  await addTo(bench, "catalog_source_observation_alias_candidates", candidates);
  await compare.same("names that all wait", 200, review());
  await addTo(bench, "catalog_item_aliases", [
    decided(1, "accepted", 3),
    decided(2, "auto-accepted", 1),
    decided(3, "rejected", 2),
    decided(8, "accepted", 4),
    decided(9, "revoked", 1),
  ]);
  await addTo(bench, "catalog_reference_record_aliases", [
    decided(14, "accepted", 3),
    decided(17, "auto-accepted", 3),
    decided(20, "accepted", 1),
    decided(26, "revoked", 1),
  ]);
  for (const query of [
    "",
    "?limit=3",
    "?limit=0",
    "?limit=-1",
    "?limit=2.9",
    "?limit=ten",
    "?limit=1e9",
    "?providerKey=tcgdex",
    "?providerKey=TCGdex",
    "?providerKey=%C3%85",
    "?sourceProfileVersion=%20v2%20",
    "?aliasType=species-name",
    "?aliasType=nothing",
    "?observationId=obs_3",
    "?observationId=",
    `?targetKind=catalog-item&targetId=${item.kept}`,
    `?targetKind=reference-record&targetId=${recordOf(2)}&reviewStatuses=pending`,
    `?targetKind=catalog-item&targetId=${recordOf(2)}`,
    "?targetKind=reference-record",
    `?targetId=${item.kept}`,
    "?targetKind=nothing&targetId=a",
    "?reviewStatuses=accepted",
    "?reviewStatuses=accepted,rejected",
    "?reviewStatuses=%20accepted%20,,%20revoked",
    "?reviewStatuses=,",
    "?reviewStatuses=nothing",
    "?reviewStatuses=Pending",
    "?reviewStatuses=pending&providerKey=tcgdex&limit=5&aliasType=set-equivalent",
    "?reviewStatuses=accepted&reviewStatuses=pending",
    "?unknown=1",
  ])
    await compare.same(`names${query}`, 200, review(query));
  const unknown = candidate(800, { source_category: "a-guess" });
  await addTo(bench, "catalog_source_observation_alias_candidates", [unknown]);
  await compare.same("a name whose source has no policy", 500, review());
  await compare.same("the names but that one", 200, review("?observationId=obs_1"));
  await onBoth(bench, "DELETE FROM catalog_source_observation_alias_candidates WHERE alias_hash = $1", [
    unknown.alias_hash,
  ]);
}

/** Every set as the Catalog's home lists it, and how far each is. */
export async function sets(bench: Bench) {
  const { compare, at } = bench;
  await addTo(bench, "catalog_scope_records", scopes);
  await addTo(bench, "catalog_merge_candidates", cards);
  await addTo(bench, "catalog_source_observations", observations);
  await addTo(bench, "catalog_merge_candidate_observations", members);
  await addTo(bench, "catalog_source_observation_alias_candidates", [
    candidate(801, ofRecord(9, { source_category: "a-guess" })),
  ]);
  await onBoth(
    bench,
    `INSERT INTO catalog_source_observation_alias_candidates
      SELECT (jsonb_populate_record(row, jsonb_build_object('alias_hash', 'many-' || n, 'target_id', $1::text,
        'first_observed_at', row.first_observed_at + n * interval '1 day'))).*
      FROM catalog_source_observation_alias_candidates row, generate_series(1, 201) n WHERE row.alias_hash = 'parity-014'`,
    [recordOf(11)],
  );
  for (const query of [
    "",
    "?limit=2",
    "?limit=2&offset=1",
    "?limit=0",
    "?limit=-5",
    "?limit=3rows",
    "?limit=%20%2B3.9",
    "?limit=1e2",
    "?limit=0x3",
    "?limit=ten",
    "?limit=",
    "?limit=201",
    `?limit=${"9".repeat(30)}`,
    "?offset=3&limit=100",
    "?offset=-1",
    "?offset=99999",
    "?offset=2x",
    "?productDomain=magic",
    "?productDomain=%20magic%20",
    "?productDomain=Magic",
    "?productDomain=chess",
    "?scopeKind=set",
    "?scopeKind=language",
    "?status=active",
    "?status=draft",
    "?status=paused",
    "?status=archived&scopeKind=set&productDomain=one-piece",
    "?languageEdition=ja",
    "?languageEdition=%20ja%20",
    "?languageEdition=JA",
    "?languageEdition=1",
    "?languageEdition=en&productDomain=magic&limit=1",
    "?languageEdition=nothing",
    `?referenceRecordId=${recordOf(2)}`,
    "?referenceRecordId=nothing",
    "?search=base",
    "?search=%20BASE%20set",
    "?search=bs1",
    "?search=PARITY-1",
    "?search=%25",
    "?search=_",
    "?search=%5C",
    "?search=%20",
    "?search=nothing",
    "?search=a&languageEdition=ja&status=active",
    "?search=a&search=b",
  ])
    await compare.same(`sets${query}`, 200, at(`/scope-records${query}`, admin));
  for (const [which, one] of Object.entries(scope)) {
    const status = which === "missing" ? 404 : 200;
    await compare.same(`set: ${which}`, status, at(`/scope-records/${one}`, admin));
    await compare.same(`journey: ${which}`, status, at(`/scope-records/${one}/journey`, admin));
  }
  for (const one of ["a%20b", "%22", "%25", recordOf(2)])
    for (const rest of ["", "/journey"])
      await compare.same(`set ${one}${rest}`, 404, at(`/scope-records/${one}${rest}`, admin));
  await onBoth(
    bench,
    "DELETE FROM catalog_source_observation_alias_candidates WHERE source_category = 'a-guess' OR alias_hash LIKE 'many-%'",
  );
  for (const one of [scope.broken, scope.many])
    await compare.same(`journey: ${one}, later`, 200, at(`/scope-records/${one}/journey`, admin));
}

/** What providers call a set, what they offer, and the sets proposed from it. */
export async function offered(bench: Bench) {
  const { compare, at } = bench;
  const ask = (path: string) => compare.same(path, 200, at(path, admin));
  const [inbox, seen, proposed] = [
    "/provider-scope-mappings/inbox",
    "/provider-scope-discovery/scope-observations",
    "/provider-scope-discovery/canonical-scope-record-proposals",
  ];
  for (const path of [inbox, seen, proposed]) await ask(path);
  const mapping = (n: number, set: string, confidence: string, more: Row = {}): Row => ({
    mapping_id: `psm_${n}`,
    scope_record_id: set,
    provider_key: `provider-${n}`,
    unit_key: "cards",
    confidence,
    review_status: "proposed",
    policy_version: "v1",
    proposed_at: after(n),
    updated_at: after(n),
    ...more,
  });
  await addTo(bench, "catalog_provider_scope_mappings", [
    mapping(1, scope.set, "exact", {
      product_line_id: "3",
      series_id: "base",
      set_id: "base1",
      set_name: "Base",
      language_coordinates: {
        languageCode: " ja ",
        providerLanguageCode: "",
        providerLanguageId: 7,
        providerLocale: " ",
        providerLanguageName: "\u65e5\u672c",
      },
      provenance: {
        source: "discovery",
        sourceId: "a",
        sourceProfileKey: null,
        sourceProfileVersion: "v1",
        mappingFingerprint: " ",
        other: 1,
      },
      evidence: { score: 1.0, large: 12345678901234567890n.toString(), deep: { b: 1, a: [null, 1e21, 0.1] } },
      last_actor: "usr_somebody",
      last_reason: words,
      reviewed_at: after(90),
    }),
    mapping(2, scope.line, "manual", { language_coordinates: [], provenance: written("x"), evidence: [1] }),
    mapping(3, scope.set, "candidate", { disposition: "no-equivalent", disposition_reason: "None" }),
    mapping(4, scope.odd, "high"),
    mapping(5, scope.bare, "high"),
    mapping(6, scope.set, "high", { provenance: { source: 7 } }),
    mapping(7, scope.set, "exact", { review_status: "accepted" }),
    mapping(8, scope.missing, "exact"),
    mapping(9, scope.archived, "generated"),
  ]);
  for (const query of [
    "",
    "?limit=2",
    "?limit=0",
    "?limit=-1",
    "?limit=1.5",
    "?limit=%203%20",
    "?limit=ten",
    "?limit=1e1",
    "?limit=Infinity",
    "?limit=0x2",
    "?productDomain=pokemon",
    "?productDomain=%20magic%20&limit=1",
    "?productDomain=Magic",
    "?productDomain=chess",
    "?productDomain=yugioh",
  ])
    await ask(`${inbox}${query}`);

  await addTo(
    bench,
    "catalog_provider_scope_observations",
    (
      [
        ["tcgdex", "cards", "language", {}],
        ["tcgdex", "cards", "set", { image_url: "https://pictures.example/set.png", parents: ["base", "3"] }],
        ["tcgdex", "sealed", "series", { metadata: { count: 102, half: 0.5, list: [1, null], huge: 1e21 } }],
        ["scryfall", "cards", "expansion", { parents: [] }],
        ["scryfall", "cards", "product-line", { label: "50%" }],
        ["TCGdex", "Cards", "set", {}],
      ] as const
    ).map(([provider, unit, kind, more], n) => ({
      provider_key: provider,
      unit_key: unit,
      scope_kind: kind,
      source_query_kind: "list",
      language_code: "en",
      external_id: `e-${n}`,
      label: "Base",
      observation_hash: "h",
      scan_id: "scan",
      scanned_at: after(n + 100),
      first_observed_at: after(n),
      ...more,
    })),
  );
  for (const query of [
    "?limit=2",
    "?limit=0",
    "?limit=-1",
    "?limit=1.5",
    "?limit=5000",
    "?limit=1e300",
    "?limit=",
    "?providerKey=tcgdex",
    "?providerKey=%20TCGdex%20",
    "?providerKey=",
    "?unitKey=CARDS&providerKey=tcgdex",
    "?unitKey=%20",
    "?scopeKind=language",
    "?scopeKind=set",
    "?scopeKind=%20set",
    "?scopeKind=card",
    "?scopeKind=product-line&providerKey=scryfall&unitKey=cards&limit=1",
  ])
    await ask(`${seen}${query}`);

  await addTo(
    bench,
    "catalog_scope_record_proposals",
    (
      [
        [
          "Surging Sparks",
          "pokemon",
          "set",
          {
            official_set_code: "SSP",
            release_date: "2024-11-08",
            language_editions: ["en"],
            parent_external_ids: ["sv"],
          },
        ],
        ["surging sparks", "pokemon", "expansion", { review_status: "accepted", accepted_scope_record_id: scope.set }],
        ["100%_a\\b", "magic", "set", { review_status: "rejected", evidence: { n: 1.5, of: words } }],
        ["\u00c9toile", "lorcana", "series", { release_date: "0001-01-01" }],
        ["One Two Three Four Five Six Seven Eight Nine", "yugioh", "product-line", {}],
      ] as const
    ).map(([name, domain, kind, more], n) => ({
      proposal_id: `csp_${n}`,
      scope_record_id: `csr_proposed_${n}`,
      product_domain: domain,
      scope_kind: kind,
      name,
      normalized_name: name.toLowerCase(),
      first_proposed_at: after(n),
      updated_at: after(n + 50),
      ...more,
    })),
  );
  for (const query of [
    "?limit=2",
    "?limit=2&offset=1",
    "?limit=0&offset=0",
    "?limit=9999&offset=-1",
    "?offset=1.5",
    "?offset=99",
    "?reviewStatus=proposed",
    "?reviewStatus=accepted",
    "?reviewStatus=Accepted",
    "?reviewStatus=%20accepted",
    "?productDomain=pokemon&scopeKind=set",
    "?productDomain=chess",
    "?scopeKind=language",
    "?scopeKind=series",
    "?search=SURGING",
    "?search=sparks%20ssp",
    "?search=%20surging%20%20nothing%20",
    "?search=%25",
    "?search=_a%5C",
    "?search=%20",
    "?search=%C3%A9toile",
    "?search=one%C2%A0two%09three",
    "?search=nine%20eight%20seven%20six%20five%20four%20three%20two%20ten",
    "?search=nine%20ten%20eight%20seven%20six%20five%20four%20three%20two",
    "?search=surging&reviewStatus=proposed&limit=1",
  ])
    await ask(`${proposed}${query}`);
}

export const job = { open: "job_parity_open", done: "job_parity_done", hidden: "job_parity_hidden" } as const;

const watched: Store = {
  name: "change of many",
  context: "catalog",
  table: "catalog_authoring_bulk_job",
  idOf: jobId,
  path: (of) => `/bulk-authoring-jobs/${of}/events`,
  by: admin,
  owned: () => ({
    payload: { kind: "catalog.authoring.items.lifecycle", action: "archive" },
    event_context: {
      tenantId: "tnt_identity",
      audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
    },
  }),
};

/** One of those, followed as it goes on. */
export async function streams(bench: Bench) {
  await ended(bench, watched);
  await goingOn(bench, watched, `account:${accounts.platform}:user:${id("usr", 9)}`);
  await uncounted(bench, [watched]);
}

/** When providers are read, which an operator can stop for one of them. */
export async function schedule(bench: Bench) {
  const { compare, at, databases } = bench;
  const all = "/provider-scope-discovery/refresh-schedule";
  const table = "catalog_provider_refresh_schedule";
  const listed = (name: string) => compare.same(`schedule: ${name}`, 200, at(all, admin));
  const set = (name: string, status: number, path: string, body?: unknown, door: "front" | "back" = "front") =>
    compare.same(`schedule: ${name}`, status, at(`${all}/${path}`, admin, { method: "POST", body }), { door });
  await onBoth(bench, `DELETE FROM ${table}`);
  await set("a provider that is paused before anyone looked", 200, "tcgdex/pause", { reason: "  Too many\n" });
  await listed("one that is paused");
  // What the code says comes back. What an operator or a run said stays, and so does what is known of others.
  await onBoth(bench, `UPDATE ${table} SET schedule_enabled = false, manual_only = true, interval_ms = 5`);
  await addTo(bench, table, [
    { provider_key: "another", schedule_enabled: false, interval_ms: 9_000_000_000, next_run_at: ago(1) },
  ]);
  await onBoth(
    bench,
    `UPDATE ${table} SET last_run_started_at = $1, last_run_completed_at = $2, last_run_status = 'failed',
      last_run_observation_count = 7, last_run_error = $3, last_run_triggered_by = 'schedule'
      WHERE provider_key = 'mtgjson'`,
    [ago(3), ago(2), words],
  );
  await listed("what a run left");
  await set("paused again without a reason", 200, "%20TCGdex%20/pause", {}, "back");
  for (const body of ["", "{", "null", "[]", '"a"', { reason: 7 }, { reason: null }, { reason: " " }, { more: 1 }])
    await set(`the body ${JSON.stringify(body)}`, 200, "scryfall/pause", body);
  await set("a reason of many words", 200, "another/pause", { reason: "long ".repeat(500), actor: "nobody" });
  await set("one that goes on", 200, "tcgdex/resume");
  await set("one that goes on with a body cut short", 200, "MTGJSON/resume", "{");
  await set("one that goes on already", 200, "tcgdex/resume", { reason: "a" }, "back");
  for (const name of ["nothing", "%20", "tcg%2Fdex", "%C3%89", "%25"])
    for (const step of ["pause", "resume"]) await set(`${name}, ${step}`, 404, `${name}/${step}`);
  await listed("in the end");
  // One request holds no more than one connection.
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await listed("with one connection");
  await set("a pause with one connection", 200, "scryfall/pause", { reason: "a" });
  await set("one that goes on with one connection", 200, "scryfall/resume");
  await bench.restart();
  const of = (side: (typeof sides)[number]) => databases.on(side, "catalog");
  const rows = await compare.rows(
    "schedules",
    of,
    `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY provider_key`,
  );
  compare.note("schedules", rows > 1 ? null : `are ${rows}`);
}

/** What an operator's own changes of many have come to. */
export async function jobs(bench: Bench) {
  const { compare, at } = bench;
  const context = (user: string, account: string, tenantId = "tnt_identity") => ({
    tenantId,
    audit: { performedByUserId: user, forAccountId: account },
  });
  const own = context(id("usr", 9), accounts.platform);
  const progress = { phase: "running", completed: 1, total: 2, currentName: words, status: null };
  const of = (name: string, n: number, more: Row = {}): Row => ({
    job_id: name,
    job_kind: "catalog.authoring.items.lifecycle",
    status: "running",
    payload: { kind: "catalog.authoring.items.lifecycle", action: "archive", itemIds: [item.kept] },
    progress,
    event_context: own,
    created_at: after(n),
    updated_at: after(n + 1),
    ...more,
  });
  /** JSON in a text of JSON. */
  const twice = (value: unknown) => written(JSON.stringify(value));
  const one = (name: string, status: number) =>
    compare.same(`job ${name}`, status, at(`/bulk-authoring-jobs/${name}`, admin));
  const active = (name: string) => compare.same(name, 200, at("/bulk-authoring-jobs/active", admin));
  await active("no jobs");
  const rows: readonly (readonly [status: number, row: Row])[] = [
    [200, of(job.open, 1, { started_at: after(2), result: { total: 1 } })],
    [200, of("job_parity_queued", 2, { status: "queued", result: { total: 1 }, payload: { action: "publish" } })],
    [200, of(job.done, 3, { status: "completed", result: { total: 2, of: [1.5, null] }, completed_at: after(9) })],
    [200, of("job_parity_failed", 4, { status: "failed", error_message: words, completed_at: after(9) })],
    [200, of("job_parity_empty", 5, { payload: {}, progress: {} })],
    [
      200,
      of("job_parity_text", 6, {
        status: "completed",
        payload: twice({ kind: "k", action: null }),
        progress: twice(progress),
        result: twice([1]),
        event_context: twice(own),
      }),
    ],
    [404, of("job_parity_of_nobody", 7, { event_context: null })],
    [404, of("job_parity_of_another_user", 8, { event_context: context(id("usr", 1), accounts.platform) })],
    [404, of("job_parity_of_another_account", 9, { event_context: context(id("usr", 9), accounts.owner) })],
    [
      404,
      of("job_parity_of_another_tenant", 10, { event_context: context(id("usr", 9), accounts.platform, "tnt_other") }),
    ],
    [404, of("job_parity_without_audit", 11, { event_context: { tenantId: "tnt_identity" } })],
  ];
  await addTo(
    bench,
    "catalog_authoring_bulk_jobs",
    rows.map(([, row]) => row),
  );
  await active("some jobs");
  for (const [status, row] of rows) await one(String(row.job_id), status);
  for (const [, row] of rows.filter(([status]) => status === 404)) await one(`${String(row.job_id)}/events`, 404);
  for (const name of ["job_parity", "a%20b", "ACTIVE", "active%20"]) await one(name, 404);
  for (const caller of ["platform admin's agent of the catalog only", "owner"] as const)
    for (const path of ["active", job.open])
      await compare.same(
        `job ${path} by ${caller}`,
        caller === "owner" ? 403 : 200,
        at(`/bulk-authoring-jobs/${path}`, caller),
      );
  // Fifty are read, whosever they are. The rest wait until some of those have ended.
  await addTo(
    bench,
    "catalog_authoring_bulk_jobs",
    Array.from({ length: 50 }, (_, n) =>
      of(`job_other_${n}`, 20 + n, { event_context: context(id("usr", 1), accounts.owner) }),
    ),
  );
  await addTo(bench, "catalog_authoring_bulk_jobs", [of(job.hidden, 90)]);
  await active("jobs behind fifty others");
  await one(job.hidden, 200);
  await addTo(bench, "catalog_authoring_bulk_jobs", [of("job_parity_broken", 0, { payload: "null" })]);
  await compare.same("jobs of which one says nothing", 500, at("/bulk-authoring-jobs/active", admin));
  await one("job_parity_broken", 500);
  await onBoth(
    bench,
    "DELETE FROM catalog_authoring_bulk_jobs WHERE job_id = 'job_parity_broken' OR job_id LIKE 'job_other_%'",
  );
  await active("jobs when the others are gone");
}
