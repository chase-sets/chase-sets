import { everyCaller, type Bench } from "./bench";
import { insert } from "./callers";
import { words } from "./catalog-fixtures";
import { others, own } from "./catalog-observations";
import { never, once, providers, sameHost, well, withScrydex } from "./catalog-readiness";
import { sides } from "./databases";
import type { Scrydex } from "./scrydex";

const path = "/source-observations/integration-control-plane/overview";
export const admin = "platform admin";
const versions = "catalog_provider_integration_profile_versions";
export const jobs = "catalog_source_observation_integration_durable_jobs";
const history = "catalog_scope_sync_count_history";

export type Row = Readonly<Record<string, unknown>>;
export const after = (n: number) => new Date(Date.UTC(2026, 2, 2, 3, 4, 5, 678) + n * 60_000).toISOString();

const card = "tcgdex:pokemon:single-card:source-observation-import";
const snapshot = (providerKey: string, more: Row = {}) => ({
  providerKey,
  profileKey: `${providerKey}-cards`,
  profileVersion: "v7",
  ingestionUnitKey: null,
  lifecycle: "active",
  connectorKind: "rest",
  connectorSourceVersion: null,
  sourceMappingFingerprint: "fingerprint",
  ...more,
});
export const job = (name: string, n: number, more: Row = {}, said: Row = {}): Row => ({
  job_id: `job_overview_${name}`,
  job_kind: "import",
  status: "completed",
  payload: {
    action: "import",
    scope: { provider: "tcgdex", language: "en", seriesId: "base", setId: "base1" },
    profileSnapshot: snapshot("tcgdex", { ingestionUnitKey: card }),
    ...said,
  },
  progress: { phase: "completed", completed: 2, total: 3, currentName: null, status: null },
  event_context: own,
  created_at: after(n),
  started_at: after(n + 1),
  completed_at: after(n + 2),
  updated_at: after(n + 3),
  ...more,
});
const outcome = (reason: string | null, more: Row = {}) => ({
  providerKey: "tcgdex",
  languageCode: "en",
  expansionId: "base1",
  status: reason === null ? "imported" : "failed",
  observed: 1,
  reapplied: 0,
  reason,
  ...more,
});
const result = (...outcomes: readonly Row[]) => ({
  requested: outcomes.length,
  imported: 1,
  observed: 2,
  reapplied: 0,
  skipped: 0,
  failed: outcomes.filter(({ status }) => status === "failed").length,
  outcomes,
});
const used = (count: number | null) => ({
  providerUsageEvidence: { actualRequestCount: count, pageCount: 2, cacheHitCount: 0, cacheMissCount: 1.5 },
});
const extension = (extensionFailure: unknown) => outcome("closed", { extensionFailure });

export const queued = { status: "queued", started_at: null, completed_at: null };
export const phase = (name: string) => ({
  progress: { phase: name, completed: 0, total: 0, currentName: null, status: null },
});

const stored: readonly Row[] = [
  job("told", 1, { result: result(outcome(null, used(3)), outcome(null, used(4))) }),
  job("some_without_usage", 2, { result: result(outcome(null, used(3)), outcome(null)) }),
  job("usage_without_a_count", 3, { result: result(outcome(null, used(null))) }),
  job("reasons", 4, {
    result: result(
      outcome(`  the   key api_key=hidden-1 and token: hidden-2, ${words}  `),
      outcome("see HTTPS://somebody:hidden-3@example.test/a/../b?token=hidden-4#there), and http://[half"),
      outcome("  "),
      outcome("see HTTPS://somebody:hidden-3@example.test/a/../b?token=hidden-4#there), and http://[half"),
      outcome("x".repeat(300)),
      outcome("one too many"),
    ),
    error_message: "The provider said no.",
  }),
  job("extension", 5, {
    result: result(
      extension({
        origin: "extension-reported",
        endpointCode: "invalid-response",
        responseShape: [{ stage: "somewhere", path: "hidden-5", issue: "missing", received: "text" }],
      }),
    ),
  }),
  job("extension_unknown", 6, { result: result(extension({ origin: "hidden-6", endpointCode: "hidden-7" })) }),
  job("failed", 7, { status: "failed", ...phase("failed"), error_message: "The provider said no." }),
  job("cancelled", 8, { status: "failed", error_message: "Operator cancelled provider import job." }),
  // Of a provider with several units, by its unit, by none, and by one that it doesn't have.
  job(
    "one_of_many",
    9,
    {},
    {
      profileSnapshot: null,
      scope: { provider: "scrydex", ingestionUnitKey: "scrydex:pokemon:single-card:source-observation-import" },
    },
  ),
  job("many", 10, {}, { profileSnapshot: null, scope: { provider: "scrydex", productId: "p", setName: "n" } }),
  job("another_unit", 11, {}, { profileSnapshot: snapshot("scryfall", { ingestionUnitKey: "no:such:unit:here" }) }),
  job("no_provider", 12, {}, { profileSnapshot: null, scope: { setName: ` ${words} ` } }),
  job(
    "again",
    13,
    { job_kind: "reapply" },
    {
      action: "reapply",
      reapplyProfileMode: "original-source-profile",
      profileSnapshot: null,
      syncRunId: "job_of_a_scope",
    },
  ),
  job("waits", 14, { ...queued, ...phase("queued") }),
  job("goes_on", 15, { status: "running", completed_at: null, claimed_until: "2090-01-02T03:04:05.678Z" }),
  job("left", 16, { status: "running", completed_at: null, ...phase("processing") }),
  job("same_time_a", 17, { created_at: after(1) }),
  job("same_time_b", 17, { created_at: after(1) }),
  job("text", 18, { result: JSON.stringify(JSON.stringify(result(outcome("why")))) }),
];

export const overview = (bench: Bench, scrydex: Scrydex) => {
  const it = providers(bench, scrydex, path);
  const { compare, databases, at } = bench;
  const add = async (table: string, rows: readonly Row[]) => {
    for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), table, row);
  };
  const ask = (name: string, query = "", relayed = false) =>
    compare.same(name, 200, at(`${path}${query}`, admin), { relayed, told: sameHost });
  return { ...it, add, ask };
};

/** Every caller, what may be asked for, and one check of Scrydex for both pages. */
export const asked = withScrydex(async (bench, scrydex) => {
  const { start, asks, ask } = overview(bench, scrydex);
  scrydex.answer(well);
  await start();
  const window = await ask("the window alone", "?provider-send-window=true");
  bench.compare.note(
    "the window alone",
    /^\{"providerSendWindow":\{[^{}]*\}\}$/u.test(window.native.text) ? null : "tells more",
  );
  asks("the window alone", never);
  await everyCaller(bench, "catalog.view", [["GET", path, 200]], sameHost);
  asks("every caller", once);
  await bench.compare.same("the other page", 200, bench.at(path.replace("overview", "readiness"), admin), {
    told: sameHost,
  });
  asks("the other page", never);
  for (const query of [
    "?audience=daily",
    "?audience=full",
    "?audience=Daily",
    "?audience=",
    "?audience=full&audience=daily",
    "?%61udience=daily",
    "?provider-send-window=false",
    "?provider-send-window=1&provider-send-window=true",
    "?provider-send-window=true&audience=daily",
  ])
    await ask(query, query);
});

/** The caller's jobs, and nobody else's. */
export const worked = withScrydex(async (bench, scrydex) => {
  const { start, add, ask } = overview(bench, scrydex);
  scrydex.answer(well);
  await start();
  await add(jobs, stored);
  await add(
    jobs,
    others.map(([name, event_context], n) => job(`of_another_${name}`, 40 + n, { event_context })),
  );
  await add(jobs, [job("sync", 45, { job_kind: "catalog-sync-scope" })]);
  for (const query of ["", "?audience=daily"]) {
    const { native } = await ask(`jobs${query}`, query);
    bench.compare.note(
      `jobs${query}`,
      /hidden-|of_another|_sync/u.test(native.text) ? "tells what is not theirs to see" : null,
    );
    const { activeJobs } = native.json<{ activeJobs: { items: unknown[]; completeness: string } }>();
    const is = `${activeJobs.items.length} ${activeJobs.completeness}`;
    bench.compare.note(`open jobs${query}`, is === "3 complete" ? null : `are ${is}`);
  }
  // More of them than are told: the last fifty, ten for each unit of the daily page, and fifty that go on.
  await add(
    jobs,
    Array.from({ length: 60 }, (_, n) => job(`more_${n}`, 100 + n, { ...queued, ...phase("queued") })),
  );
  for (const query of ["", "?audience=daily"]) {
    const { native } = await ask(`more jobs${query}`, query);
    const { activeJobs } = native.json<{ activeJobs: { completeness: string } }>();
    bench.compare.note(`more jobs${query}`, activeJobs.completeness === "incomplete" ? null : "are said to be all");
  }
});

/** What became of the profiles, and what was spent. */
export const kept = withScrydex(async (bench, scrydex) => {
  const { start, both, ask } = overview(bench, scrydex);
  scrydex.answer(well);
  await start();
  await ask("before anything");
  const audits: readonly (readonly [lifecycle: string, audit: Row | null])[] = [
    ["draft", { createdAt: after(1), createdByUserId: "usr_1", updatedAt: null, updatedByUserId: null }],
    ["test", { createdAt: after(2), createdByUserId: "usr_1", updatedAt: after(9), updatedByUserId: "usr_2" }],
    ["deprecated", { createdAt: after(3), createdByUserId: "usr_1", updatedAt: after(3), updatedByUserId: null }],
    ["retired", null],
    ["deprecated", {}],
  ];
  for (const [n, [lifecycle, audit]] of audits.entries())
    await both(
      `INSERT INTO ${versions} SELECT (jsonb_populate_record(one, jsonb_build_object(
          'profile_version', 'told-' || $1::text, 'lifecycle', $2::text, 'active', false,
          'authoring_audit_json', $3::jsonb))).*
        FROM ${versions} one WHERE provider_key = 'tcgplayer' ORDER BY one.profile_key, one.profile_version LIMIT 1`,
      [String(n), lifecycle, JSON.stringify(audit)],
    );
  await ask("profiles");
  await ask("profiles of the daily page", "?audience=daily");

  const evidence = { observedAt: after(1), expiresAt: after(2) };
  const spent: readonly (readonly [debit: Row, told: Row | null])[] = [
    [{}, { outcome: "complete", evidence }],
    [{ count_kind: "sealed" }, { outcome: "failed", evidence: null }],
    [{}, null],
    [{}, {}],
    [{}, { outcome: "hidden" }],
    [{}, { outcome: "complete", evidence: { observedAt: "2090-01-02T03:04:05.678Z", expiresAt: after(2) } }],
    [{ recorded_at: "2090-01-02T03:04:05.678Z" }, { outcome: "complete", evidence }],
    [{ recorded_at: "2026-03-02T03:04:05.678901Z" }, { outcome: "acquiring", evidence }],
    ...Array.from({ length: 52 }, () => [{}, null] as const),
  ];
  const keep = `INSERT INTO ${history} (event_id, account_slot, event_kind, quote_id, query_key, debit_id, count_kind,
      payload, recorded_at)
    SELECT $1, max(account_slot), $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz FROM ${history} WHERE event_kind = 'usage'`;
  const spend = async (from: number, to: number) => {
    for (const [n, [debit, told]] of spent.slice(from, to).entries()) {
      const id = `spent-${from + n}`;
      const { count_kind = "cards", recorded_at = after(n) } = debit;
      await both(keep, [id, "debit", `quote-${id}`, `query-${id}`, null, count_kind, "{}", recorded_at]);
      if (told)
        await both(keep, [
          `${id}-told`,
          "result",
          `quote-${id}`,
          null,
          id,
          count_kind,
          JSON.stringify(told),
          recorded_at,
        ]);
    }
  };
  await spend(0, 8);
  const { native } = await ask("credits");
  const { providerReadiness } = native.json<{
    providerReadiness: { providers: { providerKey: string; countSpend?: unknown[] }[] };
  }>();
  const told = providerReadiness.providers.find(({ providerKey }) => providerKey === "scrydex")?.countSpend?.length;
  bench.compare.note("credits", told === 5 ? null : `are told of ${told} requests`);
  await spend(8, spent.length);
  await ask("more credits than are told");
});

/** What only the TypeScript API tells as it is stored, and what neither can read. */
export const odd = withScrydex(async (bench, scrydex) => {
  const { start, add, both, same, ask } = overview(bench, scrydex);
  scrydex.answer(well);
  await start();
  await add(jobs, [job("half", 500, {}, { profileSnapshot: { providerKey: "tcgdex" } })]);
  await ask("a job with half a profile", "", true);
  await both(`DELETE FROM ${jobs} WHERE job_id = 'job_overview_half'`);
  await add(jobs, [job("cut", 501, { result: result(outcome(`${"x".repeat(239)}\u{1F600}`)) })]);
  await ask("a reason that is cut within a character", "", true);
  await both(`DELETE FROM ${jobs} WHERE job_id = 'job_overview_cut'`);
  await ask("neither of them");
  await both(`UPDATE ${versions} SET active = false WHERE provider_key = 'tcgdex'`);
  await same("no version of TCGdex in force", 500);
  await both(`UPDATE ${versions} SET active = true WHERE provider_key = 'tcgdex' AND lifecycle = 'active'`);
});
