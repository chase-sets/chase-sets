import { everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { jobs, job, overview, admin, after, phase, queued, type Row } from "./catalog-overview";
import { never, once, sameHost, well, withScrydex } from "./catalog-readiness";
import { sides } from "./databases";
import type { Scrydex } from "./scrydex";

export const surfaces = "/source-observations/workbench-surfaces";
const settings = "/catalog/integrations/settings";
const versions = "catalog_provider_integration_profile_versions";
const scopes = "catalog_source_observation_integration_scope_summaries";
const observations = "catalog_source_observations";
export const page = (location: string, surface = "governance") =>
  `${surfaces}/${surface}?location=${encodeURIComponent(location)}`;

type Told = Readonly<{
  readModel: Readonly<{
    governanceControls: Readonly<{
      rbacMatrix: readonly Readonly<{ actionKey: string; state: string; blockers: readonly string[] }>[];
    }>;
    auditEvidence: Readonly<{ timeline: readonly unknown[] }>;
    importJobs: Readonly<{ jobs: readonly unknown[] }>;
  }>;
  readModelFailures: readonly string[];
  providerRefreshSchedules: readonly Readonly<{ providerKey: string; paused: boolean }>[] | null;
  operatorSession: boolean;
}>;

export const workbench = (bench: Bench, scrydex: Scrydex) => {
  const it = overview(bench, scrydex);
  const { compare, at, databases } = bench;
  /** Both pages of the address: a provider's, then the settings, which is told. */
  const ask = async (name: string, location: string, status = 200, relayed = false) => {
    await compare.same(`${name}, of a provider`, status, at(page(location, "health"), admin), {
      relayed,
      told: sameHost,
    });
    return compare.same(name, status, at(page(location), admin), { relayed, told: sameHost });
  };
  /** A provider's page, with what is told beside it. */
  const health = async (name: string, location: string, expected: string) => {
    const { native } = await compare.same(name, 200, at(page(location, "health"), admin), { told: sameHost });
    const { providerRefreshSchedules: schedules, operatorSession } = native.json<Told>();
    const of = schedules?.map(({ providerKey, paused }) => (paused ? `${providerKey} paused` : providerKey));
    const told = `${of ? of.join() || "none" : "unread"}${operatorSession ? " with a session" : ""}`;
    compare.note(name, told === expected ? null : `tells ${told}`);
  };
  /** What stands in the way of a command, by its key. */
  const blockers = async (name: string, location: string, key: string, expected: readonly string[]) => {
    const { native } = await ask(name, location);
    const { governanceControls } = native.json<Told>().readModel;
    const own = governanceControls.rbacMatrix.find(({ actionKey }) => actionKey === key)?.blockers;
    const is = JSON.stringify(own) === JSON.stringify(expected) ? null : `${key} is kept by ${own?.join()}`;
    compare.note(name, is);
  };
  const scope = async (row: Row) => {
    const own = {
      product_line_id: "",
      product_line_name: "",
      series_id: "",
      series_name: "",
      total_observations: 9,
      observed_observations: 4,
      changed_observations: 2,
      promoted_observations: 2,
      rejected_observations: 1,
      first_observed_at: "2026-03-02T03:04:05.678901Z",
      latest_observed_at: after(1),
      latest_source_updated_at: null,
      ...row,
    };
    for (const side of sides) await insert(databases.on(side, "catalog"), scopes, own);
  };
  return { ...it, ask, health, blockers, scope };
};

export const inForce = async ({ databases }: Bench, provider: string) => {
  const { rows } = await databases.on("typescript", "catalog").query<{
    profile_key: string;
    profile_version: string;
    ingestion_unit_key: string;
  }>(
    `SELECT profile_key, profile_version, ingestion_unit_key FROM ${versions}
      WHERE provider_key = $1 AND active ORDER BY profile_version DESC, profile_key LIMIT 1`,
    [provider],
  );
  const [one] = rows;
  if (!one) throw new Error(`No version of ${provider} is in force`);
  return one;
};
const named = (provider: string, version: string, unit?: string, more = "") =>
  `${settings}?${new URLSearchParams({ providerKey: provider, ...(unit ? { unitKey: unit } : {}), profileVersion: version })}${more}`;

/** Who is told of the page, what an address may be, and what is left to the TypeScript API. */
export const settingsPage = withScrydex(async (bench, scrydex) => {
  const { start, asks, ask, scope } = workbench(bench, scrydex);
  const { compare, at } = bench;
  scrydex.answer(well);
  await start();
  await everyCaller(
    bench,
    "catalog.view",
    [
      ["GET", page(settings), 200],
      ["GET", page("/catalog/providers/tcgplayer", "health"), 200],
    ],
    sameHost,
  );
  asks("every caller", once);
  for (const [name, path, status, relayed] of [
    ["no such page", page(settings, "nothing"), 404, false],
    ["a page in capitals", page(settings, "Governance"), 404, false],
    ["no location", `${surfaces}/governance`, 400, false],
    ["the daily page by an escaped name", `${surfaces}/%64aily`, 400, true],
    ["an empty location", `${surfaces}/governance?location=`, 400, false],
    ["two locations", `${page(settings)}&location=%2Felsewhere`, 200, false],
    ["the page of the evidence", page(settings, "evidence"), 404, true],
    ["a provider's page in capitals", page("/catalog/providers/tcgdex", "Health"), 404, false],
    ["a provider's page without a location", `${surfaces}/health`, 400, false],
  ] as const)
    await compare.same(name, status, at(path, admin), { relayed, told: sameHost });
  asks("the pages left to the TypeScript API", never);
  for (const location of [
    "catalog/integrations",
    "/catalog",
    "/elsewhere",
    "/catalog/../elsewhere",
    "//elsewhere.example/catalog/",
    "/catalog/\\..\\..\\x",
    "/Catalog/",
  ])
    await ask(`the location ${location}`, location, 400);

  const card = await inForce(bench, "tcgdex");
  await scope({ provider_key: "tcgdex", language_code: "en", expansion_id: "base1", expansion_name: "Base Set" });
  await scope({
    provider_key: "tcgdex",
    language_code: "ja",
    expansion_id: "SV1a",
    expansion_name: "Triplet Beat",
    series_id: "SV",
    series_name: "Scarlet & Violet",
    latest_observed_at: after(9),
    latest_source_updated_at: "2026-03-02T03:04:05.000001Z",
  });
  await scope({
    provider_key: "tcgplayer",
    language_code: "en",
    expansion_id: "604",
    expansion_name: "Base Set",
    product_line_id: "3",
    product_line_name: "Pokemon",
  });
  for (const location of [
    "/catalog/",
    settings,
    `${settings}?providerKey=tcgdex`,
    `${settings}?providerKey=tcgdex&importScope=en:base1`,
    `${settings}?providerKey=tcgdex&importScope=ja:SV:SV1a`,
    `${settings}?providerKey=tcgplayer&importScope=en:3:604`,
    `${settings}?source=%20tcgdex%20&language=ja&setId=SV1a`,
    `${settings}?source=nobody`,
    `${settings}?providerKey=scrydex`,
    `${settings}?providerKey=nobody&profileVersion=1`,
    named("tcgdex", card.profile_version),
    named("tcgdex", card.profile_version, card.ingestion_unit_key),
    named("tcgdex", card.profile_version, "tcgdex:magic:card:import"),
    named("tcgdex", "gone", card.ingestion_unit_key),
    named("tcgdex", ` ${card.profile_version} `),
    named(
      "tcgdex",
      card.profile_version,
      card.ingestion_unit_key,
      "&selectedObservationIds=a,b&jobId=j&filter.actor=x",
    ),
    named(
      "tcgdex",
      card.profile_version,
      undefined,
      `&evidenceRef=provider-profile%2F${card.profile_version}%2Ftcgdex`,
    ),
    `/catalog/providers/tcgdex?section=governance-controls#there`,
    `/catalog/scopes/s1?scopeRecordId=s1&providerKey=tcgdex&evidenceRef=scope%2Fs1`,
  ])
    await ask(location, location);
  asks("the addresses", never);
  // A provider's key no unit can have, and a text a page may not hold, keep it from being told at all.
  await ask("a provider in capitals", named(" TCGdex ", card.profile_version), 500);
  await ask("an observation that is an address", `${settings}?providerKey=tcgdex&selectedObservationIds=a%3Fb`, 500);
});

/** The version an address names: where it stands, what rests on it and what goes on. */
export const settingsOfAVersion = withScrydex(async (bench, scrydex) => {
  const { start, add, both, ask, blockers } = workbench(bench, scrydex);
  const { compare } = bench;
  scrydex.answer(well);
  await start();
  const card = await inForce(bench, "tcgdex");
  const unit = card.ingestion_unit_key;
  const copy = async (version: string, lifecycle: string, more: Row = {}) =>
    both(
      `INSERT INTO ${versions} SELECT (jsonb_populate_record(one, jsonb_build_object(
          'profile_version', $1::text, 'lifecycle', $2::text, 'active', false) || $3::jsonb)).*
        FROM ${versions} one WHERE provider_key = 'tcgdex' AND profile_version = $4 AND profile_key = $5`,
      [version, lifecycle, JSON.stringify(more), card.profile_version, card.profile_key],
    );
  const changed = async (version: string, sql: string, values: readonly unknown[] = []) =>
    both(`UPDATE ${versions} SET ${sql} WHERE provider_key = 'tcgdex' AND profile_version = $1`, [version, ...values]);
  const activation = "provider-profile.activate";
  for (const lifecycle of ["draft", "test", "deprecated", "retired"]) {
    await copy(`is-${lifecycle}`, lifecycle);
    await ask(`one that is ${lifecycle}`, named("tcgdex", `is-${lifecycle}`, unit));
  }
  await copy("faulty", "draft");
  await changed(
    "faulty",
    `profile_json = profile_json || '{"capabilities": []}',
      fixture_contract_json = fixture_contract_json || '{"liveProviderCallsAllowed": true, "coveredFlows": ["normal"]}',
      executable_mapping_contract_json = NULL`,
  );
  await ask("one with every fault", named("tcgdex", "faulty", unit));
  await copy("read-anew", "draft");
  await changed(
    "read-anew",
    `executable_mapping_contract_json = jsonb_set(executable_mapping_contract_json, '{sourceObservation,anew}', '1')`,
  );
  await ask("one that reads anew", named("tcgdex", "read-anew", unit));
  await changed(
    "read-anew",
    `migration_evidence_json = '{"evidenceText": "  ", "recordedAt": "2026-01-02T03:04:05.000Z"}'`,
  );
  await ask("one with blank evidence", named("tcgdex", "read-anew", unit));
  await changed("read-anew", `migration_evidence_json = '{"evidenceText": "Seen", "fixtureRunId": "run-1"}'`);
  await ask("one with evidence", named("tcgdex", "read-anew", unit));

  // Observations that were read with one, and became items with another.
  for (const side of sides)
    for (const [n, source, promotion] of [
      [1, "read-anew", null],
      [2, "read-anew", "is-retired"],
      [3, card.profile_version, "read-anew"],
    ] as const)
      await insert(bench.databases.on(side, "catalog"), observations, {
        observation_id: `obs_workbench_${n}`,
        provider_key: "tcgdex",
        external_key: `workbench-${n}`,
        source_url: `https://assets.example/${n}`,
        language_code: "en",
        source_record_hash: `hash-${n}`,
        source_updated_at: null,
        observed_at: after(n),
        source_profile_key: card.profile_key,
        source_profile_version: source,
        source_mapping_fingerprint: `mapping-${n}`,
        source_payload: {},
        normalized: { kind: "pokemon-card", externalCatalogItemReferences: [] },
        status: promotion ? "promoted" : "observed",
        promotion_profile_version: promotion,
        updated_at: after(n),
      });
  await ask("one that others rest on", named("tcgdex", "read-anew", unit));
  await ask("a retired one that others rest on", named("tcgdex", "is-retired", unit));
  await changed("read-anew", "migration_evidence_json = NULL");
  await blockers("one that others rest on, without evidence", named("tcgdex", "read-anew", unit), activation, [
    "activation-readiness-blocked",
    "migration-evidence-missing",
    "reference-impact-review-required",
  ]);

  // Two profiles with the same version: the unit or the profile says which, or it is left open.
  await copy("twice", "draft");
  await copy("twice", "test", { profile_key: "another-profile", ingestion_unit_key: "tcgdex:pokemon:sealed:import" });
  for (const own of [undefined, unit, "tcgdex:pokemon:sealed:import", "tcgdex:magic:card:import"])
    await ask(`one of two with ${own ?? "no unit"}`, named("tcgdex", "twice", own));

  await add(jobs, [
    job("goes_on", 1, { status: "running", completed_at: null, ...phase("processing") }),
    job("waits", 2, { ...queued, ...phase("queued") }),
    job("failed", 3, { status: "failed", ...phase("failed"), error_message: "The provider said no." }),
  ]);
  const { native } = await ask("while jobs go on", named("tcgdex", "is-draft", unit));
  const { importJobs, auditEvidence } = native.json<Told>().readModel;
  compare.note("while jobs go on", importJobs.jobs.length === 3 ? null : `are ${importJobs.jobs.length} jobs`);
  compare.note("while jobs go on", auditEvidence.timeline.length > 3 ? null : "are not in the timeline");
  await ask("the version in force while jobs go on", named("tcgdex", card.profile_version, unit));
});

/** What is told beside a provider's page: when it is asked what it offers, and whether a session is offered. */
export const providersPage = withScrydex(async (bench, scrydex) => {
  const { compare, at } = bench;
  const { start, both, health } = workbench(bench, scrydex);
  scrydex.answer(well);
  await start();
  const schedule = "catalog_provider_refresh_schedule";
  for (const provider of ["tcgdex", "scrydex", "scryfall", "mtgjson"])
    await health(`the page of ${provider}`, `/catalog/providers/${provider}`, provider);
  await health("the page of tcgplayer", "/catalog/providers/tcgplayer", "tcgplayer with a session");
  for (const location of [
    "/catalog/providers",
    "/catalog/providers/nobody",
    "/catalog/providers/tcgdex/more",
    "/catalog/integrations/health?providerKey=tcgdex",
  ])
    await health(location, location, "none");
  await compare.same("a name in capitals", 500, at(page("/catalog/providers/TCGdex", "health"), admin));
  await health("an escaped name", "/catalog/providers/tcg%64ex?profileVersion=gone", "tcgdex");
  await both(
    `UPDATE ${schedule} SET paused = true, paused_by = 'user:usr_1', paused_reason = 'Quota', paused_at = $1,
       last_run_started_at = $1, last_run_completed_at = $1, last_run_status = 'failed', last_run_error = 'No',
       last_run_observation_count = 3, last_run_triggered_by = 'schedule', interval_ms = 5
      WHERE provider_key = 'tcgdex'`,
    ["2026-03-02T03:04:05.678Z"],
  );
  await health("a provider that is paused", "/catalog/providers/tcgdex", "tcgdex paused");
  await both(`ALTER TABLE ${schedule} RENAME TO is_gone`);
  try {
    await health("without the schedules", "/catalog/providers/tcgdex", "unread");
    await health("without the schedules, of no provider", "/catalog/providers", "none");
  } finally {
    await both(`ALTER TABLE is_gone RENAME TO ${schedule}`);
  }
});

/** Parts that cannot be read, and what is only told by the TypeScript API. */
export const settingsWithout = withScrydex(async (bench, scrydex) => {
  const { start, add, both, ask } = workbench(bench, scrydex);
  const { compare } = bench;
  scrydex.answer(well);
  await start();
  const card = await inForce(bench, "tcgdex");
  const place = named("tcgdex", card.profile_version, card.ingestion_unit_key);
  const without = async (table: string, run: () => Promise<void>) => {
    await both(`ALTER TABLE ${table} RENAME TO is_gone`);
    try {
      await run();
    } finally {
      await both(`ALTER TABLE is_gone RENAME TO ${table}`);
    }
  };
  const failed = async (name: string, location: string, failures: readonly string[]) => {
    const { native } = await ask(name, location);
    const own = native.json<Told>().readModelFailures;
    compare.note(name, own.join() === failures.join() ? null : `names ${own.join()}`);
    const isLeft = bench.native().log().includes("platform-api.native.no-room");
    compare.note(name, isLeft ? "found no room at the native host" : null);
  };
  await without(scopes, () => failed("without the scopes", place, ["integration-scopes"]));
  await without(jobs, () => failed("without the jobs", place, ["control-plane-overview"]));
  await without("catalog_source_observation_bulk_review_jobs", () => failed("without an impact", place, []));
  await without(versions, async () => {
    await failed("without the versions", settings, ["control-plane-overview", "provider-profiles"]);
    await ask("without the version it names", place, 500);
  });
  await failed("with all of it", place, []);
  await add(jobs, [job("half", 500, {}, { profileSnapshot: { providerKey: "tcgdex" } })]);
  await ask("a job with half a profile", settings, 200, true);
});
