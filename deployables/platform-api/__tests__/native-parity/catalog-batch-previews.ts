import { createHash } from "node:crypto";
import { everyCaller, type Bench } from "./bench";
import { working } from "./catalog-daily";
import { after, job, jobs, type Row } from "./catalog-overview";
import { sameHost, staging, well, withScrydex } from "./catalog-readiness";
import { sides } from "./databases";
import type { Reply, Scrydex } from "./scrydex";

const path = "/scope-sync-batches/preview";
const admin = "platform admin";
export const versions = "catalog_provider_integration_profile_versions";
export const mapped = "catalog_provider_scope_mappings";
const games = { pokemon: "3", magic: "1", yugioh: "2", "one-piece": "68", lorcana: "71" } as const;
type Game = keyof typeof games;

export type Told = Readonly<{
  status: string;
  planFingerprint: string;
  counts: Readonly<{ scopes: number }>;
  blockers: readonly Readonly<{ code: string }>[];
  excludedScopes?: readonly unknown[];
  alreadyImportedScopes: number;
  samples: readonly Readonly<{ profileVersions: readonly Readonly<{ unitKey: string; profileKey: string }>[] }>[];
}>;

export const id = (name: string) => `csr_batch_${name}`;
const record = (name: string, game: Game, kind: string, more: Row = {}): Row => ({
  scope_record_id: id(name),
  product_domain: game,
  scope_kind: kind,
  reference_type_key: kind,
  reference_record_id: `ref_batch_${name}`,
  reference_record_key: `batch-${name}`,
  name: `Batch ${name}`,
  language_editions: ["en"],
  lifecycle_status: "active",
  updated_at: "2026-03-02T03:04:05.678901Z",
  ...(kind === "product-line" ? {} : { product_line_scope_record_id: id(`${game}_line`) }),
  ...more,
});
export const names = Object.keys(games) as readonly Game[];
export const records: readonly Row[] = [
  ...names.flatMap((game) => [record(`${game}_line`, game, "product-line"), record(`${game}_set`, game, "set")]),
  record("series", "pokemon", "series"),
  record("expansion", "pokemon", "expansion", { language_editions: ["en", "ja"] }),
  record("alone", "pokemon", "set"),
  // It is mapped to nobody but whose requests are paid for.
  record("paid", "one-piece", "set"),
  record("draft", "one-piece", "set", { lifecycle_status: "draft" }),
  // Their providers have nothing like them: all of them, and all but one.
  record("without", "lorcana", "set"),
  record("partly", "lorcana", "set"),
  // It is mapped to nobody whose sets have to be looked up first.
  record("free", "magic", "set"),
  // Upper case sorts apart from lower case in one of two ways.
  record("Upper", "magic", "set"),
];

export type Stored = Readonly<{ provider_key: string; unit: string }>;
export const game = (unit: string) => {
  const [, own] = unit.split(":");
  return own === "mtg" ? "magic" : own;
};
export const mapping = ({ provider_key, unit }: Stored, scope: string, n: number, more: Row = {}): Row => ({
  mapping_id: `psm_batch_${scope}_${n}`,
  scope_record_id: id(scope),
  provider_key,
  unit_key: unit,
  confidence: "exact",
  review_status: n % 2 ? "accepted" : "auto-accepted",
  policy_version: "provider-scope-mapping-v1",
  language_coordinates: { languageCode: "en" },
  proposed_at: after(n),
  updated_at: `2026-03-02T03:04:${String(10 + n)}.123456Z`,
  ...(provider_key === "tcgplayer"
    ? { product_line_id: games[game(unit) as Game], set_name: `Batch ${scope}` }
    : { set_id: "OP01", series_id: "base", set_name: `Batch ${scope}` }),
  ...more,
});

export const observed = "catalog_provider_scope_observations";
/** The sets a marketplace lists: that of each game, and these. */
export const listed = (own: readonly Stored[], ...more: readonly string[]) =>
  own
    .filter(({ provider_key }) => provider_key === "tcgplayer")
    .flatMap(({ unit }) =>
      [`${game(unit)}_set`, ...more].map((scope) => ({
        provider_key: "tcgplayer",
        unit_key: unit,
        scope_kind: "set",
        source_query_kind: "set-names",
        language_code: "en",
        external_id: `Batch ${scope}`,
        label: `B: Batch ${scope}`,
        parents: [games[game(unit) as Game]],
        metadata: {
          productLineId: games[game(unit) as Game],
          setNameId: `9${scope.length}`,
          active: true,
          grantId: "g",
          cleanSetName: `Batch ${scope}`,
        },
        observation_hash: "h",
        scan_id: "s",
        scanned_at: after(1),
      })),
    );

export const chosen = (...of: readonly string[]) => ({ selection: { mode: "ids", scopeRecordIds: of.map(id) } });
const matching = (query: unknown) => ({ selection: { mode: "matching-scope", query } });

export const previews = (bench: Bench, scrydex: Scrydex) => {
  const it = working(bench, scrydex);
  const { compare, at } = bench;
  const asking = (body: unknown) => at(path, admin, { method: "POST", body });
  const told = (name: string, body: unknown, status = 200, relayed = false) =>
    compare.same(name, status, asking(body), { relayed, told: sameHost });
  /** The preview, with what `is` says of it. */
  const ask = async (name: string, body: unknown, is?: (told: Told) => string | null) => {
    const { native } = await told(name, body);
    if (native.status !== 200) return null;
    const own = native.json<Told>();
    compare.note(name, is?.(own) ?? null);
    return own;
  };
  const askApart = async (name: string, body: unknown, typescript: number, native: number, is?: string) => {
    for (const side of sides) {
      const status = side === "native" ? native : typescript;
      const answer = await compare.alone(name, side, asking(body), "front", status);
      if (side === "native" && is && !answer.text.includes(is)) compare.note(name, `is told ${answer.text}`);
    }
  };
  const units = async () => {
    const { rows } = await bench.databases.on("typescript", "catalog").query<Stored>(
      `SELECT DISTINCT provider_key, ingestion_unit_key AS unit FROM ${versions}
        WHERE active ORDER BY 1, 2`,
    );
    return rows;
  };
  return { ...it, daily: it.ask, told, ask, askApart, units };
};

const is =
  (status: string, more: (told: Told) => boolean = () => true) =>
  (told: Told) =>
    told.status === status && more(told) ? null : `is ${told.status}, ${JSON.stringify(told).slice(0, 400)}`;
const stopped = (code: string) => is("blocked", ({ blockers }) => blockers.some((one) => one.code === code));

/** Scopes of every game, with their mappings and without, and what a batch may ask of its providers. */
export const batchPreviews = withScrydex(async (bench, scrydex) => {
  const { start, add, both, asks, ask, askApart, told, units } = previews(bench, scrydex);
  const { compare } = bench;
  scrydex.answer(well);
  await start();
  await both("DELETE FROM catalog_scope_records");
  await both(`DELETE FROM ${mapped}`);
  await add("catalog_scope_records", records);
  await everyCaller(bench, "catalog.manage", [["POST", path, 200, { body: chosen() }]]);
  asks("nothing chosen", { typescript: 0, native: 0 });

  const every = names.map((one) => `${one}_set`);
  await ask("sets that nobody mapped", chosen(...every), stopped("mapping-missing"));
  for (const one of names) await ask(`the line of ${one}`, chosen(`${one}_line`));

  const own = await units();
  const isPaid = ({ provider_key }: Stored) => provider_key === "scrydex";
  const sets = own.flatMap((one, n) => [
    mapping(one, `${game(one.unit)}_set`, n),
    ...(game(one.unit) === "pokemon" ? [mapping(one, "expansion", n), mapping(one, "series", n)] : []),
    ...(game(one.unit) === "magic" ? [mapping(one, "Upper", n), mapping(one, "magic_line", n)] : []),
    ...(game(one.unit) === "one-piece" ? [mapping(one, "draft", n)] : []),
    ...(game(one.unit) === "one-piece" && isPaid(one) ? [mapping(one, "paid", n)] : []),
  ]);
  const none = { disposition: "no-equivalent", disposition_reason: "Not sold there." };
  const lorcana = own.filter(({ unit }) => game(unit) === "lorcana");
  await add(mapped, [
    ...sets,
    ...lorcana.map((one, n) => mapping(one, "without", n, none)),
    ...lorcana.map((one, n) => mapping(one, "partly", n, n ? none : {})),
    // One that waits for an operator does not count.
    ...own
      .filter(({ unit }) => game(unit) === "pokemon")
      .slice(0, 1)
      .map((one, n) => mapping(one, "alone", n, { review_status: "proposed" })),
  ]);
  for (const side of sides) scrydex.asked(side);
  const paid = new Set(own.filter(isPaid).map(({ unit }) => game(unit)));
  for (const one of names) await ask(`the set of ${one}`, chosen(`${one}_set`));
  const asked = scrydex.asked("native").length;
  compare.note("the sets", asked === paid.size ? null : `asked Scrydex ${asked} times for ${paid.size} games`);

  const all = records.map(({ scope_record_id }) => String(scope_record_id).slice(id("").length));
  await ask(
    "everything",
    chosen(...all, "nothing", all[0]!),
    is("blocked", ({ counts }) => counts.scopes > 12),
  );
  await ask(
    "a scope without work",
    chosen("without"),
    is("empty", ({ excludedScopes }) => excludedScopes?.length === 1),
  );
  await ask("some without work", chosen("without", "partly", "lorcana_set"));
  await ask("one that is no longer active", chosen("draft"), stopped("scope-inactive"));
  for (const query of [
    { productDomain: "pokemon" },
    { productDomain: " Pokemon ", scopeKind: "set", languageCode: "JA" },
    { productDomain: "pokemon", languageCode: "ja" },
    { productDomain: "magic", scopeKind: "product-line", languageCode: "ja" },
    { productDomain: "mtg" },
    { scopeKind: "expansion", languageCode: "en" },
    { languageCode: " " },
    {},
    null,
  ])
    await ask(`what matches ${JSON.stringify(query)}`, matching(query));

  await add(observed, listed(own, "expansion", "without"));
  await ask("sets the marketplace lists", chosen(...all));

  const limits = (budget: unknown, more: Row = {}) => ({ ...chosen(...every), budget, ...more });
  const some = {
    maxScopesPerTurn: 25,
    defaultProviderConcurrency: 2,
    providerConcurrency: { " Scrydex ": 3, tcgdex: 1 },
    providerFailureThreshold: 9,
  };
  for (const [name, body] of Object.entries({
    "no limits": limits({}),
    "null for limits": limits(null),
    "some limits": limits(some),
    "limits of requests": limits({ ...some, providerRequestLimits: { tcgdex: 0, scryfall: 1, 2: 5, 1: 5 } }),
    "a limit of credits": limits({ creditedProviderRequestLimits: { scrydex: 1_000_000 } }),
    "no credits": limits({ creditedProviderRequestLimits: { scrydex: 0 } }),
    again: limits(some, { importAgain: true }),
    "not again": limits(some, { importAgain: false, more: "is not read" }),
  }))
    await ask(name, body);

  // What a request may not be. The TypeScript fails, and this says why.
  for (const [name, body] of Object.entries({
    "no object": [],
    "no selection": {},
    "another mode": { selection: { mode: "all" } },
    "ids that are none": { selection: { mode: "ids", scopeRecordIds: "csr" } },
    "a blank id": { selection: { mode: "ids", scopeRecordIds: [" "] } },
    "another kind": matching({ scopeKind: "card" }),
    "again as a text": { ...chosen(), importAgain: "true" },
    "too many scopes a turn": { ...chosen(), budget: { maxScopesPerTurn: 26 } },
    "half a scope": { ...chosen(), budget: { maxScopesPerTurn: 1.5 } },
    "a limit below none": { ...chosen(), budget: { providerRequestLimits: { tcgdex: -1 } } },
  }))
    await askApart(name, body, 500, 400, "validation_failed");
  await askApart("no JSON", "{", 500, 400);

  // More than are planned here.
  await add(
    "catalog_scope_records",
    Array.from({ length: 251 }, (_, n) => record(`many_${n}`, "yugioh", "series", { lifecycle_status: "draft" })),
  );
  const many = Array.from({ length: 251 }, (_, n) => `many_${n}`);
  await ask(
    "as many as are planned here",
    chosen(...many.slice(1)),
    is("blocked", ({ counts }) => counts.scopes === 250),
  );
  await told("one more", chosen(...many), 200, true);
  await both("DELETE FROM catalog_scope_records WHERE scope_record_id LIKE 'csr\\_batch\\_many\\_%'");
});

const imported = (count: number) => (told: Told) =>
  told.alreadyImportedScopes === count
    ? null
    : `has ${told.alreadyImportedScopes} scopes that were imported: ${JSON.stringify(told)}`;

/** What keeps a unit out beside its profile and its scope, and sets that were imported already. */
export const batchGates = withScrydex(async (bench, scrydex) => {
  const { start, add, both, daily, ask, askApart, told, own: address, without } = previews(bench, scrydex);
  const { compare, databases } = bench;
  const every = chosen(...names.map((one) => `${one}_set`));
  const refused = (status: number, headers: Readonly<Record<string, string>> = {}): Reply => ({
    status,
    headers,
    text: '{"message":"written by the stand-in"}',
  });
  const credits = (left: number): Reply => ({
    status: 200,
    text: JSON.stringify({
      data: {
        period_start: "2020-01-01T00:00:00Z",
        period_end: "2120-02-01T00:00:00Z",
        overage_credits_consumed: 0,
        credits_remaining: left,
        total_credits_consumed: 1_000 - left,
      },
    }),
  });
  for (const [name, reply, code] of [
    ["few credits", credits(100), null],
    ["no credits", credits(0), "scope-planning-blocked"],
    ["an unknown key", refused(401), "scope-planning-blocked"],
    ["a key without rights", refused(403), "scope-planning-blocked"],
    ["too many requests", refused(429, { "retry-after": "7" }), "credited-provider-estimate-unavailable"],
    ["a server that is down", refused(503), "credited-provider-estimate-unavailable"],
  ] as const) {
    scrydex.answer(reply);
    await start();
    const { native } = await told(name, every);
    compare.note(name, native.text.includes("stand-in") ? "tells what Scrydex wrote" : null);
    if (code) compare.note(name, native.status === 200 ? stopped(code)(native.json<Told>()) : null);
    // The account is looked at once more for the plan, unless the first look keeps every unit out.
    const asked = scrydex.asked("native").length;
    const expected = code === "scope-planning-blocked" ? 1 : 2;
    compare.note(name, asked === expected ? null : `asked Scrydex ${asked} times, not ${expected}`);
    scrydex.asked("typescript");
  }

  scrydex.answer(well);
  for (const settings of [
    { CATALOG_INTEGRATION_CONTROL_PLANE_MODE: "read-only" },
    { CATALOG_INTEGRATION_PROVIDER_API_EMERGENCY_STOP: "scrydex", CATALOG_INTEGRATION_IMPORTS_DISABLED: "scryfall" },
    {
      CATALOG_INTEGRATION_DISABLED_PROVIDER_ADAPTERS: "tcgdex",
      CATALOG_INTEGRATION_IMPORT_UNITS_DISABLED: "tcgplayer:mtg:single-card:source-observation-import",
    },
    { CATALOG_INTEGRATION_WORKER_MODE: "disabled", CATALOG_INTEGRATION_IMPORTS_DISABLED: "all" },
  ] as readonly Readonly<Record<string, string>>[]) {
    await start(settings);
    await ask(`with ${Object.keys(settings).join()}`, every, stopped("scope-planning-blocked"));
  }

  await start();
  const { rows } = await databases.on("typescript", "catalog").query<{
    unit: string;
  }>(`SELECT ingestion_unit_key AS unit FROM ${versions} WHERE provider_key = 'tcgdex' AND active`);
  await both(`UPDATE ${versions} SET active = false WHERE provider_key = 'tcgdex'`);
  await ask("no version of TCGdex in force", chosen("pokemon_set"));
  await both(`UPDATE ${versions} SET active = true WHERE provider_key = 'tcgdex' AND lifecycle = 'active'`);
  compare.note("TCGdex", rows.length === 1 ? null : `has ${rows.length} versions in force`);

  // A set that was imported already, whichever page asked for it.
  await ask("nothing imported", every, imported(0));
  const page = await daily("a set to import", `/catalog/scopes/${id("paid")}`);
  const { units: planned } = page?.readModel.catalogSync.preview ?? { units: [] };
  const first = planned.find(({ providerKey, eligibility }) => providerKey === "scrydex" && eligibility === "eligible");
  compare.note("a set to import", first ? null : "is planned with nobody");
  // The page asks for one kind of product, and a batch for all of them in the same way.
  const whole = await ask("a set to import, in a batch", chosen("paid"), imported(0));
  const selected = (whole?.samples[0]?.profileVersions ?? []).map(({ unitKey, profileKey }) => ({
    unitKey,
    childExecutionScope: { ...first?.childExecutionScope, ingestionUnitKey: unitKey, profileKey },
  }));
  compare.note("a set to import", selected.length > 1 ? null : `is of ${selected.length} kinds`);
  const settled = job("batch_settled", 1, {}, { action: "import" });
  await add(jobs, [settled, job("batch_goes_on", 2, { status: "queued", started_at: null, completed_at: null })]);
  const key = (productForm: string | null, languageCode: string | null) =>
    createHash("sha256")
      .update(
        JSON.stringify({
          languageCode,
          productDomain: "one-piece",
          productForm,
          reference: id("paid"),
          referenceKind: "set",
        }),
      )
      .digest("hex");
  const state = (form: boolean, language: string | null, more: Row = {}) =>
    selected.map(({ unitKey, childExecutionScope }) => ({
      scope_key: key(form ? unitKey.split(":")[2]! : null, language),
      provider_key: "scrydex",
      unit_key: unitKey,
      product_domain: "one-piece",
      display_name: "Scrydex",
      role: "primary",
      requirement: "required",
      child_execution_scope: childExecutionScope,
      state: "settled",
      last_job_id: settled.job_id,
      updated_at: after(4),
      ...more,
    }));
  const alone = chosen("paid");
  const states = "catalog_scope_sync_state";
  await add(states, state(true, "en"));
  await ask("a set that was imported", alone, imported(1));
  await ask("it, chosen by its language", matching({ productDomain: "one-piece", languageCode: "en" }), imported(1));
  await ask("it, to be imported again", { ...alone, importAgain: true }, imported(1));
  // The latest that is stored for it counts, under whichever key.
  await add(states, state(false, null, { last_job_id: "job_overview_batch_goes_on", updated_at: after(5) }));
  await ask("one that is under way since", alone, imported(0));
  await both(`UPDATE ${states} SET updated_at = '2026-01-02T03:04:05Z' WHERE last_job_id LIKE '%goes_on'`);
  await ask("one that was under way before", alone, imported(1));
  await both(`UPDATE ${states} SET child_execution_scope = '{}'`);
  await ask("one that was imported another way", alone, imported(0));
  await both(`UPDATE ${states} SET state = 'stale'`);
  await ask("one that is out of date", alone, imported(0));

  // A check that cannot be kept.
  const authority = "catalog_scope_sync_count_usage_authority";
  await without(authority, () => askApart("a check that cannot be kept", chosen("one-piece_set"), 200, 500));
  await start();
  // One request holds no more than one connection.
  const small = { DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" };
  await bench.restart({ ...staging, ...address, ...small });
  await ask("with one connection", every);
  for (const side of sides) scrydex.asked(side);
  await bench.restart(address);
  await told("without a key of Scrydex", chosen("pokemon_set"), 200, true);
  compare.note("without a key", scrydex.asked("native").length === 0 ? null : "asked Scrydex");
});
