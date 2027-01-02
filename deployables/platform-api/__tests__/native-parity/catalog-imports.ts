import type { Bench } from "./bench";
import { accounts, insert } from "./callers";
import { words } from "./catalog-fixtures";
import { others, own } from "./catalog-observations";
import { readable } from "./compare";
import { sides } from "./databases";
import { ended, goingOn, jobId, uncounted, type Store } from "./job-streams";
import type { Woken } from "./woken";

type Row = Readonly<Record<string, unknown>>;

const admin = "platform admin";
const all = "/source-observations";
export const jobs = "catalog_source_observation_integration_durable_jobs";
/** Times that follow each other, so that no list is left to choose an order. */
export const after = (n: number) => new Date(Date.UTC(2026, 2, 2, 3, 4, 5, 678) + n * 60_000).toISOString();
const [longAgo, farAhead] = ["2020-01-02T03:04:05.678Z", "2090-01-02T03:04:05.678Z"];

export const addTo = async ({ databases }: Bench, table: string, rows: readonly Row[]) => {
  for (const side of sides) for (const row of rows) await insert(databases.on(side, "catalog"), table, row);
};
/** JSON in a text of JSON, as an older release stored it. */
const twice = (value: unknown) => JSON.stringify(JSON.stringify(value));
export const named = (name: string) => `job_import_${name}`;

const progress = (phase: string, more: Row = {}) => ({
  phase,
  completed: 1,
  total: 3,
  currentName: words,
  status: null,
  ...more,
});
const outcome = (status: string, more: Row = {}) => ({
  providerKey: "tcgdex",
  languageCode: "en",
  expansionId: `set-${status}`,
  status,
  observed: 0,
  reapplied: 0,
  reason: null,
  ...more,
});
/** An import that a set failed of, one was done of and one was left out of. */
const mixed = {
  requested: 3,
  imported: 1,
  observed: 7,
  reapplied: 0,
  skipped: 1,
  failed: 1,
  outcomes: [outcome("imported", { observed: 7 }), outcome("failed", { reason: words }), outcome("skipped")],
};
export const whole = { ...mixed, failed: 0, outcomes: [mixed.outcomes[0], mixed.outcomes[2]] };

export const waits = { status: "queued", progress: progress("queued", { completed: 0 }) };
export const live = { claim_owner_id: "worker", claimed_until: farAhead, attempt_count: 3, started_at: after(500) };
const lost = { ...live, claimed_until: longAgo };
export const done = {
  status: "completed",
  progress: progress("completed"),
  started_at: after(500),
  completed_at: after(501),
};
export const failed = {
  ...done,
  status: "failed",
  progress: progress("failed"),
  result: mixed,
  error_message: "The provider said no.",
};
const cancelled = { ...failed, result: null, error_message: "Operator cancelled provider import job." };

const scope = { provider: " tcgdex ", language: "en", setId: "base1", seriesId: " ", productId: null };
export const job = (name: string, n: number, more: Row = {}, said: Row = {}): Row => ({
  job_id: named(name),
  job_kind: "import",
  status: "running",
  payload: { action: "import", scope, profileSnapshot: { providerKey: "tcgdex", note: words }, ...said },
  progress: progress("processing"),
  event_context: own,
  created_at: after(n),
  updated_at: after(n + 1),
  ...more,
});
const extension = (name: string, n: number, more: Row = {}, said: Row = {}) =>
  job(
    name,
    n,
    { job_kind: "extension-set-names", ...more },
    {
      scope: { provider: "tcgplayer", ingestionUnitKey: "sets", execution: "extension-set-names", setName: " a " },
      ...said,
    },
  );
const sealed = { scope: { provider: "tcgplayer", execution: "extension-sealed-products", setName: " a " } };

const unit = (key: string, setId: string, more: Row = {}) => ({
  providerKey: "tcgdex",
  unitKey: key,
  profileKey: "cards",
  profileVersion: "v1",
  displayName: `Cards ${words}`,
  role: "primary",
  requirement: "required",
  childExecutionScope: { ...scope, setId },
  ...more,
});
export const link = (key: string, childJobId: string | null, state: string, more: Row = {}) => ({
  ...{ providerKey: "tcgdex", unitKey: key, profileKey: "cards", profileVersion: "v1", displayName: key },
  childExecutionScope: { ...scope },
  childJobId,
  syncRunLinkState: state,
  errorMessage: null,
  ...more,
});
export const sync = (
  name: string,
  n: number,
  links: readonly unknown[] | null,
  more: Row = {},
  said: Row = {},
): Row => ({
  job_id: named(name),
  job_kind: "catalog-sync-scope",
  status: "completed",
  payload: {
    scope: { productDomain: "pokemon", productForm: "single", reference: { kind: "set", scopeRecordId: "csr_seen" } },
    selectedUnits: [unit("cards", "base1", { profileContentDigest: "digest" }), unit("more", "base2")],
    preview: { units: [], note: words },
    idempotencyKey: name,
    ...said,
  },
  progress: progress("completed"),
  result: links && { childJobs: links },
  event_context: own,
  created_at: after(n),
  updated_at: after(n + 1),
  ...more,
});

const attached = "attached-to-child-payload";
const seen: readonly (readonly [status: number, row: Row])[] = [
  [200, job("waits", 1, waits)],
  [200, job("live", 2, { ...live, result: mixed })],
  [200, job("lost", 3, lost)],
  [200, job("unclaimed", 4)],
  [200, job("between_turns", 5, { status: "queued", claimed_until: farAhead })],
  [200, job("between_turns_lost", 6, { status: "queued" })],
  [200, job("said_done", 7, { ...live, progress: progress("completed"), result: whole })],
  [200, job("said_failed", 8, { ...live, progress: progress("failed") })],
  [200, job("done", 9, { ...done, result: whole })],
  [200, job("partial", 10, { ...done, result: mixed })],
  [200, job("done_without_result", 11, done)],
  [200, job("failed", 12, failed)],
  [200, job("cancelled", 13, cancelled)],
  [
    200,
    job(
      "reapply",
      14,
      { job_kind: "reapply", ...live },
      { action: "reapply", reapplyProfileMode: "original-source-profile", syncRunId: "job_a" },
    ),
  ],
  [200, job("other_mode", 15, waits, { reapplyProfileMode: "?", profileSnapshot: null })],
  [
    200,
    job("text", 16, {
      ...failed,
      payload: twice({ action: "import", scope }),
      progress: twice(progress("failed")),
      result: twice(mixed),
      event_context: twice(own),
    }),
  ],
  [200, extension("names", 17, { ...lost, progress: progress("waiting-for-extension") })],
  [200, extension("names_wait", 18, waits)],
  [200, extension("sealed", 19, { ...lost, job_kind: "extension-sealed-products" }, sealed)],
  [200, job("told_to_the_extension", 20, { ...lost, progress: progress("waiting-for-extension") })],
  [200, job("of_unit", 23, { ...done, result: whole }, { scope: { ...scope, ingestionUnitKey: " cards " } })],
  [
    404,
    job(
      "of_unit_of_user",
      24,
      { ...done, event_context: others[0][1] },
      { scope: { ...scope, ingestionUnitKey: "cards" } },
    ),
  ],
  [404, job("other_kind", 21, { job_kind: "promote" })],
  [404, sync("sync", 22, null)],
  ...others.map(([whose, event_context], n) => [404, job(`of_${whose}`, 30 + n, { event_context })] as const),
];

const links = [link("cards", named("done"), attached), link("more", named("live"), attached, { errorMessage: words })];
const runs: readonly (readonly [status: number, row: Row])[] = [
  [200, sync("run", 40, links)],
  [200, sync("run_waits", 41, null, { status: "queued" })],
  [200, sync("run_failed", 42, [], { status: "failed", error_message: words })],
  [
    200,
    sync("run_reused", 43, [
      link("cards", named("waits"), "reused-active-child-job"),
      link("more", named("of_user"), "reused-settled-child-job"),
    ]),
  ],
  [
    200,
    sync("run_refused", 44, [
      link("cards", null, "child-enqueue-failed", { errorMessage: words }),
      link("more", named("cancelled"), attached),
    ]),
  ],
  [200, sync("run_cancelled", 45, [link("cards", named("cancelled"), attached)])],
  [200, sync("run_partial", 46, [link("cards", named("done"), attached), link("more", named("partial"), attached)])],
  [200, sync("run_short", 47, [link("cards", named("done"), attached)])],
  [200, sync("run_done", 48, [link("cards", named("done"), attached), link("more", named("done"), attached)])],
  [
    200,
    sync("run_of_missing", 49, [
      link("cards", "job_gone", attached),
      link("more", named("of_account"), attached),
      link("else", named("lost"), attached),
    ]),
  ],
  [
    200,
    sync("run_of_one_job", 51, [
      link("cards", named("of_unit"), attached),
      link("more", named("of_unit"), attached, { errorMessage: words }),
    ]),
  ],
  [200, sync("run_of_other_units", 52, [link("more", named("of_unit"), attached)])],
  [
    200,
    sync("run_of_one_settled", 53, [
      link("cards", named("of_unit"), "reused-settled-child-job"),
      link("more", named("of_unit"), "reused-settled-child-job"),
    ]),
  ],
  [
    200,
    sync("run_of_another_user", 54, [
      link("cards", named("of_unit"), attached),
      link("more", named("of_unit_of_user"), "reused-settled-child-job"),
    ]),
  ],
  [200, sync("run_text", 50, null, { result: twice({ childJobs: links }), event_context: twice(own) })],
  ...others.map(
    ([whose, event_context], n) => [404, sync(`run_of_${whose}`, 60 + n, links, { event_context })] as const,
  ),
  [404, job("done", 9)],
];

/** What an operator's imports and syncs have come to. */
export async function told(bench: Bench) {
  const { compare, at } = bench;
  const ask = (path: string, status = 200) => compare.same(path, status, at(path, admin));
  const active = `${all}/integration-jobs/active`;
  await ask(active);
  await addTo(
    bench,
    jobs,
    [...seen, ...runs.slice(0, -1)].map(([, row]) => row),
  );
  await ask(active);
  for (const [status, row] of seen) {
    await ask(`${all}/integration-jobs/${String(row.job_id)}`, status);
    if (status === 404) await ask(`${all}/integration-jobs/${String(row.job_id)}/events`, 404);
  }
  for (const [status, row] of runs) await ask(`${all}/catalog-sync-scope/runs/${String(row.job_id)}`, status);
  for (const one of ["nothing", "a%20b", "ACTIVE", "evidence"]) {
    await ask(`${all}/integration-jobs/${one}`, 404);
    await ask(`${all}/catalog-sync-scope/runs/${one}`, 404);
  }
  await ask(`${all}/bulk-jobs/nothing/events`, 404);
  // More of them than are told.
  const many = Array.from({ length: 45 }, (_, n) => job(`many_${n}`, 100 + n, waits));
  await addTo(bench, jobs, many);
  const { native } = await ask(active);
  const { completeness, count } = native.json<{ completeness: string; count: number }>();
  compare.note("many imports", completeness === "incomplete" && count === 50 ? null : `${count} are ${completeness}`);
  await forget(bench, "job_import_many_%");
}

const forget = async ({ databases }: Bench, like: string) => {
  for (const side of sides)
    await databases.on(side, "catalog").query(`DELETE FROM ${jobs} WHERE job_id LIKE $1`, [like]);
};
const forgotten = (table: string): Store["beside"] => ({
  begin: async () => undefined,
  end: async () => undefined,
  forget: (db) => db.query(`DELETE FROM ${table} WHERE payload->>'note' = 'watched'`),
});
const watched: readonly Store[] = [
  {
    name: "import",
    context: "catalog",
    table: "catalog_source_observation_integration_job",
    jobs,
    idOf: jobId,
    path: (of) => `${all}/integration-jobs/${of}/events`,
    by: admin,
    owned: () => ({
      job_kind: "import",
      payload: { action: "import", scope, note: "watched" },
      progress: progress("processing"),
      claimed_until: farAhead,
      event_context: own,
    }),
    beside: forgotten(jobs),
  },
  {
    name: "review of many",
    context: "catalog",
    table: "catalog_source_observation_bulk_review_job",
    idOf: jobId,
    path: (of) => `${all}/bulk-jobs/${of}/events`,
    by: admin,
    owned: () => ({
      job_kind: "promote",
      payload: { action: "promote", selectionMode: "ids", observationIds: [], scope: {}, note: "watched" },
      event_context: own,
    }),
    beside: forgotten("catalog_source_observation_bulk_review_jobs"),
  },
];

/** Those, and reviews of many, followed as they go on. */
export async function streams(bench: Bench) {
  for (const store of watched) {
    await ended(bench, store);
    await goingOn(bench, store, `account:${accounts.platform}:user:${own.audit.performedByUserId}`);
  }
  await uncounted(bench, watched);
}

let asked = 0;
const request = (name: string, generation: number, more: Row = {}): Row => ({
  job_id: named(name),
  generation,
  execution_key: `key ${name}`,
  request_id: `00000000-0000-4000-8000-${String(++asked).padStart(12, "0")}`,
  product_line_id: 3,
  created_at: after(generation),
  ...more,
});
const closed = { closed_at: after(9), deadline: after(8) };

const paid = { scope: { provider: " Scrydex ", setId: "sv1" }, profileSnapshot: { providerKey: "scrydex" } };
const [cancel, retry, resume] = ["cancel", "retry", "resume"] as const;
type Step = readonly [command: string, status: number];
/** Each import with what is asked for it, one after the other. */
const changed: readonly (readonly [row: Row, ...steps: Step[]])[] = [
  [job("c_waits", 1, waits), [cancel, 202], [cancel, 202], [resume, 409], [retry, 202], [retry, 202]],
  [job("c_live", 2, { ...live, result: mixed }), [retry, 202], [resume, 202], [cancel, 202]],
  [job("c_lost", 3, { ...lost, result: mixed }), [cancel, 202]],
  [job("c_done", 4, { ...done, result: whole }), [cancel, 409], [resume, 409], [retry, 409]],
  [job("c_failed", 5, failed), [cancel, 409], [resume, 409], [retry, 202], [cancel, 202], [retry, 202]],
  [job("r_partial", 6, { ...done, result: mixed }, { syncRunId: named("sync_of") }), [retry, 202]],
  [job("r_failed_early", 7, { ...failed, result: null }, { syncRunId: named("sync_of") }), [retry, 202]],
  [job("r_lost", 8, { ...lost, result: mixed }, { syncRunId: named("sync_of") }), [retry, 202], [resume, 202]],
  [job("r_text", 9, { ...lost, result: twice(mixed), progress: twice(progress("processing")) }), [resume, 202]],
  [job("s_lost", 10, lost, { syncRunId: named("sync_of"), scope: { ...scope, setId: " base2 " } }), [resume, 202]],
  [job("s_no_unit", 11, lost, { syncRunId: named("sync_of"), scope: { provider: "mtgjson" } }), [resume, 202]],
  [job("s_no_run", 12, lost, { syncRunId: "job_gone" }), [resume, 202]],
  [job("s_no_sync", 13, lost, { syncRunId: named("c_waits") }), [resume, 202]],
  [
    job("reapplied", 14, { ...lost, job_kind: "reapply" }, { action: "reapply" }),
    [cancel, 409],
    [retry, 409],
    [resume, 409],
  ],
  [
    job("retired", 15, lost, { scope: { provider: " TCGplayer " } }),
    [retry, 409],
    [resume, 409],
    [cancel, 202],
    [retry, 409],
  ],
  [sync("sync_of", 16, links), [cancel, 409], [retry, 409], [resume, 409]],
  // One whose requests are paid for is not left to the workers again.
  [job("p_waits", 40, waits, paid), [retry, 202], [resume, 202], [cancel, 202], [retry, 409], [resume, 409]],
  [job("p_live", 41, live, paid), [retry, 202], [resume, 202]],
  [job("p_lost", 42, { ...lost, result: mixed }, paid), [retry, 409], [resume, 409], [cancel, 202]],
  [job("p_failed", 43, { ...failed, result: null }, paid), [retry, 409], [resume, 409], [cancel, 409]],
  [job("p_partial", 44, { ...done, result: mixed }, { ...paid, syncRunId: named("sync_of") }), [retry, 409]],
  [job("p_done", 45, { ...done, result: whole }, paid), [retry, 409], [resume, 409]],
  [
    job("p_by_profile", 46, failed, { scope: { setId: "sv1" }, profileSnapshot: { providerKey: "Scrydex" } }),
    [retry, 409],
  ],
  [job("p_reapplied", 47, { ...lost, job_kind: "reapply" }, { ...paid, action: "reapply" }), [retry, 409]],
  // What the browser extension is asked for.
  [extension("e_waits", 20, waits), [resume, 202], [retry, 202], [cancel, 202], [cancel, 202], [resume, 409]],
  [
    extension("e_asked", 21, { ...lost, progress: progress("waiting-for-extension") }),
    [resume, 202],
    [retry, 202],
    [cancel, 202],
    [retry, 202],
    [retry, 202],
    [cancel, 202],
  ],
  [extension("e_sealed", 22, { ...waits, job_kind: "extension-sealed-products" }, sealed), [cancel, 202], [retry, 202]],
  [extension("e_failed", 23, { ...failed, error_message: "extension-unavailable" }), [cancel, 409], [retry, 202]],
  [extension("e_done", 24, { ...done, result: whole }), [cancel, 409], [retry, 409], [resume, 409]],
  [extension("e_same", 25, failed), [retry, 409]],
  [extension("e_never", 26, failed), [retry, 409], [cancel, 409]],
  ...others.map(
    ([whose, event_context], n) =>
      [job(`x_${whose}`, 30 + n, { ...lost, event_context }), [cancel, 404], [retry, 404], [resume, 404]] as const,
  ),
];
const requests: readonly Row[] = [
  request("e_waits", 1),
  request("e_asked", 1, closed),
  request("e_asked", 2, { deadline: farAhead, attempts: 1, attempt_until: farAhead, environment: "a", grant_id: "g" }),
  request("e_sealed", 1),
  request("e_failed", 1, closed),
  request("e_done", 1, closed),
  request("e_same", 1, { ...closed, execution_key: "key e_failed" }),
];
const state = (name: string, key: string, more: Row = {}): Row => ({
  scope_key: name,
  provider_key: "tcgplayer",
  unit_key: key,
  product_domain: "pokemon",
  display_name: name,
  role: "primary",
  requirement: "required",
  child_execution_scope: {},
  state: "running",
  last_job_id: named(name),
  last_operator_status: "running",
  observed_count: 9,
  changed_count: 9,
  requested_count: 9,
  failed_count: 9,
  error_message: words,
  last_started_at: after(1),
  last_completed_at: after(2),
  updated_at: after(3),
  ...more,
});

/** What an operator does about an import, and what is stored and told of it. */
export const changes = (woken: Woken) => async (bench: Bench) => {
  const { compare, databases } = bench;
  const { typescript, native } = await woken(bench, () => changing(bench));
  compare.note("what is told of imports", typescript.length > 15 ? null : `is told ${typescript.length} times`);
  compare.note(
    "what is told of imports",
    typescript.length === native.length ? null : `${typescript.length} and ${native.length} times`,
  );
  for (const [n, text] of typescript.entries())
    compare.note(`what is told of import ${n}`, compare.twins.difference(readable(text), readable(native[n] ?? "")));
  const of = (side: (typeof sides)[number]) => databases.on(side, "catalog");
  for (const [table, key, least] of [
    [jobs, "job_id", 40],
    ["catalog_source_observation_integration_job_events", "job_id, sequence", 15],
    ["catalog_set_name_requests", "job_id, generation", 10],
    ["catalog_sealed_request_parts", "request_id::text = '00000000-0000-4000-8000-000000000004', part_index", 2],
    ["catalog_scope_sync_state", "scope_key, provider_key, unit_key", 5],
  ] as const) {
    const rows = await compare.rows(table, of, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(table, rows >= least ? null : `are ${rows}`);
  }
};

async function changing(bench: Bench) {
  const { compare, at } = bench;
  await addTo(
    bench,
    jobs,
    changed.map(([row]) => row),
  );
  await addTo(bench, "catalog_set_name_requests", requests);
  await addTo(
    bench,
    "catalog_sealed_request_parts",
    [0, 1].map((part) => ({
      request_id: "00000000-0000-4000-8000-000000000004",
      part_index: part,
      digest: `digest ${part}`,
      byte_count: 7,
      product_ids: `{${part + 1}}`,
      post: { products: [], note: words },
    })),
  );
  await addTo(bench, "catalog_scope_sync_state", [
    state("e_asked", "one"),
    state("e_asked", "two"),
    state("e_failed", "one"),
    state("c_live", "one"),
  ]);
  const ask = (name: string, status: number, path: string, more: Row = {}, door: "front" | "back" = "front") =>
    compare.same(
      `${path}: ${name}`,
      status,
      at(`${all}/integration-jobs/${path}`, admin, { method: "POST", ...more }),
      {
        door,
      },
    );
  for (const [row, ...steps] of changed) {
    // Its first event, which the others follow.
    if (row.job_kind === "import")
      await addTo(bench, "catalog_source_observation_integration_job_events", [
        { job_id: row.job_id, sequence: 4, event_name: "status", snapshot: {}, created_at: after(1) },
      ]);
    for (const [n, [command, status]] of steps.entries())
      await ask(`step ${n}`, status, `${String(row.job_id)}/${command}`);
  }
  for (const command of [cancel, retry, resume]) await ask("nothing", 404, `job_nothing/${command}`);
  // The body is not read, and either API goes on from what the other stored.
  const before = "job_import_c_waits";
  for (const body of ["{", "null", "", { a: 1 }])
    await ask(`body ${JSON.stringify(body)}`, 202, `${before}/resume`, { body });
  await ask("by TypeScript", 202, `${before}/cancel`, {}, "back");
  await ask("after TypeScript", 202, `${before}/retry`);
  // A sync counts what was done anew.
  await compare.same("the sync of them", 200, at(`${all}/catalog-sync-scope/runs/${named("sync_of")}`, admin));
  // One request holds no more than one connection.
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await ask("with one connection", 202, `${before}/cancel`);
  await ask("with one connection", 202, `${named("e_failed")}/cancel`);
  await compare.same(
    "a sync with one connection",
    200,
    at(`${all}/catalog-sync-scope/runs/${named("sync_of")}`, admin),
  );
  await bench.restart();
}
