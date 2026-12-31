import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { JsonValue } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import type { Answer, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { alert, theirWords } from "./platform-operations-fixtures";
import { operator, paths, type Line } from "./platform-operations-reads";
import { joins, parts, whileUnknown } from "./settlement-members";
import { crowded, deaths, times, writesIn } from "./writes";

type Told = Readonly<{ id: string; recordedAt: string }>;
type Named = Readonly<{ key?: string | undefined; seen?: string | undefined }>;
type Target = Readonly<{ alert: string; account: string }>;

const context = "platform-operations";
const ours = writesIn(context);
const settlement = writesIn("settlement");
const none = '"none"';
const review = "request-manual-payout-review";
const acknowledge = "acknowledge";
const taken = { action: acknowledge };
const recorded = "platform-operations.risk-alert.action-recorded";
const placed = "settlement.payout-review-hold.placed";
const doors = [
  ["front", "back"],
  ["back", "front"],
] as const satisfies readonly (readonly [Door, Door])[];

/** How many alerts and actions were made here. Each has a number of its own. */
let made = 0;
const next = () => (made += 1);
const key = () => id("raa", next());

const act = ({ at }: Bench, target: string, body: unknown, { key, seen }: Named = {}) =>
  at(`${paths.alerts}/${target}/actions`, operator, {
    method: "POST",
    ...(body === undefined ? {} : { body }),
    headers: {
      ...(key === undefined ? {} : { "Idempotency-Key": key }),
      ...(seen === undefined ? {} : { "If-Match": seen }),
    },
  });

/** An alert of its own, about an account of its own, that nobody has looked at. */
async function queued({ databases }: Bench, change: Line = {}): Promise<Target> {
  const row = alert(id("rsk", 9_000 + next()), "chargeback-velocity", {
    account_id: id("acc", 9_000 + next()),
    manual_payout_review_candidate: true,
    ...change,
  });
  for (const side of sides)
    await insert(databases.on(side, context), "platform_operations_risk_alert_queue_pages", row);
  return { alert: String(row.alert_id), account: String(row.account_id) };
}

/** How many events there are here, and how many Settlement has. */
const stored = async (bench: Bench) => [await ours.stored(bench), await settlement.stored(bench)] as const;
const align = async (bench: Bench) => {
  await ours.align(bench);
  await settlement.align(bench);
};
async function adds<T>(bench: Bench, name: string, actions: number, holds: number, during: () => Promise<T>) {
  const before = await stored(bench);
  const done = await during();
  const after = await stored(bench);
  const more = after.map((count, index) => count - before[index]!).join(" and ");
  bench.compare.note(name, more === `${actions} and ${holds}` ? null : `stored ${more}`);
  return done;
}
/** What each side says is so of the one it told. */
function told(bench: Bench, name: string, { native }: Readonly<{ native: Answer }>, right: Line) {
  for (const [part, value] of Object.entries(right))
    expected(bench, `${name}: ${part}`, native, () => native.json<Line>()[part], value);
}
async function refused(
  bench: Bench,
  name: string,
  status: number,
  reason: string,
  ask: Parameters<Bench["compare"]["same"]>[2],
  door: Door = "front",
) {
  const { native } = await bench.compare.same(name, status, ask, { door });
  expected(bench, name, native, () => native.json<{ error: Line }>().error.reason, reason);
}

/** Nothing is stored for what cannot be done, and the reason is the same. */
export async function refusals(bench: Bench) {
  const { compare, at } = bench;
  await align(bench);
  const target = await queued(bench);
  const quiet = await queued(bench, { manual_payout_review_candidate: false });
  const long = await queued(bench, { alert_id: "r".repeat(490) });
  await adds(bench, "what was refused", 0, 0, async () => {
    for (const body of [
      undefined,
      "",
      "{",
      "null",
      [],
      [acknowledge],
      '"acknowledge"',
      7,
      {},
      { action: null },
      { action: [acknowledge] },
      { action: "nothing", note: [] },
      { action: ` ${acknowledge}` },
      { action: "Acknowledge" },
      { action: "toString" },
    ])
      await refused(
        bench,
        `an action that is ${JSON.stringify(body)}`,
        400,
        "invalid-request",
        act(bench, target.alert, body),
      );
    for (const named of ["", "raa_1", id("rca", 1), id("raa", 1).toLowerCase(), `${id("raa", 1)}, ${id("raa", 1)}`])
      await refused(
        bench,
        `the id ${named}`,
        400,
        "invalid-request",
        act(bench, target.alert, { action: review }, { key: named }),
      );
    for (const seen of ["", "none", "*", '""', '"none", "none"', '"2026-12-29"', '"2026-13-29T10:00:00Z"'])
      await refused(
        bench,
        `a page that showed ${seen}`,
        400,
        "invalid-request",
        act(bench, target.alert, taken, { key: key(), seen }),
      );
    for (const more of [{}, { key: key() }, { seen: none }] as const) {
      const how = `with ${Object.keys(more).join()}`;
      for (const action of [review, acknowledge])
        await refused(
          bench,
          `${action} of no alert ${how}`,
          404,
          "alert-not-found",
          act(bench, "rsk_nobody", { action, note: "a".repeat(501) }, more),
        );
      for (const note of [undefined, "a".repeat(501)])
        await refused(
          bench,
          `a review nobody may ask for ${how}`,
          400,
          "action-not-allowed",
          act(bench, quiet.alert, { action: review, note }, more),
        );
      for (const [what, alertId, note] of [
        ["a note that is too long", target.alert, "a".repeat(501)],
        ["a note with too many units", target.alert, `${"\u{1f409}".repeat(250)}.`],
        ["an alert whose name is too long", long.alert, " \ufeff"],
      ] as const)
        await refused(
          bench,
          `${what} ${how}`,
          400,
          "note-too-long",
          act(bench, alertId, { action: review, note }, more),
        );
    }
    const zero = at(`${paths.alerts}/rsk%00/actions`, operator, { method: "POST", body: taken });
    await compare.same("an action on a zero", 500, zero, { relayed: true });
    const half = act(bench, target.alert, '{"action":"acknowledge","note":"\\ud83d"}');
    await compare.alone("half a character", "typescript", half, "front", 500);
    await compare.alone("half a character", "native", half, "front", 400);
    await align(bench);
    for (const action of [review, acknowledge]) {
      await compare.same(`${action} with a zero`, 500, act(bench, target.alert, { action, note: "a\0" }));
      await align(bench);
    }
  });
  await compare.same("the alert nobody acted on", 200, at(`${paths.alerts}/${target.alert}`, operator));
}

/** Who may do something about an alert, and who may ask for a review. */
export async function writers(bench: Bench) {
  const path = `${paths.alerts}/rsk_nobody/actions`;
  await everyCaller(bench, "reported-content.view", [
    ["POST", path, 400],
    ["POST", path, 404, { body: taken }],
    ["POST", path, 404, { body: { action: review }, needs: "payout-review-holds.manage" }],
  ]);
}

/** One host answers for what the other did, before and after the page has it. */
export async function across(bench: Bench) {
  const { compare, at } = bench;
  for (const [n, action] of [review, acknowledge, review, acknowledge].entries()) {
    const [here, there] = doors[n % 2 ? 1 : 0];
    const target = await queued(bench, n === 1 ? { manual_payout_review_candidate: false } : {});
    const name = `${action} ${n}`;
    const holds = action === review ? 1 : 0;
    // Without a note the hold names the alert.
    const wish = n === 2 ? { action } : { action, note: ` ${theirWords} ${n}\n`, more: [] };
    const first = { key: key(), ...(n < 3 ? { seen: none } : {}) };
    const done = await adds(bench, name, 1, holds, () =>
      compare.same(`${name}, ${here}`, 200, act(bench, target.alert, wish, first), { door: here }),
    );
    told(bench, name, done, { id: first.key });
    await adds(bench, `${name} again`, 0, 0, async () => {
      for (const door of [there, here]) {
        const again = act(bench, target.alert, { ...wish, note: wish.note?.trim() ?? " " }, { ...first, seen: none });
        const answers = await compare.same(`${name} again, ${door}`, 200, again, { door });
        for (const side of sides)
          compare.note(`${name} again, ${side}`, answers[side].text === done[side].text ? null : "is another one");
        for (const other of [
          { ...wish, note: "Another." },
          { ...wish, action: action === review ? acknowledge : review },
        ])
          await refused(
            bench,
            `another by the id of ${name}, ${door}`,
            400,
            "action-id-reused",
            act(bench, target.alert, other, first),
            door,
          );
        // Its page was drawn before this one.
        for (const late of [review, acknowledge])
          await refused(
            bench,
            `${late} from a page before ${name}, ${door}`,
            409,
            "action-outdated",
            act(bench, target.alert, { action: late }, { key: key(), seen: none }),
            door,
          );
      }
    });
    await bench.sync();
    const shown = await compare.same(`the page after ${name}`, 200, at(`${paths.alerts}/${target.alert}`, operator));
    told(bench, `the page after ${name}`, shown, { last_action: action });
    // The page names what it showed as it reads it, or as the answer told it.
    const latest = (side: Side, isTold: boolean) =>
      isTold ? done[side].json<Told>().recordedAt : String(shown[side].json<Line>().last_action_at);
    const more = key();
    await adds(bench, `one more after ${name}`, 1, 0, () =>
      compare.same(
        `one more after ${name}`,
        200,
        (side) => act(bench, target.alert, taken, { key: more, seen: `"${latest(side, n % 2 === 0)}"` }),
        { door: there },
      ),
    );
    await refused(
      bench,
      `one from the page before that, after ${name}`,
      409,
      "action-outdated",
      (side) => act(bench, target.alert, taken, { seen: `"${latest(side, n % 2 === 1)}"` }),
      here,
    );
    // Without an id each is one of its own, and an account is held once.
    if (n !== 1)
      await adds(bench, `reviews without a page after ${name}`, 2, 1 - holds, async () => {
        for (const door of [here, there])
          await compare.same(`a review after ${name}, ${door}`, 200, act(bench, target.alert, { action: review }), {
            door,
          });
      });
  }
  await bench.sync();
  await compare.same("the queue after all that", 200, at(paths.alerts, operator));
}

/** A page shows no action while the queue has not read it, or because it never will. */
export async function unshown(bench: Bench) {
  const { compare, databases, at } = bench;
  const target = await queued(bench);
  const ask = (seen: string) => act(bench, target.alert, taken, { key: key(), seen });
  await compare.same("an action the queue has not read", 200, act(bench, target.alert, taken));
  await refused(bench, "one from a page before the queue read it", 409, "action-outdated", ask(none));
  await bench.sync();
  // A replay read the action before the alert.
  for (const side of sides)
    await databases.on(side, context).query(
      `UPDATE platform_operations_risk_alert_queue_pages SET status = 'needs-review', last_action = NULL,
        last_action_at = NULL WHERE alert_id = $1`,
      [target.alert],
    );
  await refused(
    bench,
    "one from a page that showed another",
    409,
    "action-outdated",
    ask('"2026-12-01T10:00:00.000Z"'),
  );
  await compare.same("one from a page that never shows it", 200, ask(none), { door: "back" });
  await refused(bench, "one more from that page", 409, "action-outdated", ask(none));
  await bench.sync();
  await compare.same("the alert after that", 200, at(`${paths.alerts}/${target.alert}`, operator));
}

/** Nobody holds the payouts of an account they belong to, nor while that is not known. They can still acknowledge. */
export async function ofTheirOwn(bench: Bench) {
  const { compare } = bench;
  const isRefused = (name: string, status: number, reason: string, target: Target) =>
    adds(bench, name, 0, 0, async () => {
      for (const more of [{}, { key: key(), seen: none }])
        await refused(bench, name, status, reason, act(bench, target.alert, { action: review }, more));
    });
  const signedIn = await queued(bench, { account_id: accounts.platform });
  await isRefused("the account they are signed in to", 403, "own-account", signedIn);
  const another = await queued(bench);
  await joins(bench, 9, another.account);
  await isRefused("another account of theirs", 403, "own-account", another);
  await compare.same("a look at their own", 200, act(bench, another.alert, taken, { key: key(), seen: none }));
  await parts(bench, 9, another.account);
  const other = await queued(bench);
  await whileUnknown(bench, 9, async (why, isKnown) => {
    if (!isKnown) await isRefused(`an account ${why}`, 503, "accounts-unread", other);
    await isRefused(`the account they are signed in to ${why}`, 403, "own-account", signedIn);
  });
  await adds(bench, "a review when all is known", 1, 1, () =>
    compare.same("a review when all is known", 200, act(bench, other.alert, { action: review })),
  );
  await bench.sync();
}

const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;
const beside =
  (
    { databases }: Bench,
    of: "platform-operations" | "settlement",
    streamId: string,
    eventType: string,
    payload: Readonly<Record<string, JsonValue>>,
  ) =>
  (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, of) }).appendToStreamsInTransaction(client, [
      { streamId, expectedVersion: "no_stream", context: audit, events: [{ eventType, payload }] },
    ]);

/** Somebody else has what an action needs for a moment. */
export async function heldUp(bench: Bench) {
  const { compare } = bench;
  const other = key();
  const behind = async (
    name: string,
    of: "platform-operations" | "settlement",
    holds: (target: Target) => ReturnType<typeof beside>,
    ask: (target: Target) => ReturnType<typeof act>,
    status: number,
    [actions, held_]: readonly [number, number],
  ) => {
    const target = await queued(bench);
    await adds(bench, name, actions, held_, () =>
      held.blocking(
        bench,
        holds(target),
        async (release) => {
          const answer = compare.same(name, status, ask(target));
          await held.waiting(bench, of);
          await release();
          await answer;
        },
        of,
      ),
    );
    await align(bench);
  };
  const acted = (target: Target) =>
    beside(bench, context, `platform-operations.risk-alert-${target.alert}`, recorded, {
      actionId: other,
      alertId: target.alert,
      action: acknowledge,
      note: null,
      operatorUserId: id("usr", 9),
      recordedAt: new Date().toISOString(),
    });
  const page = () => ({ key: key(), seen: none });
  // What stores an event here is that of whoever was first, and what follows it.
  await behind("a look behind another", context, acted, ({ alert }) => act(bench, alert, taken, page()), 409, [1, 0]);
  await behind(
    "the same look behind itself",
    context,
    acted,
    ({ alert }) => act(bench, alert, taken, { key: other, seen: none }),
    200,
    [1, 0],
  );
  await behind("a look without a page", context, acted, ({ alert }) => act(bench, alert, taken), 200, [2, 0]);
  // The payouts are held by then, so it is recorded all the same.
  for (const [name, more] of [
    ["a review behind a look", page()],
    ["a review without a page", {}],
  ] as const)
    await behind(name, context, acted, ({ alert }) => act(bench, alert, { action: review }, more), 200, [2, 1]);
  for (const [name, kind, holds] of [
    ["a review behind somebody else's hold", placed, 1],
    ["a review behind a release", "settlement.payout-review-hold.released", 2],
  ] as const)
    await behind(
      name,
      "settlement",
      ({ account }) =>
        beside(bench, "settlement", `settlement.payout-review-hold-${account}`, kind, {
          factSchemaVersion: 1,
          accountId: account,
          reason: "Me.",
          source: "operator",
          sourceReference: null,
        }),
      ({ alert }) => act(bench, alert, { action: review }, page()),
      200,
      [1, holds],
    );
  await bench.sync();
}

/** An action is sent again after the host died, and is there once, as is the hold. */
async function again(bench: Bench, name: string, ask: ReturnType<typeof act>, actions: number, holds: number) {
  await adds(bench, name, actions, holds, async () => {
    for (const door of doors[0]) await bench.compare.same(`${name}, ${door}`, 200, ask, { door });
  });
}

/** The host dies before or while something is stored, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const wish = async (action: string) =>
    act(bench, (await queued(bench)).alert, { action }, { key: key(), seen: none });
  const kinds = deaths(recorded);
  for (const action of [review, acknowledge])
    for (const death of kinds) {
      const ask = await wish(action);
      await ours.dies(bench, death, ask, 500);
      await align(bench);
      // The payouts were held before.
      await again(bench, `${action} after a death at ${death[0]}`, ask, death[2] ? 0 : 1, 0);
    }
  const [event] = deaths(placed);
  const ask = await wish(review);
  await settlement.dies(bench, event, ask, 500);
  await align(bench);
  await again(bench, "a review after a death at its hold", ask, 1, 1);
  const left = await wish(review);
  await ours.leaves(bench, kinds[0][1], left, 1);
  await align(bench);
  await again(bench, "the review of a caller who left", left, 0, 0);
  await bench.sync();
}

/** Settlement holds the same on both sides. */
export async function heldAlike({ compare, databases }: Bench) {
  const rows = await compare.rows(
    "what Settlement stored",
    (side) => databases.on(side, "settlement"),
    "SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position",
  );
  compare.note("what Settlement stored", rows > 0 ? null : "is nothing");
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  // The host dies once the payouts are held, and the other side goes on.
  const [, commit] = deaths(placed);
  const late = act(bench, (await queued(bench)).alert, { action: review }, { key: key(), seen: none });
  // Here the other side records its action, so the one after the death has to get the same position.
  await align(bench);
  await settlement.dies(bench, commit, late, 500);
  await again(bench, "a review after a death behind its hold", late, 1, 0);

  const wish = { action: review };
  for (let round = 0; round < 3; round += 1) {
    const one = act(bench, (await queued(bench)).alert, wish, { key: key(), seen: none });
    const same = await adds(bench, "one review many times", 1, 1, () =>
      ours.crowd(
        bench,
        "one review many times",
        [200],
        times(() => one),
        () => 1,
      ),
    );
    compare.note("one review many times", new Set(same.map(({ text }) => text)).size === 1 ? null : "is told as many");
    const { alert } = await queued(bench);
    await ours.crowd(
      bench,
      "many looks from one page",
      [200, 409],
      times(() => act(bench, alert, taken, { key: key(), seen: none })),
      () => 1,
    );
    // Many alerts about one account: it is held once.
    const { account } = await queued(bench);
    const kinds = Array.from({ length: crowded }, (_, n) => `parity-${n}`);
    const alerts = await Promise.all(kinds.map((kind) => queued(bench, { account_id: account, alert_kind: kind })));
    const [, before] = await stored(bench);
    await ours.crowd(
      bench,
      "many reviews of one account",
      [200, 409],
      times((n) => act(bench, alerts[n]!.alert, wish, { key: key(), seen: none })),
      (done) => done,
    );
    compare.note(
      "many reviews of one account",
      (await stored(bench))[1] === before + 1 ? null : "hold it more than once",
    );
  }
  await ours.gaps(bench);
  await settlement.gaps(bench);
  await bench.sync();
}
