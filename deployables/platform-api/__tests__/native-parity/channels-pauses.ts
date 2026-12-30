import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import type { CallerName } from "./callers";
import { streams } from "./channels-fixtures";
import { one } from "./channels-reads";
import { connections, named } from "./channels-words";
import { byOwner, context, count, doors, stored } from "./channels-writes";
import type { Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import * as feedback from "./platform-operations-feedback";

const { selling, ebay, setup, gone, resting, quiet, ofStranger, elsewhere } = connections;
const align = (bench: Bench) => feedback.align(bench, context);

const kindOf = (kind: string) => `channels.connection.${kind}`;
const stream = (connection: number) => `channels.connection-${named(connection)}`;
const path = (connection: number | string) => `${one(connection)}/pause`;
const pause = ({ at }: Bench, connection: number | string, body?: string, caller: CallerName = "owner") =>
  at(path(connection), caller, { method: "POST", body });

const version = (bench: Bench, connection: number) =>
  count(bench, "SELECT current_version AS count FROM event_store_streams WHERE stream_id = $1", [stream(connection)]);
const event = (connection: number, kind: string, expectedVersion: number) => ({
  streamId: stream(connection),
  expectedVersion,
  context: byOwner,
  events: [{ eventType: kindOf(kind), payload: { connectionId: named(connection) } }],
});
/** Sells again, as only the TypeScript lets a seller do. */
async function resume(bench: Bench, ...paused: readonly number[]) {
  for (const connection of paused) {
    const seen = await version(bench, connection);
    for (const side of sides)
      await createPostgresEventStore({ pool: bench.databases.on(side, context) }).appendToStream(
        event(connection, "resumed", seen),
      );
  }
  await align(bench);
}

/** Pauses a connection, or finds it paused, and says how many events that took. */
async function paused(bench: Bench, name: string, connection: number, events: 0 | 1, door: Door, body?: string) {
  const before = await stored(bench);
  const { native } = await bench.compare.same(`${name}, ${door}`, 200, pause(bench, connection, body), { door });
  const told = () => {
    const { status, allowedActions } = native.json<Readonly<{ status: string; allowedActions: readonly string[] }>>();
    return [status, ...allowedActions];
  };
  expected(bench, `${name}, ${door}`, native, told, ["paused", "resume", "disconnect"]);
  bench.compare.note(name, (await stored(bench)) - before === events ? null : `is not ${events} events`);
}

/** Whoever pauses a connection is told what it is now, and pausing it again changes nothing. */
export async function pauses(bench: Bench) {
  const { compare, at } = bench;
  for (const [n, door] of doors.entries()) {
    for (const connection of [quiet, elsewhere]) {
      await paused(bench, "a connection that sells", connection, 1, door);
      for (const again of doors) await paused(bench, "one that is paused", connection, 0, again);
      await compare.same("the connection after a pause", 200, at(one(connection), "owner"));
    }
    await resume(bench, quiet, elsewhere);
    await compare.same(`the connection that sells again, ${n}`, 200, at(one(quiet), "owner"));
  }
  await paused(bench, "one to eBay that is paused", ebay, 0, "front");
  await paused(bench, "one that rests", resting, 0, "back");
  await paused(bench, "a mark and nothing after it", quiet, 1, "front", "\ufeff");
  await resume(bench, quiet);
}

export async function refusals(bench: Bench) {
  const { compare } = bench;
  const before = await stored(bench);
  for (const [name, connection, status] of [
    ["one that never sold", setup, 409],
    ["one without a page that never sold", streams.unread, 409],
    ["one that ended", gone, 409],
    ["one of another account", ofStranger, 404],
    ["nobody's", "nobody", 404],
    ["one with a long name", "a".repeat(128), 404],
    ["a name that is too long", "a".repeat(129), 400],
    ["a name of many dragons", "%F0%9F%90%89".repeat(128), 404],
    ["a history without a start", streams.headless, 400],
    ["a history that starts twice", streams.twice, 400],
    ["a history of something else", streams.unknownKind, 400],
    ["a history of another", streams.another, 400],
    ["a history that says more", streams.more, 400],
    ["a history that goes on after its end", streams.onAfterTheEnd, 400],
  ] as const)
    await compare.same(`a pause of ${name}`, status, pause(bench, connection));
  for (const body of [" ", "{}", "null", "0", "\ufeff\ufeff", "\0"])
    await compare.same(`a pause that says ${JSON.stringify(body)}`, 400, pause(bench, selling, body));
  await everyCaller(bench, "channels.manage", [
    ["POST", path("nobody"), 404, { body: "" }],
    ["POST", path("nobody"), 400],
  ]);
  compare.note("a pause that was refused", (await stored(bench)) === before ? null : "was stored");
}

/** Somebody has the connection for a moment, or changes it first; the host dies, or has one connection. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const behind = async (
    name: string,
    right: Readonly<Record<Side, number>>,
    hold: (client: PgPoolClient, side: Side) => Promise<unknown>,
  ) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const asked = sides.map((side) => compare.alone(name, side, pause(bench, quiet), "front", right[side]));
        await held.waiting(bench, context);
        await release();
        await Promise.all(asked);
      },
      context,
    );
    await align(bench);
    await compare.same(`${name}, afterwards`, 200, bench.at(one(quiet), "owner"));
  };
  await behind("a pause that waits for a moment", { typescript: 200, native: 200 }, (client) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream(quiet)]),
  );
  await resume(bench, quiet);
  // The TypeScript API fails at a connection somebody else has just changed, and the native host looks again.
  const seen = await version(bench, quiet);
  await behind("a pause behind another", { typescript: 500, native: 200 }, (client, side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      event(quiet, "paused", seen),
    ]),
  );
  compare.note("a pause behind another", (await version(bench, quiet)) === seen + 1 ? null : "is stored twice");
  await resume(bench, quiet);

  const kinds = feedback.deaths(kindOf("paused"));
  for (const death of kinds) {
    const name = `a pause after a death at ${death[0]}`;
    await feedback.dies(bench, death, pause(bench, quiet), 500, context);
    if (!death[2]) await paused(bench, name, quiet, 1, "front");
    for (const door of doors) await paused(bench, `${name}, again`, quiet, 0, door);
    await resume(bench, quiet);
  }
  await feedback.leaves(bench, kinds[0][1], pause(bench, quiet), 1, context);
  await paused(bench, "the pause of a caller who left, again", quiet, 0, "front");
  await resume(bench, quiet);
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await paused(bench, "a pause with one connection", quiet, 1, "front");
  await bench.restart();
  await resume(bench, quiet);
}

/** One pause many times, half of them at either host. */
export async function races(bench: Bench) {
  for (let round = 0; round < 3; round += 1) {
    const asks = feedback.times(() => pause(bench, quiet));
    await feedback.crowd(bench, "one pause many times", [200, 500], asks, () => 1, context);
    const seen = await version(bench, quiet);
    await createPostgresEventStore({ pool: bench.databases.on("native", context) }).appendToStream(
      event(quiet, "resumed", seen),
    );
  }
  await feedback.gaps(bench, context);
}
