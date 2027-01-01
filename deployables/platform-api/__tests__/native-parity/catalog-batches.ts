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
/** A set with a unit whose requests are paid for, beside one that is free. */
const paid = (name: string, n: number, state: string, more: Row = {}, unit: Row = {}) => {
  const paying = { providerKey: "scrydex", unitKey: "scrydex-cards", selected: true, ...unit };
  const participationPreview = { units: [{ providerKey: "tcgdex", unitKey: "cards", selected: true }, paying] };
  return set(name, n, state, {
    plan: { scopeRecordId: `csr_${n}`, participationPreview },
    provider_keys: "{scrydex,tcgdex}",
    ...(state === "failed" ? lost : {}),
    ...more,
  });
};
/** A sync of one of them, and its paid import, which waits. */
const paying = (name: string, n: number, minute: number, said: Row = {}): readonly Row[] => [
  sync(
    `b_${name}`,
    minute,
    [link("scrydex-cards", named(`b_${name}_import`), attached)],
    {},
    {
      scope: { productDomain: "pokemon", productForm: "single", reference: { kind: "set", scopeRecordId: `csr_${n}` } },
      ...said,
    },
  ),
  job(`b_${name}_import`, minute + 1, waits, {
    scope: { provider: " Scrydex ", language: "en", setId: "sv1", ingestionUnitKey: "scrydex-cards" },
    syncRunId: named(`b_${name}`),
  }),
];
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
  ...paying("ended", 52, 30, { batchId: "job_batch_p_ended" }),
  // A run that was stored before runs said their batch.
  ...paying("old", 53, 32),
  ...paying("linked", 54, 34),
  ...paying("stopped", 55, 36, { batchId: "job_batch_p_stopped" }),
  ...paying("stopped_one", 56, 38, { batchId: "job_batch_p_stopped_one" }),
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
  // A paid set is imported by one batch at a time, whoever asked for it.
  batch("p_holder", 20, "running", { event_context: others[0][1] }),
  batch("p_beside", 50, "cancelled", { completed_at: after(60) }),
  batch("p_other_unit", 51, "cancelled", { completed_at: after(60) }),
  batch("p_unselected", 52, "failed"),
  // These have ended, and an import of theirs has not.
  batch("p_ended", 21, "cancelled", { completed_at: after(22) }),
  batch("p_after_ended", 53, "cancelled", { completed_at: after(60) }),
  batch("p_old", 22, "cancelled", { completed_at: after(23) }),
  batch("p_after_old", 54, "cancelled", { completed_at: after(60) }),
  batch("p_linked", 23, "cancelled", { completed_at: after(24) }),
  batch("p_later", 24, "cancelled", { completed_at: after(60) }),
  // An import that its set was not linked to yet.
  batch("p_stopped", 25, "running"),
  batch("p_after_stopped", 55, "cancelled", { completed_at: after(60) }),
  batch("p_stopped_one", 26, "running"),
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
  paid("p_holder", 50, "completed"),
  paid("p_beside", 50, "cancelled"),
  paid("p_beside", 51, "failed"),
  paid("p_other_unit", 50, "cancelled", {}, { unitKey: "scrydex-sealed" }),
  paid("p_unselected", 50, "failed", {}, { selected: false }),
  paid("p_ended", 52, "cancelled"),
  paid("p_after_ended", 52, "cancelled"),
  paid("p_old", 53, "cancelled"),
  paid("p_after_old", 53, "cancelled"),
  paid("p_linked", 54, "cancelled", { sync_run_id: named("b_linked") }),
  paid("p_later", 54, "cancelled"),
  paid("p_stopped", 55, "running", claimed),
  paid("p_after_stopped", 55, "cancelled"),
  paid("p_stopped_one", 56, "running", claimed),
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
  // The set that the other batch holds keeps the whole batch back, and the other set can go on by itself. A
  // batch that goes on is not resumed again.
  ["p_beside", [resume, 409], [again(50), 409], [again(51), 200], [again(50), 409], [resume, 200], [cancel, 200]],
  ["p_beside", [resume, 409, "back"]],
  ["p_other_unit", [resume, 200]],
  ["p_unselected", [again(50), 200]],
  ["p_after_ended", [resume, 409], [again(52), 409, "back"]],
  ["p_after_old", [resume, 409]],
  ["p_later", [resume, 409], [again(54), 409]],
  ["p_after_stopped", [resume, 409]],
  ["p_stopped", [cancel, 200]],
  ["p_after_stopped", [resume, 200]],
  // The one that was stopped waits for the one that went on.
  ["p_stopped", [resume, 409]],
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
    await ask(about(name), ["of_user", "of_account", "of_nobody", "p_holder"].includes(name) ? 404 : 200);
  }
  await ask(`${all}/a%20b`, 404);

  for (const [name, ...steps] of changed)
    for (const [rest, status, door = "front"] of steps) await ask(about(name, rest), status, POST, { door });
  // The body is not read.
  for (const body of ["{", "null", { a: 1 }]) await ask(about("one", cancel), 200, { ...POST, body });
  // One request holds no more than one connection.
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  for (const rest of [resume, cancel, again(1)]) await ask(about("one", rest), 200, POST);
  await ask(about("open"), 200);
  await ask(about("open", cancel), 200, POST);
  await ask(about("p_stopped_one", cancel), 200, POST);
  await ask(about("p_beside", resume), 409, POST);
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
