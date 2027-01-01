import { emitPostgresWorkSignalNotification } from "@chase-sets/platform-runtime/work-signal-composite";
import type { Bench } from "./bench";
import { id, insert, refusal, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { after, must } from "./job-streams";
import { events, until, watchBoth } from "./streams";
import { ago, hour } from "./times";

const operator: CallerName = "platform admin";
const context = "platform-operations";
const kind = "followed-by-parity";
const operationId = (n: number) => `projection-operation_00000000-0000-1000-8000-${String(500 + n).padStart(12, "0")}`;
const pathOf = (n: number) => `/operations/${operationId(n)}/events`;

/** What an operation was when something happened to it. Its texts are those an event stream has to keep on one line. */
const snapshot = (n: number, state: string) => ({
  operationId: `operation ${n}`,
  state,
  // No sign of an end here.
  status: "completed",
  progress: { message: 'It says:\n\n"id: 7"\r\né', completed: n },
});
const range = (from: number, count: number) => Array.from({ length: count }, (_, n) => snapshot(from + n, "running"));

const both = ({ databases }: Bench, sql: string, values: readonly unknown[]) =>
  Promise.all(sides.map((side) => databases.on(side, context).query(sql, [...values])));

const begin = ({ databases }: Bench, n: number, state = "running") =>
  Promise.all(
    sides.map((side) =>
      insert(databases.on(side, context), "platform_projection_operations", {
        operation_id: operationId(n),
        operation_kind: "rebuild-projection-group",
        state,
        context_name: "catalog",
        projection_name: kind,
        requested_by_user_id: id("usr", 9),
        // No worker takes it.
        next_eligible_at: "2036-01-01T00:00:00Z",
        requested_at: ago(hour),
        updated_at: ago(hour),
      }),
    ),
  );

/** Stores events from `from` on, and wakes whoever follows, as both runtimes do. */
async function add(bench: Bench, n: number, from: number, all: readonly unknown[]) {
  await both(
    bench,
    `INSERT INTO platform_projection_operation_events (operation_id, sequence, event_name, snapshot, created_at)
      SELECT $1, $2::int + at - 1, 'status', said, now()
      FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS of(said, at)`,
    [operationId(n), from, JSON.stringify(all)],
  );
  const payload = { operationId: operationId(n), sequence: from + all.length - 1 };
  const envelope = { kind: "projection-operation.event", source: "platform-control-plane", payload } as const;
  const channel = "platform_projection_operation_events";
  for (const side of sides)
    await emitPostgresWorkSignalNotification(bench.databases.on(side, context), { channel, envelope });
}

const become = (bench: Bench, n: number, state: string) =>
  both(bench, "UPDATE platform_projection_operations SET state = $2 WHERE operation_id = $1", [operationId(n), state]);

/** The native host counts its streams in the control database of its own side. */
const places = async ({ databases }: Bench) => {
  const counted = await databases
    .on("native", context)
    .query<{ count: number }>("SELECT count(*)::int AS count FROM platform_realtime_stream_leases");
  return counted.rows[0]!.count;
};
const nobodyIsLeft = async (bench: Bench) =>
  must(bench, "places after the last stream", await until(async () => (await places(bench)) === 0));

/** Operations that are over, whose streams are whole answers. */
async function ended(bench: Bench) {
  const { compare, at, fixture } = bench;
  const same = (name: string, ask: Ask) => compare.same(name, 200, ask, { told: events });
  await begin(bench, 1);
  await add(bench, 1, 1, [...range(1, 119), snapshot(120, "cancel_requested"), snapshot(121, "cancelled")]);
  // What comes behind the end is never told.
  await add(bench, 1, 122, range(122, 2));
  await become(bench, 1, "cancelled");
  const { native } = await same("all of an operation", at(pathOf(1), operator));
  const told = native.text.match(/^id: \d+$/gmu)?.length;
  must(bench, "all of an operation", told === 121, `tells ${told}`);
  for (const last of ["1", "119", "120", "operation:120", "", "-1", "2147483647"])
    await same(`an operation after ${last}`, at(pathOf(1), operator, after(last)));
  await same("an operation after a cursor", at(`${pathOf(1)}?cursor=118`, operator));
  const head = await compare.alone("the head of it", "native", at(pathOf(1), operator, { method: "HEAD" }));
  must(bench, "the head of it", head.status === 200 && head.text === "", `is ${head.status}`);

  // Too much was missed, so it is told how the operation stands.
  await begin(bench, 2, "failed");
  await add(bench, 2, 1, [...range(1, 320), snapshot(321, "failed")]);
  const missed = await same("much of an operation", at(pathOf(2), operator));
  must(bench, "much of an operation", missed.native.text.includes("event: sync.required"));
  await same("the rest of an operation", at(pathOf(2), operator, after(100)));

  for (const [name, caller] of Object.entries(fixture.callers)) {
    const status = refusal(caller, "projection-operations.view") ?? 200;
    await compare.same(`events by ${name}`, status, at(pathOf(1), name as CallerName), { told: events });
  }
  await compare.same("events of no operation", 404, at(pathOf(99), operator));
}

/** Operations that go on. */
async function goingOn(bench: Bench) {
  const { compare, at } = bench;
  const endedWell = async (name: string, open: Awaited<ReturnType<typeof watchBoth>>) => {
    const over = await Promise.all(sides.map((side) => open[side].over));
    must(bench, name, over.join() === "ended,ended", over.join());
  };
  for (const [n, state] of [
    [3, "succeeded"],
    [4, "failed"],
  ] as const) {
    await begin(bench, n);
    await add(bench, n, 1, range(1, 2));
    const open = await watchBoth(bench, at(pathOf(n), operator));
    const told = (last: number) =>
      until(() => sides.every((side) => open[side].text().includes(`id: ${last}\nevent: status\n`)));
    must(bench, `${state}: what there was`, await told(2));
    await add(bench, n, 3, range(3, 1));
    must(bench, `${state}: what is new`, await told(3));
    must(bench, `${state}: a place`, (await places(bench)) === 1);
    // The runtimes store both at once. A stream that finds the operation over ends, so the event comes first here.
    await add(bench, n, 4, [snapshot(4, state)]);
    await become(bench, n, state);
    await endedWell(`${state}: its end`, open);
    const [typescript, native] = sides.map((side) => events({ text: open[side].text() }));
    compare.note(`${state}: all of it`, compare.twins.difference(typescript!, native!));
  }
}

export async function followed(bench: Bench) {
  await ended(bench);
  await goingOn(bench);
  await nobodyIsLeft(bench);

  // Without the platform's own database there is nobody to tell of it but the TypeScript API.
  await bench.restart({ REALTIME_STREAM_LIMITER: "memory" });
  await bench.compare.same("relayed events", 404, bench.at(pathOf(99), operator), { relayed: true });
  await bench.restart();
  await both(bench, "DELETE FROM platform_projection_operations WHERE projection_name = $1", [kind]);
}
