import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import type { CallerName } from "./callers";
import type { Caught } from "./collections-failures";
import { readable, type Answer, type Answers, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { relayLease, running, seen, succeeded, waiting } from "./platform-control-fixtures";
import { strike } from "./pricing-writes";

const operator: CallerName = "platform admin";
const context = "platform-operations";
const operations = "/operations";
const channel = "platform_projection_operation_events";
const nowhere = "projection-operation_00000000-0000-1000-8000-000000000999";

type Operation = Readonly<{ operationId: string; state: string; requestedByUserId: string | null }>;
const operationOf = (answer: Answer) => answer.json<Readonly<{ operation: Operation }>>().operation;

const post = ({ at }: Bench, path: string, body?: unknown, more: Omit<Ask, "path"> = {}) =>
  at(path, operator, { method: "POST", ...(body === undefined ? {} : { body }), ...more });
const rebuild = (projection: string, owner = "catalog") => `/groups/${owner}/${projection}/rebuild`;
const retry = (key: string, stream: string) =>
  `/${encodeURIComponent(key)}/blocked-streams/${encodeURIComponent(stream)}/retry`;
const confirmed = { confirm: "rebuild" };

/** The numbers that depend on the moment of asking. The two sides are asked at one moment. */
const ages = /("(?:\w*AgeMs|averageDurationMs)":")(?:number )?(\d+)"/gu;
const ageless = (answer: Answer) => readable(answer.text).replace(ages, '$1some time"');

/** Both sides say the same, and ages that are no further apart than two requests are. */
async function sameButForAges({ compare }: Bench, name: string, ask: Ask) {
  const answers = await compare.same(name, 200, ask, { told: ageless });
  const [one, other] = sides.map((side) =>
    [...readable(answers[side].text).matchAll(ages)].map(([, , age]) => Number(age)),
  );
  const far = one!.filter((age, n) => Math.abs(age - other![n]!) > 5_000).length;
  compare.note(`${name}, the ages`, far === 0 ? null : `${far} are far apart`);
  return answers;
}

/** The operations stored, and what whoever follows them was told. */
async function stored(bench: Bench, name: string) {
  const db = (side: Side) => bench.databases.on(side, context);
  await bench.compare.rows(
    `${name}: the operations`,
    db,
    "SELECT to_jsonb(o)::text AS row FROM platform_projection_operations o ORDER BY requested_at, operation_kind, context_name, projection_name, stream_id",
  );
  await bench.compare.rows(
    `${name}: their events`,
    db,
    `SELECT to_jsonb(e)::text AS row FROM platform_projection_operation_events e
      JOIN platform_projection_operations o USING (operation_id) ORDER BY o.requested_at, o.operation_kind, e.sequence`,
  );
}

export async function reads(bench: Bench) {
  const { compare, at } = bench;
  for (const query of [
    "",
    "limit=2",
    "limit=0",
    "limit=-1",
    "limit=2.5",
    "limit=ten",
    "limit=",
    "limit=0x3",
    "limit=%203%20",
    "limit=900",
    "limit=2&limit=3",
    "contextName=ordering",
    "contextName=",
    "contextName=nobody",
    "projectionName=waiting-projection",
    "state=queued",
    "state=succeeded",
    "state=cancel_requested",
    "state=done",
    "state=",
    "contextName=ordering&state=succeeded&limit=1",
    "requestedByUserId=nobody",
    "contextName=%27%20OR%20true",
  ])
    await sameButForAges(bench, `operations by ${query}`, at(`${operations}${query && `?${query}`}`, operator));
  await compare.same("operations of a context with NUL", 500, at(`${operations}?contextName=%00`, operator));
  for (const id of [waiting, running, succeeded])
    await compare.same(`operation ${id}`, 200, at(`${operations}/${id}`, operator));
  await compare.same("no such operation", 404, at(`${operations}/${nowhere}`, operator));
  await compare.same("a name that is no id", 404, at(`${operations}/any%20thing`, operator));

  // This is the route of a projection's blocked streams, and no operation.
  await compare.same("the blocked streams of no projection", 500, at("/operations/blocked-streams", operator));
}

export async function wakes(bench: Bench) {
  const { compare, at, databases, fixture } = bench;
  const ask = at("/wake-status", operator);
  const everywhere = (sql: string, params?: readonly unknown[]) =>
    Promise.all(sides.map((side) => databases.on(side, context).query(sql, params)));
  const now = Date.now();
  for (const side of sides) await seen(databases.on(side, context), now);
  const { native } = await sameButForAges(bench, "with much under way", ask);
  const { schedulers, wakeStore } = native.json<{
    schedulers: { workers: readonly unknown[] };
    wakeStore: { intentBreakdown: readonly unknown[] };
  }>();
  // 100 of the workers gone, and three that are not.
  const told = `${schedulers.workers.length} workers, ${wakeStore.intentBreakdown.length} lines`;
  compare.note("what is told of", told === "103 workers, 6 lines" ? null : told);
  for (const secret of fixture.secrets)
    compare.note("what is not to be told", native.text.includes(secret) ? "is told" : null);

  await everywhere("UPDATE platform_control_leases SET expires_at = '2026-11-30T00:00:00Z' WHERE lease_name = $1", [
    relayLease,
  ]);
  await sameButForAges(bench, "with a relay that is gone", ask);
  await everywhere("DELETE FROM platform_control_leases");
  await everywhere("DELETE FROM platform_projection_wake_intents WHERE state IN ('failed', 'expired')");
  await sameButForAges(bench, "without a relay", ask);
  await everywhere(`TRUNCATE platform_projection_wake_intents, platform_projection_checkpoint_waiters,
    platform_projection_checkpoint_readiness, platform_projection_wake_relay_cursors, platform_worker_heartbeats`);
  await sameButForAges(bench, "with nothing at all", ask);
  for (const [value, says] of [
    ["false", false],
    ["ON", true],
  ] as const) {
    await bench.restart({ PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED: value });
    const answer = await compare.alone(`where wakes are ${value}`, "native", ask, "front", 200);
    const { rollout } = answer.json<{ rollout: { eventStoreWakeEmissionEnabledOnHost: boolean } }>();
    compare.note(`where wakes are ${value}`, rollout.eventStoreWakeEmissionEnabledOnHost === says ? null : "says not");
  }
  await bench.restart();
}

export async function callers(bench: Bench) {
  await everyCaller(bench, "projection-operations.view", [
    ["GET", `${operations}/${succeeded}`, 200],
    ["GET", `${operations}/${nowhere}`, 404],
    ["GET", `${operations}?state=succeeded`, 200],
    ["POST", `${operations}/${nowhere}/cancel`, 409, { needs: "projection-operations.operate" }],
    ["POST", rebuild("every-caller"), 400, { needs: "projection-operations.rebuild" }],
    ["POST", "/groups/catalog/rebuild", 400, { needs: "projection-operations.rebuild" }],
    ["POST", retry("catalog.every-caller", "one"), 202, { needs: "projection-operations.operate" }],
  ]);
  for (const caller of ["owner", "nobody"] as const)
    await bench.compare.same(
      `wake-status by ${caller}`,
      caller === "owner" ? 403 : 401,
      bench.at("/wake-status", caller),
    );
  await stored(bench, "after every caller");
}

export async function asking(bench: Bench) {
  const { compare } = bench;
  const all = "/groups/ordering/rebuild";
  for (const [path, word, other] of [
    [rebuild("asked"), "rebuild", "rebuild-all"],
    [all, "rebuild-all", "rebuild"],
  ] as const) {
    for (const [name, status, body, headers] of [
      ["no body", 400, undefined, undefined],
      ["an empty body", 500, "", undefined],
      ["half a body", 500, '{"confirm":', undefined],
      ["the other word", 400, { confirm: other }, undefined],
      ["the word in a list", 400, [word], undefined],
      ["null", 400, "null", undefined],
      ["the word in capitals", 400, { confirm: word.toUpperCase() }, undefined],
      ["the word as a text", 400, { confirm: word }, { "content-type": "text/plain" }],
      ["another case of JSON", 400, { confirm: word }, { "content-type": "Application/JSON" }],
      ["the word", 202, { confirm: word, more: 1 }, { "content-type": "application/json; charset=utf-8" }],
    ] as const)
      await compare.same(`${path} with ${name}`, status, post(bench, path, body, headers ? { headers } : {}));
  }

  // Asked for again, by either runtime, it is the one there is.
  const again = async (name: string, ask: Ask, first: Answers) => {
    for (const door of ["front", "back", "front"] as const) {
      const answers = await compare.same(`${name}, again at the ${door}`, 202, ask, { door });
      for (const side of sides)
        compare.note(
          `${name}, again at the ${door} of ${side}`,
          operationOf(answers[side]).operationId === operationOf(first[side]).operationId ? null : "is another",
        );
    }
  };
  for (const [name, ask, door] of [
    ["a group", post(bench, rebuild("twice"), confirmed), "front"],
    ["a group of the TypeScript API", post(bench, rebuild("twice-back"), confirmed), "back"],
    ["a context", post(bench, "/groups/inventory/rebuild", { confirm: "rebuild-all" }), "front"],
    ["a stream", post(bench, retry("catalog.items:catalog:v1", "catalog.item-/ä?%")), "front"],
    ["a stream of the TypeScript API", post(bench, retry("items:catalog:v1", "s"), {}), "back"],
  ] as const)
    await again(name, ask, await compare.same(name, 202, ask, { door }));
  for (const [name, id, state, ask] of [
    ["one that waited before", waiting, "queued", post(bench, rebuild("waiting-projection"), confirmed)],
    [
      "one that runs",
      running,
      "running",
      post(bench, retry("catalog.running-projection:catalog:v1", "catalog.item-1")),
    ],
  ] as const) {
    const first = await compare.same(name, 202, ask);
    for (const side of sides) {
      const told = operationOf(first[side]);
      compare.note(`${name}, ${side}`, told.operationId === id && told.state === state ? null : "is another");
    }
    await again(name, ask, first);
  }

  // What differs in one part is other work.
  for (const [name, path] of [
    ["another context", rebuild("twice", "ordering")],
    ["another group", rebuild("twice-more")],
    ["another stream", retry("catalog.items:catalog:v1", "another")],
    ["another projection of a stream", retry("catalog.items:catalog:v2", "another")],
  ] as const)
    await compare.same(name, 202, post(bench, path, confirmed));

  // One that ended, or is to end, does not count.
  const ask = post(bench, rebuild("ended"), confirmed);
  for (const state of ["cancelled", "cancel_requested", "failed", "succeeded"] as const) {
    const first = await compare.same(`before it is ${state}`, 202, ask);
    for (const side of sides) {
      const { operationId } = operationOf(first[side]);
      await bench.databases
        .on(side, context)
        .query("UPDATE platform_projection_operations SET state = $2 WHERE operation_id = $1", [operationId, state]);
    }
    const next = await compare.same(`after it is ${state}`, 202, ask, { door: "front" });
    for (const side of sides)
      compare.note(
        `after it is ${state}, ${side}`,
        operationOf(next[side]).operationId === operationOf(first[side]).operationId ? "is the same" : null,
      );
    for (const side of sides)
      await bench.databases
        .on(side, context)
        .query("UPDATE platform_projection_operations SET state = 'failed' WHERE projection_name = 'ended'");
  }
  await stored(bench, "after asking");
}

export async function cancelling(bench: Bench) {
  const { compare, at, databases } = bench;
  const cancel = (id: string) => post(bench, `${operations}/${id}/cancel`);
  await compare.same("one that waits", 200, cancel(waiting));
  await compare.same("one that waits, again", 409, cancel(waiting));
  await compare.same("one that waits, read", 200, at(`${operations}/${waiting}`, operator));
  await compare.same("one that runs", 200, cancel(running), { door: "front" });
  await compare.same("one that runs, again at the other host", 409, cancel(running), { door: "back" });
  await compare.same("one that is done", 409, cancel(succeeded));
  await compare.same("one there is not", 409, cancel(nowhere));
  await stored(bench, "after cancelling");

  // Whoever follows an operation is woken by the same notice, whichever host changed it.
  const heard = Object.fromEntries(sides.map((side) => [side, [] as string[]])) as Record<Side, string[]>;
  type Listener = Awaited<ReturnType<PgTransactionalPool["connect"]>> & {
    on: (event: "notification", then: (message: { payload?: string }) => void) => void;
  };
  const listeners = await Promise.all(sides.map((side) => databases.on(side, context).connect() as Promise<Listener>));
  try {
    for (const [n, side] of sides.entries()) {
      listeners[n]!.on("notification", ({ payload }) => heard[side].push(payload ?? ""));
      await listeners[n]!.query(`LISTEN ${channel}`);
    }
    const asked = await compare.same("one to follow", 202, post(bench, rebuild("followed"), confirmed));
    await compare.same("one to follow, again", 202, post(bench, rebuild("followed"), confirmed));
    await compare.same("one to follow, ended", 200, (side) => cancel(operationOf(asked[side]).operationId));
    for (const listener of listeners) await listener.query("SELECT 1");
    const [one, other] = sides.map((side) => heard[side]);
    compare.note(
      "how many notices",
      one!.length === 2 && other!.length === 2 ? null : `${one!.length} ${other!.length}`,
    );
    for (const [n, notice] of one!.entries())
      compare.note(`notice ${n}`, compare.twins.difference(notice, other![n] ?? ""));
  } finally {
    for (const listener of listeners) {
      await listener.query(`UNLISTEN ${channel}`);
      listener.release();
    }
  }
}

export async function races(bench: Bench) {
  const { compare } = bench;
  const native = bench.databases.on("native", context);
  const many = (ask: Ask) => Array.from({ length: 16 }, () => ask);
  const count = async (projection: string) =>
    Number(
      (
        await native.query<{ count: string }>(
          "SELECT count(*) FROM platform_projection_operations WHERE projection_name = $1",
          [projection],
        )
      ).rows[0]!.count,
    );
  const answers = await atOnce(bench, "one rebuild", [202], many(post(bench, rebuild("at-once"), confirmed)));
  const ids = new Set(answers.map((answer) => operationOf(answer).operationId));
  compare.note("one rebuild", ids.size === 1 && (await count("at-once")) === 1 ? null : `${ids.size} operations`);
  const [id] = ids;
  const ended = await atOnce(bench, "one end", [200, 409], many(post(bench, `${operations}/${id}/cancel`)));
  const done = ended.filter(({ status }) => status === 200).length;
  compare.note("one end", done === 1 ? null : `${done} ended it`);
}

/** The host dies before an operation is stored, or as it is, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const native = bench.databases.on("native", context);
  const table = "platform_projection_operation_events";
  const written: Caught = { table, on: `BEFORE INSERT ON ${table}`, when: "true" };
  const committed: Caught = {
    table,
    on: `AFTER INSERT ON ${table} DEFERRABLE INITIALLY DEFERRED`,
    when: "true",
    kind: "CONSTRAINT",
  };
  const events = async (projection: string) =>
    (
      await native.query<{ told: string }>(
        `SELECT o.state || ' ' || count(e.*) AS told FROM platform_projection_operations o
          LEFT JOIN ${table} e USING (operation_id) WHERE projection_name = $1 GROUP BY o.operation_id, o.state`,
        [projection],
      )
    ).rows.map(({ told }) => told);
  const must = (name: string, found: readonly string[], expected: readonly string[]) =>
    compare.note(name, String(found) === String(expected) ? null : `${String(found)}, not ${String(expected)}`);
  for (const [name, write, isStored] of [
    ["before", written, false],
    ["as", committed, true],
  ] as const) {
    const projection = `struck-${name}`;
    const ask = post(bench, rebuild(projection), confirmed);
    await strike(bench, `${name} it is stored`, ask, write, isStored, context);
    must(`${name} it is stored`, await events(projection), isStored ? ["queued 1"] : []);
    for (const door of ["front", "back"] as const)
      await compare.alone(`asked again, struck ${name}`, "native", ask, door, 202);
    must(`asked again, struck ${name}`, await events(projection), ["queued 1"]);

    const { operationId } = operationOf(await compare.alone(`its id, ${name}`, "native", ask, "front", 202));
    const end = post(bench, `${operations}/${operationId}/cancel`);
    await strike(bench, `${name} its end is stored`, end, write, isStored, context);
    await compare.alone(`ended again, struck ${name}`, "native", end, "front", isStored ? 409 : 200);
    must(`ended, struck ${name}`, await events(projection), ["cancelled 2"]);
  }
}
