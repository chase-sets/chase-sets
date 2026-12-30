import { everyCaller, type Bench } from "./bench";
import type { CallerName } from "./callers";
import { inForce, withdrawn } from "./channels-closures";
import { streams } from "./channels-fixtures";
import { attention } from "./channels-reads";
import { connections, failsAlike, named } from "./channels-words";
import { align, context, dies, doors, everywhere, leaves, stored } from "./channels-writes";
import type { Door } from "./compare";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { deaths } from "./writes";

const { selling, ebay, setup, gone, resting, quiet, ofStranger } = connections;
const path = (connection: number | string) => `${attention(connection)}/resolve`;
const say = (reasonCode: unknown, generation: unknown = 1, resolutionReason: unknown = "handled-on-channel") => ({
  reasonCode,
  generation,
  resolutionReason,
});
const resolve = ({ at }: Bench, connection: number | string, body: unknown, caller: CallerName = "owner") =>
  at(path(connection), caller, { method: "POST", body });
const other = (door: Door): Door => (door === "front" ? "back" : "front");

/** What one answer comes to, and how many events it stores. */
async function comes(
  bench: Bench,
  name: string,
  connection: number,
  body: unknown,
  [outcome, events]: readonly [outcome: "resolved" | "inert" | "stale", events: number],
  door: Door = "front",
) {
  const before = await stored(bench);
  const status = outcome === "stale" ? 409 : 200;
  const { native } = await bench.compare.same(`${name}, ${door}`, status, resolve(bench, connection, body), { door });
  expected(bench, name, native, () => native.json<Readonly<{ outcome: string }>>().outcome, outcome);
  const more = (await stored(bench)) - before;
  bench.compare.note(name, more === events ? null : `stored ${more} events`);
}

const policy = "channels.connection-health";
const judged = (consecutiveFailureThreshold: number) => ({
  windowSeconds: 900,
  consecutiveFailureThreshold,
  failureBudgetCount: 5,
});
/** Has a policy of health in force that somebody has made, or that nobody can say who did. */
async function decided(bench: Bench, value: unknown, by: string | null) {
  await inForce(bench, policy, value);
  await everywhere(bench, "DELETE FROM platform_policy_document_history WHERE document_id = $1", [policy]);
  if (by === null) return;
  await everywhere(
    bench,
    `INSERT INTO platform_policy_document_history (history_id, event_id, document_id, policy_key, event_type,
        actor_user_id, status, value, effective_from, recorded_at)
      SELECT 1, $2, document_id, policy_key, 'made', 'usr_1', status, value, effective_from, updated_at
      FROM platform_policy_documents WHERE document_id = $1`,
    [policy, by],
  );
}

/** Whoever answers what waits is told what became of it, and what one host stored the other finds. */
export async function resolutions(bench: Bench) {
  const { compare, at } = bench;
  const seen = async (name: string) => {
    for (const connection of [selling, ebay, quiet])
      await compare.same(`what waits after ${name}`, 200, at(attention(connection), "owner"));
    await align(bench);
  };
  // The health of the first was judged by another policy, by which one of its reasons had not begun to fail.
  await comes(bench, "one nobody knows", selling, say("credential", 9), ["stale", 1]);
  await seen("another policy");
  for (const [n, [name, body, right]] of (
    [
      ["one that is over", say("subscription"), ["stale", 0]],
      ["one that was answered", say("credential"), ["inert", 0]],
      ["one that waits", say("polling", 1, "reconnected"), ["resolved", 1]],
      ["one that opened again", say("provider-rate", 2, "reselected-setup"), ["resolved", 2]],
      ["one as it was before", say("provider-rate", 1), ["stale", 0]],
      ["one that was about something else", say("sale-follow-up"), ["inert", 0]],
      ["one of the connector", say("connector-liveness", 1, "no-action-required"), ["resolved", 2]],
      ["one that was never opened", say("drift"), ["stale", 0]],
    ] as const
  ).entries()) {
    const door = doors[n % 2]!;
    await comes(bench, name, selling, body, right, door);
    const twice = right[0] === "resolved" ? "inert" : right[0];
    await comes(bench, `${name}, again`, selling, body, [twice, 0], other(door));
  }
  await comes(bench, "one of a paused connection", ebay, say("drift", 1, "inventory-adjusted-separately"), [
    "resolved",
    2,
  ]);
  await comes(bench, "one that was answered while it was paused", ebay, say("seller-setup"), ["inert", 0], "back");
  await seen("answers");
  for (const [name, connection] of [
    ["one of a connection without health", resting],
    ["one of a connection that sells and is well", quiet],
    ["one of a connection that never sold", setup],
    ["one of a connection that ended", gone],
    ["one of a connection nobody has looked at", streams.placeless],
    ["one of a connection whose history goes on", streams.another],
  ] as const)
    for (const door of doors) await comes(bench, name, connection, say("drift"), ["stale", 0], door);
  await seen("nothing");

  // Another policy is in force from now on, one nobody can read, and one nobody can say who made.
  for (const [name, value, by] of [
    ["a stricter policy", judged(1), "evt_1"],
    ["the same policy, revised", judged(1), "evt_2"],
    ["a milder policy", judged(100), "evt_3"],
    ["a policy nobody can read", {}, "evt_4"],
    ["a policy nobody made", judged(2), null],
  ] as const) {
    await decided(bench, value, by);
    for (const connection of [selling, quiet, ebay])
      for (const door of doors)
        await comes(bench, `one after ${name}`, connection, say("credential", 7), ["stale", 0], door);
    await seen(name);
  }
  const degraded = `UPDATE channel_connection_health SET state = 'degraded', reasons = (
      SELECT jsonb_agg(CASE WHEN reason->>'reasonCode' = 'polling'
        THEN reason || '{"state":"degraded","generation":3,"consecutiveFailures":2}' ELSE reason END)
      FROM jsonb_array_elements(reasons) AS reason) WHERE connection_id = $1`;
  await everywhere(bench, degraded, [named(selling)]);
  await decided(bench, judged(2), "evt_5");
  await comes(bench, "one that a policy makes fail", selling, say("polling", 3), ["resolved", 3]);
  await withdrawn(bench, policy);
  await everywhere(bench, "DELETE FROM platform_policy_document_history WHERE document_id = $1", [policy]);
  await comes(bench, "one after no policy", selling, say("polling", 3), ["inert", 0], "back");
  await seen("every policy");
}

/** What nobody can answer is refused, and stores nothing. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  const before = await stored(bench);
  for (const [name, body] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["nothing", {}],
    ["a word more", { ...say("drift"), more: 1 }],
    ["a reason nobody knows", say("nobody")],
    ["no reason", say(null)],
    ["no generation", say("drift", 0)],
    ["half a generation", say("drift", 1.5)],
    ["a generation in words", say("drift", "1")],
    ["a large generation", say("drift", 2 ** 53)],
    ["an answer nobody knows", say("drift", 1, "gone")],
    ["the workers' answer", say("drift", 1, "recovered-automatically")],
    ["nothing right", say("nobody", 0, "gone")],
    ["no generation and no answer", say("drift", 0, "gone")],
  ] as const)
    for (const door of doors) await compare.same(`${name}, ${door}`, 400, resolve(bench, selling, body), { door });
  for (const [name, connection, status] of [
    ["another account's", ofStranger, 404],
    ["nobody's", "nobody", 404],
    ["one without a start", streams.headless, 404],
    ["a name that is too long", "a".repeat(300), 400],
  ] as const)
    await compare.same(`an answer for ${name}`, status, resolve(bench, connection, say("drift")));
  for (const history of [streams.unknownKind, streams.more])
    await failsAlike(bench, `an answer for ${history}`, resolve(bench, history, say("drift")));
  const spoil = (value: string) =>
    everywhere(bench, "UPDATE channel_connection_health SET reasons = $2::jsonb WHERE connection_id = $1", [
      named(quiet),
      value,
    ]);
  for (const value of ['[{"reasonCode":"drift"}]', "{}"]) {
    await spoil(value);
    for (const door of doors)
      await compare.same("an answer to health nobody can read", 400, resolve(bench, quiet, say("drift")), { door });
  }
  await spoil("[]");
  await everyCaller(bench, "channels.manage", [
    ["POST", path("nobody"), 404, { body: say("drift") }],
    ["POST", path("nobody"), 400],
  ]);
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
}

/** Somebody else holds the connection, the host dies, or it has one connection. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const opens = (generation: number) =>
    everywhere(
      bench,
      `UPDATE channel_connection_health SET reasons = (
          SELECT jsonb_agg(CASE WHEN reason->>'reasonCode' = 'credential'
            THEN reason || jsonb_build_object('state', 'failing', 'generation', $2::int) ELSE reason END)
          FROM jsonb_array_elements(reasons) AS reason) WHERE connection_id = $1`,
      [named(selling), generation],
    );
  let generation = 10;
  const next = async () => {
    generation += 1;
    await opens(generation);
    return say("credential", generation);
  };
  const waits = await next();
  await held.blocking(
    bench,
    (client) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [
        `channels.connection-${named(selling)}`,
      ]),
    async (release) => {
      const asked = compare.same("an answer that waits", 200, resolve(bench, selling, waits));
      await held.waiting(bench, context);
      await release();
      await asked;
    },
    context,
  );
  for (const kind of ["opened", "resolved"])
    for (const death of deaths(`channels.connection.attention-${kind}`)) {
      const body = await next();
      await dies(bench, death, resolve(bench, selling, body), 500);
      await comes(bench, `an answer after ${death[0]}`, selling, body, death[2] ? ["inert", 0] : ["resolved", 2]);
    }
  const body = await next();
  const [resolved] = deaths("channels.connection.attention-resolved");
  await leaves(bench, resolved[1], resolve(bench, selling, body), 2);
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await comes(bench, "an answer with one connection", selling, await next(), ["resolved", 2]);
  await bench.restart();
  await align(bench);
}
