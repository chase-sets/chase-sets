import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { trap } from "./collections-failures";
import type { Ask, AskOf } from "./compare";
import { readable, type Answer } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { contextOf } from "./marketplace-histories";
import { most } from "./marketplace-limits";
import { complaint, shown } from "./marketplace-review-reports";
import {
  align,
  answer,
  both,
  change,
  context,
  events,
  idsOf,
  ordered,
  praise,
  refused,
  revealed,
  reviewOf,
  submit,
  tell,
  thanks,
} from "./marketplace-review-told";
import type { Row } from "./marketplace-words";
import * as strikes from "./platform-operations-feedback";
import { accounts, id } from "./callers";

const of = { of: context, status: 201 } as const;

/** How soon to come back differs by how long the sides took. */
export const soon = ({ text }: Answer) => readable(text.replace(/(?<="retryAfterSeconds":)\d+/u, "0"));

/** An account sends so many and no more, on each host. It has sent fewer than twenty of each before this. */
export async function limited(bench: Bench) {
  const { compare } = bench;
  const nothing = both("rev_1");
  for (const [name, ask, allowed, others] of [
    [
      "reviews",
      submit(bench, {}, "recovery"),
      most.authored,
      [
        submit(bench, "{", "recovery"),
        ...(["update", "reply"] as const).map((step) => change(bench, nothing, step, "recovery")),
      ],
    ],
    ["reports", change(bench, nothing, "report", "recovery", {}), most.reported, []],
  ] as const satisfies readonly (readonly [string, AskOf, number, readonly AskOf[]])[]) {
    const passed: Record<Side, number> = { typescript: 0, native: 0 };
    for (let sent = 0; sent <= allowed; sent += 20)
      for (const answers of await Promise.all(Array.from({ length: 20 }, () => compare.ask(ask))))
        for (const side of ["typescript", "native"] as const) passed[side] += answers[side].status === 429 ? 0 : 1;
    const { typescript, native } = passed;
    const isRight = [typescript, native].every((sent) => sent <= allowed && sent > allowed - 20);
    compare.note(`how many ${name} one may send`, isRight ? null : `is ${typescript} and ${native}`);
    for (const [n, other] of [ask, ...others].entries())
      await compare.same(`one of too many ${name}, ${n}`, 429, other, { told: soon });
  }
  // Taking one back is not limited, and neither is anybody else.
  await refused(
    bench,
    "one taken back after that",
    "Review not found.",
    change(bench, nothing, "withdraw", "recovery"),
  );
  await refused(bench, "one of another account", "Order is required.", submit(bench, {}));
  await compare.same("one who may not write", 403, submit(bench, {}, "viewer"));
}

/** Somebody else changes a review between the read and the write of a change. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  const behind = "Expected stream version does not match current version.";
  for (const [step, isShown] of [
    ["update", false],
    ["withdraw", false],
    ["reply", true],
  ] as const) {
    const one = await reviewOf(bench, isShown ? [revealed] : []);
    await bench.sync();
    const streamId = `marketplace.review-${one}`;
    const beside = (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
        {
          streamId,
          expectedVersion: isShown ? 2 : 1,
          context: contextOf(accounts.stranger),
          events: [{ eventType: `marketplace.review.${revealed[0]}`, payload: { reviewId: one, ...revealed[1] } }],
        } as unknown as Parameters<
          ReturnType<typeof createPostgresEventStore>["appendToStreamsInTransaction"]
        >[1][number],
      ]);
    const row = (client: PgPoolClient) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [streamId]);
    const ask = () =>
      change(
        bench,
        both(one),
        step,
        isShown ? "owner" : "stranger",
        isShown ? answer() : { rating: 3, feedback: "Held up." },
      );
    for (const [name, hold, status] of [
      ["behind somebody else", beside, 409],
      ...(isShown ? ([["that waits for a moment", row, 201]] as const) : []),
    ] as const)
      await held.blocking(
        bench,
        hold,
        async (release) => {
          const told = `${step} ${name}`;
          const asked =
            status === 409 ? refused(bench, told, behind, ask(), { status }) : compare.same(told, status, ask());
          await held.waiting(bench, context);
          await release();
          await asked;
        },
        context,
      );
    await align(bench);
  }
  await bench.sync();
}

/**
 * Shows the review of the other side here too, as the worker does after a host died between the two. The buyer's
 * request did it there, so the event names the buyer's user.
 */
async function showOther(bench: Bench, ask: Ask) {
  const { rows } = await bench.databases.on("native", context).query<{ review: string }>(
    `SELECT payload->>'reviewId' AS review FROM event_store_events
      WHERE event_type = 'marketplace.review.submitted' AND payload->>'orderId' = $1 AND for_account_id = $2`,
    [(ask.body as Row).orderId, accounts.owner],
  );
  const reviewId = rows[0]!.review;
  const shown = { reviewId, revealedAt: new Date().toISOString(), reason: "counterpart-submitted" };
  await tell(
    bench,
    `marketplace.review-${reviewId}`,
    [["marketplace.review.revealed", shown]],
    1,
    ["native"],
    id("usr", 3),
  );
}

/**
 * What was missing here after a death was stored later than on the other side, which did all of it at once. Gives
 * it the place and the trace it has there, so that everything stored can be compared.
 */
export async function moved(bench: Bench, name: string, kind: string) {
  const { compare, databases } = bench;
  type Place = Readonly<{ place: string; trace: string | null; span: string | null; parent: string | null }>;
  const places = async (side: Side) =>
    (
      await databases.on(side, context).query<Place>(
        `SELECT global_position::text AS place, trace_id AS trace, span_id AS span, parent_span_id AS parent
          FROM event_store_events WHERE event_type = $1`,
        [kind],
      )
    ).rows;
  const [there, here] = [await places("typescript"), await places("native")];
  const only = (one: readonly Place[], other: readonly Place[]) =>
    one.filter(({ place }) => !other.some((known) => known.place === place));
  const [missing, late] = [only(there, here), only(here, there)];
  if (missing.length > 1 || missing.length !== late.length)
    compare.note(`${name}, the ${kind}`, `has ${missing.length} places of its own there and ${late.length} here`);
  for (const [n, { place, trace, span, parent }] of missing.entries())
    await databases.on("native", context).query(
      `UPDATE event_store_events SET global_position = $2, trace_id = $3, span_id = $4, parent_span_id = $5
        WHERE global_position = $1`,
      [late[n]?.place, place, trace, span, parent],
    );
}
/** The host dies before or while something is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const again = async (name: string, ask: Ask, more: number) => {
    const before = await events(bench);
    for (const door of ["front", "back"] as const)
      // The other side did all of it at once, so what was missing here has a later place.
      if (more === 1 && name.endsWith("the commit"))
        for (const side of sides) await compare.alone(`${name}, ${door}`, side, ask, door, 201);
      else await compare.same(`${name}, ${door}`, 201, ask, { door });
    compare.note(name, (await events(bench)) === before + more ? null : "did not store the rest once");
  };
  const review = async () => submit(bench, praise(await ordered(bench)));
  /** The one with which both are written. */
  const second = async () => {
    const order = await ordered(bench);
    await compare.same("the first of two", 201, submit(bench, thanks(order), "owner"));
    await bench.sync();
    return submit(bench, praise(order));
  };
  const report = async () => change(bench, both(await shown(bench)), "report", "owner", complaint())("native");
  const attempt = "marketplace.mutation-attempt.completed";
  for (const [name, kind, make, refusedAs, missing] of [
    ["a review", "marketplace.review.submitted", review, 500, [2, 0]],
    ["a review with its attempt", attempt, review, 500, [2, 0]],
    // It is stored, and what is not shown yet is shown by the worker.
    ["a review that shows both", "marketplace.review.revealed", second, 201, [0, 0]],
    ["a report", "marketplace.report.submitted", report, 500, [2, 1]],
    ["the attempt of a report", attempt, report, 500, [1, 0]],
  ] as const satisfies readonly (readonly [string, string, () => Promise<Ask>, number, readonly [number, number]])[])
    for (const [n, death] of strikes.deaths(kind).entries()) {
      const ask = await make();
      await strikes.dies(bench, death, ask, refusedAs, of);
      await again(`${name} after a death at ${death[0]}`, ask, missing[n]!);
      if (kind === "marketplace.review.revealed" && n === 1) await showOther(bench, ask);
      for (const stored of new Set([kind, attempt])) await moved(bench, name, stored);
      await align(bench);
    }
  // A database that refuses to show them has stored the review all the same.
  const ask = await second();
  const [[, shows]] = strikes.deaths("marketplace.review.revealed");
  const undo = await Promise.all(sides.map((side) => trap(bench.databases.on(side, context), true, shows)));
  await compare.same("a review that cannot be shown", 201, ask);
  for (const drop of undo) await drop();
  await align(bench);
  await again("a review that could not be shown", ask, 0);
  const isLogged = bench.hosts.logs().includes("marketplace.review.not-revealed");
  compare.note("the log of a review that could not be shown", isLogged ? null : "does not say so");
  const [[, inserted]] = strikes.deaths(attempt);
  for (const [name, make] of [
    ["a review", review],
    ["a report", report],
  ] as const) {
    const ask = await make();
    await strikes.leaves(bench, inserted, ask, 2, of);
    await again(`${name} of a caller who left`, ask, 0);
  }
  await bench.sync();
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const crowd = async (
    name: string,
    allowed: readonly number[],
    ask: () => AskOf,
    stored: (done: number) => number,
    isOne = false,
  ) => {
    const one = ask();
    const asks = strikes.times(() => {
      const asked = isOne ? one : ask();
      return typeof asked === "function" ? asked("native") : asked;
    });
    const answers = await strikes.crowd(bench, name, allowed, asks, stored, context);
    if (isOne) compare.note(name, new Set(answers.map(({ text }) => text)).size === 1 ? null : "is told as many");
  };
  for (let round = 0; round < 3; round += 1) {
    const order = await ordered(bench);
    await crowd(
      "one review many times",
      [201],
      () => submit(bench, praise(order)),
      () => 2,
      true,
    );
    const wanted = await ordered(bench);
    await crowd(
      "many reviews of one order",
      [201, 400],
      () => submit(bench, praise(wanted)),
      (done) => (done === 1 ? 2 : -1),
    );
    const mine = both(await reviewOf(bench, []));
    const theirs = both(await shown(bench));
    const update = () => change(bench, mine, "update", "stranger", { rating: 2 });
    await crowd("many updates", [200, 409], update, (done) => done);
    await crowd(
      "one taken back many times",
      [200, 409],
      () => change(bench, mine, "withdraw", "stranger"),
      () => 1,
    );
    const reply = () => change(bench, theirs, "reply", "owner", answer());
    const other = both(await shown(bench));
    await crowd(
      "one reply many times",
      [201],
      () => change(bench, other, "reply", "owner", answer()),
      () => 2,
      true,
    );
    await crowd("many replies", [201, 400, 409], reply, (done) => (done === 1 ? 2 : -1));
    const report = (body = complaint()) => change(bench, theirs, "report", "owner", body);
    await crowd("many reports", [201, 409], report, (done) => (done === 1 ? 2 : -1));
    await crowd(
      "one report many times",
      [201],
      () => change(bench, other, "report", "owner", complaint()),
      () => 2,
      true,
    );
  }
  // Both write at once: nobody has seen the other's, and the worker shows both.
  const order = await ordered(bench);
  const [one, two] = await Promise.all([
    compare.alone("the buyer's", "native", submit(bench, praise(order)), "front", 201),
    compare.alone("the seller's", "native", submit(bench, thanks(order), "owner"), "back", 201),
  ]);
  compare.note(
    "both at once",
    idsOf({ typescript: one, native: two }).native.startsWith("rev_") ? null : "are not both",
  );
  await strikes.gaps(bench, context, 1);
  await bench.sync();
}
