import { everyCaller, type Bench } from "./bench";
import { words } from "./catalog-fixtures";
import { addTo, after, done, failed, job, jobs, link, live, named, sync, waits, whole } from "./catalog-imports";
import { others, own } from "./catalog-observations";
import { sides } from "./databases";

type Row = Readonly<Record<string, unknown>>;

const admin = "platform admin";
const all = "/scope-sync-batches";
export const [batches, units] = ["catalog_scope_sync_batches", "catalog_scope_sync_batch_units"] as const;

const budget = { providerFailureThreshold: 2, maxProviderUnits: 9, note: words };
const batch = (name: string, n: number, status: string, more: Row = {}): Row => ({
  batch_id: `job_batch_${name}`,
  selection: { mode: "ids", scopeRecordIds: ["csr_seen"], note: words },
  budget,
  plan_fingerprint: `plan ${name}`,
  preview: { status: "ready", counts: { z: 1, a: 1.5 }, blockers: [], note: words },
  status,
  event_context: own,
  created_at: after(n),
  updated_at: after(n + 1),
  ...more,
});
const set = (name: string, ordinal: number, state: string, more: Row = {}): Row => ({
  batch_id: `job_batch_${name}`,
  scope_record_id: `csr_${ordinal}`,
  ordinal,
  plan: { scopeRecordId: `csr_${ordinal}` },
  provider_keys: "{tcgdex}",
  state,
  attempt_count: 1,
  created_at: after(ordinal),
  updated_at: after(ordinal + 1),
  ...more,
});
const claimed = { claim_owner_id: "worker", claimed_until: "2090-01-02T03:04:05.678Z" };
const lost = { state: "failed", error_message: words, completed_at: after(9) };

/** Why no provider was asked for a set, and the last one told by a provider. */
const refused = [
  "This import takes 9 Scrydex requests. The batch may make 5 and has used 1.",
  "This import takes 9 Scrydex requests, and 5 are left this month.",
  "How many Scrydex requests this batch has made is not known.",
  "This import takes some Scrydex requests, and 5 are left this month.",
];

const attached = "attached-to-child-payload";
const reused = "reused-settled-child-job";
/** The imports of the sets that are under way, and the syncs that asked for them. */
export const imports: readonly Row[] = [
  job("b_waits", 1, waits),
  job("b_live", 2, live),
  job("b_done", 3, { ...done, result: whole }),
  job("b_failed", 4, failed),
  job("b_other", 5, { ...live, event_context: others[0][1] }),
  sync("b_sync", 6, [
    link("cards", named("b_waits"), attached),
    link("more", named("b_done"), reused),
    link("else", named("b_live"), attached),
  ]),
  sync("b_sync_odd", 7, [
    link("cards", null, "child-enqueue-failed", { errorMessage: words }),
    link("more", named("b_failed"), attached),
    link("else", named("b_other"), attached),
    link("gone", "job_gone", attached),
  ]),
  sync("b_sync_waits", 8, null, { status: "queued" }),
];

export const stored: readonly Row[] = [
  batch("open", 1, "running"),
  batch("empty", 2, "queued", { fast_no_op: true }),
  batch("done", 3, "completed", { completed_at: after(4) }),
  batch("failed", 4, "failed", { completed_at: after(5) }),
  batch("text", 5, "partial", {
    selection: JSON.stringify(JSON.stringify({ mode: "ids" })),
    budget: JSON.stringify(JSON.stringify({ providerFailureThreshold: 1 })),
    preview: JSON.stringify(JSON.stringify({ status: words })),
  }),
  batch("no_limit", 6, "failed", { budget: {} }),
  batch("one", 7, "running"),
  batch("refused", 8, "failed"),
  batch("refused_once", 9, "failed", { budget: { providerFailureThreshold: 1 } }),
  // It is told to its caller whatever its tenant is.
  ...others.map(([whose, event_context], n) =>
    batch(`of_${whose}`, 10 + n, "running", { event_context: event_context ?? {} }),
  ),
];
export const sets: readonly Row[] = [
  set("open", 3, "queued"),
  set("open", 1, "running", { ...claimed, sync_run_id: named("b_sync") }),
  set("open", 2, "running", { sync_run_id: named("b_sync_odd"), provider_keys: "{tcgdex,scrydex}" }),
  set("open", 4, "running", claimed),
  set("open", 5, "completed", { sync_run_id: named("b_done"), completed_at: after(9) }),
  set("open", 6, "failed", { ...lost, provider_keys: "{scrydex,tcgdex,b}" }),
  set("open", 7, "failed", { ...lost, provider_keys: "{scrydex,b}", attempt_count: 12 }),
  set("open", 8, "running", { sync_run_id: named("b_sync_waits"), provider_keys: "{}" }),
  set("open", 9, "running", { sync_run_id: "job_gone" }),
  set("done", 1, "completed", { sync_run_id: named("b_sync"), completed_at: after(9) }),
  set("failed", 1, "failed", lost),
  set("failed", 2, "failed", lost),
  set("text", 1, "failed", lost),
  set("text", 2, "completed"),
  set("no_limit", 1, "failed", lost),
  ...["refused", "refused_once"].flatMap((name) =>
    refused.map((error_message, n) => set(name, n + 1, "failed", { ...lost, error_message })),
  ),
  set("one", 1, "queued"),
  ...others.map(([whose]) => set(`of_${whose}`, 1, "queued")),
];

type Step = readonly [command: string, status: number, door?: "front" | "back"];
const [cancel, resume] = ["cancel", "resume"] as const;
const again = (n: number) => `units/csr_${n}/retry`;
const changed: readonly (readonly [name: string, ...steps: Step[]])[] = [
  ["open", [resume, 200], [again(6), 200], [again(6), 200], [again(5), 200], [again(99), 200]],
  ["open", [cancel, 200], [cancel, 200, "back"], [again(1), 200], [cancel, 200], [resume, 200], [resume, 200]],
  ["open", [cancel, 200, "back"], [resume, 200], [again(7), 200, "back"]],
  ["empty", [cancel, 200], [resume, 200]],
  ["done", [cancel, 200], [resume, 200], [again(1), 200]],
  ["failed", [cancel, 200], [resume, 200], [again(2), 200], [cancel, 200]],
  ["text", [again(1), 200]],
  ["of_user", [cancel, 404], [resume, 404], [again(1), 404]],
  ["of_account", [cancel, 404], [resume, 404], [again(1), 404]],
  ["of_tenant", [cancel, 200], [resume, 200], [again(1), 200]],
  ["nothing", [cancel, 404], [resume, 404], [again(1), 404]],
];

/** Sets that are imported together: how far they are, stopped, let go on, and one of them tried again. */
export async function together(bench: Bench) {
  const { compare, databases, at } = bench;
  await addTo(bench, jobs, imports);
  await addTo(bench, batches, stored);
  await addTo(bench, units, sets);
  const about = (name: string, rest = "") => `${all}/job_batch_${name}${rest && `/${rest}`}`;
  type More = NonNullable<Parameters<typeof at>[2]>;
  type Options = Parameters<typeof compare.same>[3];
  const ask = (path: string, status: number, more: More = {}, options: Options = {}) =>
    compare.same(`${JSON.stringify(more)} ${path}`, status, at(path, admin, more), options);
  const POST = { method: "POST" };

  await everyCaller(bench, "catalog.manage", [["POST", `${all}/nothing/cancel`, 404]]);
  await everyCaller(bench, "catalog.view", [["GET", `${all}/nothing`, 404]]);

  for (const { batch_id } of stored) {
    const name = String(batch_id).slice("job_batch_".length);
    await ask(about(name), ["of_user", "of_account", "of_nobody"].includes(name) ? 404 : 200);
  }
  await ask(`${all}/a%20b`, 404);
  // A request that belongs to a recorded count is not answered here.
  const counting = { headers: { "x-catalog-count-capture": "1" } };
  await ask(about("open"), 409, counting, { relayed: true });
  for (const rest of [cancel, resume, again(1)])
    await ask(about("open", rest), 409, { ...POST, ...counting }, { relayed: true });

  for (const [name, ...steps] of changed)
    for (const [rest, status, door = "front"] of steps) await ask(about(name, rest), status, POST, { door });
  // The body is not read.
  for (const body of ["{", "null", { a: 1 }]) await ask(about("one", cancel), 200, { ...POST, body });
  // One request holds no more than one connection.
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  for (const rest of [resume, cancel, again(1)]) await ask(about("one", rest), 200, POST);
  await ask(about("open"), 200);
  await ask(about("open", cancel), 200, POST);
  await bench.restart();

  const of = (side: (typeof sides)[number]) => databases.on(side, "catalog");
  for (const [table, where, key, least] of [
    [batches, "batch_id LIKE 'job_batch_%'", "batch_id", stored.length],
    [units, "batch_id LIKE 'job_batch_%'", "batch_id, ordinal", sets.length],
    [jobs, "job_id LIKE 'job_import_b\\_%'", "job_id", imports.length],
  ] as const) {
    const sql = `SELECT to_jsonb(row)::text AS row FROM ${table} row WHERE ${where} ORDER BY ${key}`;
    const rows = await compare.rows(table, of, sql);
    compare.note(table, rows === least ? null : `are ${rows}`);
  }
}
