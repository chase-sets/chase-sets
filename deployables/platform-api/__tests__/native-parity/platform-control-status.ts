import { setTimeout as pass } from "node:timers/promises";
import type { PlatformApiContextName } from "../../src/config";
import { type Bench } from "./bench";
import { insert, refusal, type CallerName, type Needs } from "./callers";
import { readable, type Answer, type Ask } from "./compare";
import { sides } from "./databases";
import { seen } from "./platform-control-fixtures";

const operator: CallerName = "platform admin";
const control = "platform-operations";
/** What is read in one second is told to all who ask in it. */
const aSecond = 1_100;
/** The same for what a host says of the projections to anybody. */
const tenSeconds = 10_100;
const long = 5 * 60_000;
const began = Date.now() - long;
const earlier = "2026-11-02T08:00:00.123Z";

const post = ({ at }: Bench, path: string, body?: unknown, headers?: Readonly<Record<string, string>>): Ask =>
  at(path, operator, { method: "POST", ...(body === undefined ? {} : { body }), ...(headers ? { headers } : {}) });

/** An average comes from the database as text, the others as numbers. */
const ages = /"(\w*[aA]geMs|heartbeat_age_ms|averageDurationMs)":"(?:number )?(\d+)"/gu;
/** Each host says when it read or, before it did, when it started. */
const timeless = (answer: Answer) =>
  readable(answer.text)
    .replace(ages, '"$1":"some time"')
    .replace(/"updatedAt":"([^"]+)"/gu, (told, at: string) =>
      Date.parse(at) >= began ? '"updatedAt":"lately"' : told,
    );

async function same(bench: Bench, name: string, ask: Ask, status = 200) {
  const answers = await bench.compare.same(name, status, ask, { told: timeless });
  const [one, other] = sides.map((side) => [...readable(answers[side].text).matchAll(ages)].map(([, , age]) => +age!));
  const far = one!.filter((age, n) => Math.abs(age - other![n]!) > 5_000).length;
  bench.compare.note(`${name}, the ages`, far === 0 ? null : `${far} are far apart`);
  return answers;
}

const both = ({ databases }: Bench, context: PlatformApiContextName, sql: string, params?: readonly unknown[]) =>
  Promise.all(sides.map((side) => databases.on(side, context).query(sql, params)));

const put = (
  { databases }: Bench,
  context: PlatformApiContextName,
  table: string,
  row: Readonly<Record<string, unknown>>,
) => Promise.all(sides.map((side) => insert(databases.on(side, context), table, row)));

/** Says that a context has stored so many events. */
const ends = (bench: Bench, context: PlatformApiContextName, position: string) =>
  both(bench, context, "SELECT setval(pg_get_serial_sequence('event_store_events', 'global_position'), $1::bigint)", [
    position,
  ]);

type Reached = Readonly<{ at?: string; marker?: string; applied?: string }>;

/** How far a subscription is, and what a crash would have left of it. */
async function reached(bench: Bench, context: PlatformApiContextName, key: string, { at, marker, applied }: Reached) {
  for (const table of ["event_subscription_checkpoints", "event_subscription_applications"])
    await both(
      bench,
      context,
      `DELETE FROM ${table} WHERE ${table.endsWith("checkpoints") ? "checkpoint_key" : "projection_key"} = $1`,
      [key],
    );
  await both(bench, context, "DELETE FROM event_projection_recovery_markers WHERE projection_key = $1", [key]);
  if (at !== undefined) {
    const [name, source, version] = key.split(":");
    await put(bench, context, "event_subscription_checkpoints", {
      checkpoint_key: key,
      projection_name: name,
      source_context_name: source,
      subscription_version: Number(version!.slice(1)),
      last_global_position: at,
      updated_at: earlier,
    });
  }
  if (marker !== undefined)
    await put(bench, context, "event_projection_recovery_markers", {
      projection_kind: "subscription",
      projection_key: key,
      last_global_position: marker,
      updated_at: earlier,
    });
  if (applied !== undefined)
    await put(bench, context, "event_subscription_applications", {
      projection_key: key,
      event_id: `event-of-${key}`,
      stream_id: "stream-1",
      stream_version: 1,
      global_position: 1,
      event_type: "something.happened",
      status: applied,
      started_at: earlier,
      updated_at: earlier,
    });
}

const options = "checkout-marketplace-listing-options-projection";
const market = "discovery-market-projection";
const payment = "settlement-payment-input-projection";
const account = "identity-account-projection";

const revision = (bench: Bench, context: PlatformApiContextName, name: string, stored: number) =>
  both(
    bench,
    context,
    `INSERT INTO event_projection_group_revisions VALUES ($1, $2, $3, now())
      ON CONFLICT (target_context_name, projection_name) DO UPDATE SET projection_revision = $3`,
    [context, name, stored],
  );

const generation = (
  bench: Bench,
  context: PlatformApiContextName,
  name: string,
  state: string,
  rebuilding: number | null,
) =>
  both(
    bench,
    context,
    `INSERT INTO event_projection_group_generations
        (target_context_name, projection_name, active_generation, rebuilding_generation, state, updated_at)
      VALUES ($1, $2, 1, $3, $4, now())
      ON CONFLICT (target_context_name, projection_name) DO UPDATE SET rebuilding_generation = $3, state = $4`,
    [context, name, rebuilding, state],
  );

const blocked = (key: string, stream: string, position: string, state: string) => ({
  projection_key: key,
  stream_id: stream,
  first_blocked_global_position: position,
  first_blocked_stream_version: 2,
  last_seen_global_position: position,
  deferred_event_count: 3,
  state,
  updated_at: earlier,
});

const poison = (key: string, n: number, state: string, more: Readonly<Record<string, unknown>> = {}) => ({
  projection_key: key,
  event_id: `poison-${n}`,
  projection_name: payment,
  projection_kind: "subscription",
  target_context_name: "settlement",
  source_context_name: "payments",
  projection_revision: 1,
  subscription_version: 3,
  stream_id: `payments.payment-${n % 3}`,
  stream_version: n,
  event_type: n % 2 ? "payments.payment.captured" : "payments.Payment.refunded",
  global_position: String(100 - n),
  failure_kind: n % 2 ? "poison" : "transient",
  error_message: `It broke at ${n}.`,
  error_stack: n % 2 ? "Error: it broke\n    at somewhere" : null,
  state,
  retry_count: n,
  first_seen_at: earlier,
  last_seen_at: earlier,
  resolved_at: null,
  ...more,
});

type Told = Readonly<{
  projectionStatusSource: string;
  projectionGroups: readonly (Readonly<Record<string, unknown>> &
    Readonly<{ projectionName: string; targetContextName: string; state: string }>)[];
}>;
const stateOf = (answer: Answer, name: string) =>
  answer.json<Told>().projectionGroups.find(({ projectionName }) => projectionName === name)?.state;

/** What a phase is about must be there, on the side that is the measure. */
const shown = (bench: Bench, answer: Answer, states: Readonly<Record<string, string>>) => {
  for (const [name, state] of Object.entries(states)) {
    const told = stateOf(answer, name);
    bench.compare.note(`the state of ${name}`, told === state ? null : `${told}, not ${state}`);
  }
};

/** Before anybody asked a host to read the databases it tells what it knows of itself. */
export async function unread(bench: Bench) {
  const now = Date.now();
  for (const side of sides) await seen(bench.databases.on(side, control), now);
  await same(bench, "nothing read", bench.at("", operator));
  await same(bench, "nothing read, with a question", bench.at("?limit=1", operator));
  await both(bench, control, "TRUNCATE platform_worker_heartbeats");
}

export async function refreshes(bench: Bench) {
  const { at } = bench;
  const refresh = post(bench, "/refresh");
  await same(bench, "as the databases were made", refresh);

  await pass(aSecond);
  for (const [context, position] of [
    ["catalog", "100"],
    ["marketplace", "50"],
    ["ordering", "9007199254740993"],
    ["identity", "40"],
    ["payments", "30"],
    ["inventory", "7"],
    ["checkout", "9"],
  ] as const)
    await ends(bench, context, position);
  const checkout = (source: string) => `${options}:${source}`;
  const discovery = (source: string) => `${market}:${source}`;
  for (const [context, key, how] of [
    ["checkout", checkout("catalog:v1"), { at: "100", marker: "100" }],
    ["checkout", checkout("marketplace:v2"), { at: "20", marker: "20" }],
    ["checkout", checkout("ordering:v1"), { at: "9007199254740992", marker: "9007199254740993" }],
    ["identity", `${account}:identity:v1`, { at: "40", marker: "40" }],
    // Past its source, without a marker, with one that is behind, and three that never came past the beginning.
    ["discovery", discovery("identity:v2"), { at: "41", marker: "41" }],
    ["discovery", discovery("catalog:v2"), { at: "90" }],
    ["discovery", discovery("inventory:v1"), { at: "7", marker: "6" }],
    ["discovery", discovery("checkout:v1"), { at: "0", applied: "applied" }],
    ["discovery", discovery("marketplace:v3"), { applied: "started" }],
    ["discovery", discovery("ordering:v1"), { marker: "0", applied: "applied" }],
    ["settlement", `${payment}:payments:v3`, { at: "30", marker: "31" }],
  ] as const satisfies readonly (readonly [PlatformApiContextName, string, Reached])[])
    await reached(bench, context, key, how);
  await revision(bench, "discovery", market, 1);
  await revision(bench, "identity", account, 1);
  await revision(bench, "checkout", options, 4);
  const { typescript } = await same(bench, "level, behind, lost and of another revision", refresh);
  shown(bench, typescript, { [account]: "caught-up", [options]: "behind", [market]: "behind", [payment]: "caught-up" });
  await same(bench, "read before", at("", operator));

  await pass(aSecond);
  await put(
    bench,
    "settlement",
    "event_projection_blocked_streams",
    blocked(`${payment}:payments:v3`, "b", "12", "blocked"),
  );
  await put(
    bench,
    "settlement",
    "event_projection_blocked_streams",
    blocked(`${payment}:payments:v3`, "a", "12", "retrying"),
  );
  await put(
    bench,
    "settlement",
    "event_projection_blocked_streams",
    blocked(`${payment}:payments:v3`, "c", "3", "resolved"),
  );
  await put(bench, "identity", "event_projection_poison_events", {
    ...poison(`${account}:identity:v1`, 40, "blocked"),
    projection_name: account,
    projection_revision: null,
    subscription_version: null,
    target_context_name: null,
    source_context_name: null,
  });
  for (let n = 1; n <= 12; n += 1)
    await put(
      bench,
      "settlement",
      "event_projection_poison_events",
      poison(
        `${payment}:payments:v3`,
        n,
        n === 11 ? "ignored" : n === 12 ? "resolved" : n % 4 ? "blocked" : "retrying",
      ),
    );
  const stuck = await same(bench, "with what is stuck", refresh);
  shown(bench, stuck.typescript, { [account]: "degraded", [payment]: "degraded" });
  await same(bench, "with what is stuck, read before", at("", operator));

  // A rebuild that failed matters where it emptied the tables first.
  for (const [name, state, rebuilding] of [
    ["failed", "failed", null],
    ["failed, with one under way", "failed", 2],
    ["under way", "rebuilding", 2],
    ["done", "active", null],
  ] as const) {
    await pass(aSecond);
    for (const context of ["checkout", "discovery"] as const)
      await generation(bench, context, context === "checkout" ? options : market, state, rebuilding);
    for (const [source, position] of [
      ["marketplace:v2", "50"],
      ["ordering:v1", "9007199254740993"],
    ] as const)
      await reached(bench, "checkout", checkout(source), { at: position, marker: position });
    await same(bench, `a rebuild that is ${name}`, refresh);
  }

  // Whoever asks while the databases are read is told the same.
  await pass(aSecond);
  const answers = await Promise.all(
    Array.from({ length: 12 }, () => bench.compare.alone("many at once", "native", refresh, "front", 200)),
  );
  const told = new Set(answers.map(({ text }) => text));
  bench.compare.note("many at once", told.size === 1 ? null : `${told.size} answers`);
}

export async function checkpoints(bench: Bench) {
  const path = "/refresh-checkpoint";
  const asked = { targetContextName: "discovery", projectionName: market, sourceContextName: "identity" };
  for (const [name, status, body] of [
    ["one that is ahead", 200, asked],
    ["one that is lost", 200, { ...asked, sourceContextName: "catalog" }],
    [
      "one of a large source",
      200,
      { ...asked, targetContextName: "checkout", projectionName: options, sourceContextName: "ordering" },
    ],
    ["more than is asked for", 200, { ...asked, more: [1] }],
    ["no such source", 404, { ...asked, sourceContextName: "payments" }],
    ["no such projection", 404, { ...asked, projectionName: "none" }],
    ["a projection of another context", 404, { ...asked, targetContextName: "checkout" }],
    ["a name of 200", 404, { ...asked, projectionName: "n".repeat(200) }],
    ["a name of 201", 400, { ...asked, projectionName: "n".repeat(201) }],
    ["a name of 200 in twos", 400, { ...asked, projectionName: "\u{1F0CF}".repeat(101) }],
    ["an empty name", 400, { ...asked, sourceContextName: "" }],
    ["a blank name", 404, { ...asked, sourceContextName: " " }],
    ["a number", 400, { ...asked, sourceContextName: 1 }],
    ["one name less", 400, { targetContextName: "discovery", projectionName: market }],
    ["nothing", 400, {}],
    ["a list", 400, [asked]],
    ["null", 400, "null"],
    ["no body", 400, undefined],
    ["half a body", 500, '{"targetContextName":'],
  ] as const)
    await bench.compare.same(name, status, post(bench, path, body));
  await bench.compare.same("a text", 400, post(bench, path, asked, { "content-type": "text/plain" }));
}

export async function stuckStreams(bench: Bench) {
  const { compare, at } = bench;
  const of = (key: string, query = "") => at(`/${encodeURIComponent(key)}/blocked-streams${query}`, operator);
  for (const key of [
    `${payment}:payments:v3`,
    `settlement.${payment}`,
    `identity.${account}`,
    `${account}:identity:v1`,
  ])
    await compare.same(`what ${key} is stuck at`, 200, of(key));
  for (const key of [`checkout.${options}`, `${options}:catalog:v1`])
    await compare.same(`${key}, which is not stuck`, 200, of(key));
  for (const limit of ["1", "0", "-1", "2.5", "ten", "", "0x3", "900"])
    await compare.same(`with a limit of ${limit}`, 200, of(`settlement.${payment}`, `?limit=${limit}`));
  for (const key of [payment, `checkout.${payment}`, `${payment}:payments:v2`, "operations", "none", "settlement."])
    await compare.same(`${key}, which is no key`, 500, of(key));
}

/** Anybody may ask a host how it is. */
export async function health(bench: Bench) {
  const { compare } = bench;
  const asks = ["", "/ready", "/live"].map((path) => ({ path: `/api/health${path}` }));
  await pass(aSecond);
  for (const ask of asks)
    for (const method of ["GET", "HEAD"]) await compare.same(`${method} ${ask.path}`, 200, { ...ask, method });
  // By the names Kubernetes and the releases use. Corten says in its own words whether it lives and is ready.
  await compare.same("GET /health", 200, { path: "/health" });
  for (const path of ["/health/live", "/health/ready"]) await compare.alone(path, "native", { path }, "front", 200);

  // Where one database can't be read, it says so and lives on.
  const table = "event_subscription_checkpoints";
  await both(bench, "auth", `ALTER TABLE ${table} RENAME TO put_away`);
  await pass(tenSeconds);
  await compare.same("a refresh without a table", 500, post(bench, "/refresh"));
  const answers = await compare.same("health without a table", 200, asks[0]!);
  for (const side of sides) {
    const { status } = answers[side].json<{ status: string }>();
    compare.note(`health without a table, ${side}`, status === "degraded" ? null : status);
  }
  await both(bench, "auth", `ALTER TABLE put_away RENAME TO ${table}`);
  await pass(tenSeconds);
  await compare.same("health with the table again", 200, asks[0]!);

  // Without the control database it lives, but is not ready.
  const [ready, live] = [asks[1]!, asks[2]!];
  await reachable(bench, false);
  try {
    await pass(aSecond);
    for (const method of ["GET", "HEAD"])
      await compare.same(`${method} ready without the control database`, 503, { ...ready, method });
    await compare.same("alive without the control database", 200, live);
  } finally {
    await reachable(bench, true);
  }
  // A pooler in between may hold on to the refusal for a while.
  const until = Date.now() + 30_000;
  const isReady = async () => {
    const answers = await compare.ask(ready);
    return sides.every((side) => answers[side].status === 200);
  };
  while (Date.now() < until && !(await isReady())) await pass(aSecond);
  await compare.same("ready with the control database again", 200, ready);
}

/** Lets nobody into the control database, or everybody again. */
const reachable = ({ databases }: Bench, is: boolean) =>
  Promise.all(
    sides.map(async (side) => {
      const [name, elsewhere] = [new URL(databases.urls[side][control]).pathname.slice(1), databases.on(side, "auth")];
      await elsewhere.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS ${is}`);
      if (!is)
        await elsewhere.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [name]);
    }),
  );

export async function snapshots(bench: Bench) {
  const { at, databases } = bench;
  const ask = at("", operator);
  const now = Date.now();
  const groups = (
    await bench.compare.alone("the groups", "typescript", post(bench, "/refresh"), "front", 200)
  ).json<Told>().projectionGroups;
  const group = (name: string) => groups.find(({ projectionName }) => projectionName === name)!;
  const snapshot = (name: string, ago: number, status: unknown, more: Readonly<Record<string, unknown>> = {}) =>
    put(bench, control, "platform_projection_status_snapshots", {
      projection_key: `key-of-${name}`,
      target_context_name: group(name)?.targetContextName ?? "catalog",
      projection_name: name,
      runner_name: `runner-of-${name}`,
      owner_id: "worker-1",
      fencing_token: "9007199254740993",
      status: JSON.stringify(status),
      updated_at: new Date(now - ago).toISOString(),
      ...more,
    });
  const running = {
    ...group(account),
    state: "running",
    processedEvents: 7,
    outstandingEventCount: "12",
    caughtUp: false,
  };
  await snapshot(account, 30_000, running);
  await snapshot(
    options,
    10 * 60_000,
    { ...group(options), state: "error", lastError: "of long ago" },
    { fencing_token: null },
  );
  await snapshot(market, 20_000, {
    ...group(market),
    state: "error",
    lastError: "It broke.",
    revisionStale: true,
    outstandingEventCount: "9007199254740993",
  });
  // One of a projection nobody knows, one that is no object, and one a second ahead.
  await snapshot("none", 1_000, { targetContextName: "catalog", projectionName: "none", state: "error" });
  await snapshot("a-text", 1_000, "running");
  await snapshot(payment, -1_000, group(payment));
  for (const [n, state] of ["running", "idle", "error"].entries())
    await put(bench, control, "platform_runner_statuses", {
      runner_name: `runner-${n}`,
      runner_kind: "projection-group",
      owner_id: n ? `worker-${n}` : null,
      fencing_token: n ? "9007199254740993" : null,
      state,
      last_processed: n,
      last_error: n === 2 ? "It broke." : null,
      last_ran_at: n ? earlier : null,
      updated_at: earlier,
    });
  for (const side of sides) await seen(databases.on(side, control), now);
  const { typescript } = await same(bench, "what some workers said", ask);
  shown(bench, typescript, { [account]: "running", [market]: "error" });
  const source = (answer: Answer, expected: string) => {
    const { projectionStatusSource } = answer.json<Told>();
    bench.compare.note("where it is from", projectionStatusSource === expected ? null : projectionStatusSource);
  };
  source(typescript, "mixed");

  await both(
    bench,
    control,
    "UPDATE platform_projection_status_snapshots SET updated_at = updated_at - interval '1 hour'",
  );
  source((await same(bench, "what workers said long ago", ask)).typescript, "runtime-memory");

  await both(bench, control, "TRUNCATE platform_projection_status_snapshots");
  for (const { projectionName, targetContextName, ...rest } of groups)
    await put(bench, control, "platform_projection_status_snapshots", {
      projection_key: `${targetContextName}.${projectionName}`,
      target_context_name: targetContextName,
      projection_name: projectionName,
      runner_name: "runner",
      owner_id: "worker-1",
      fencing_token: 1,
      status: JSON.stringify({ projectionName, targetContextName, ...rest }),
      updated_at: new Date(Date.now() - 5_000).toISOString(),
    });
  source((await same(bench, "what workers said of all", ask)).typescript, "worker-snapshot");
  await both(
    bench,
    control,
    "TRUNCATE platform_projection_status_snapshots, platform_runner_statuses, platform_worker_heartbeats",
  );
}

export async function statusCallers(bench: Bench) {
  const { fixture, at } = bench;
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const [method, path, needs, status] of [
      ["GET", "", "projection-operations.view", 200],
      ["POST", "/refresh", "projection-operations.operate", 200],
      ["POST", "/refresh-checkpoint", "projection-operations.operate", 400],
      ["GET", `/settlement.${payment}/blocked-streams`, "projection-operations.view", 200],
    ] as const satisfies readonly (readonly [string, string, Needs, number])[])
      await same(
        bench,
        `${method} ${path} by ${name}`,
        at(path, name as CallerName, { method, ...(method === "POST" ? { body: {} } : {}) }),
        refusal(caller, needs) ?? status,
      );
}
