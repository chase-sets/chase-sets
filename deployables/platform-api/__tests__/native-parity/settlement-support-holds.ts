import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { joins, parts, whileUnknown } from "./settlement-members";
import { ago, day, hour } from "./times";
import { deaths, times, writesIn } from "./writes";

type Row = Readonly<Record<string, unknown>>;

const operator: CallerName = "platform admin";
const { align, stored, dies, leaves, gaps } = writesIn("settlement");
const recorded = "settlement.support-hold-operator-release.recorded";
export const seller = id("acc", 210);
const crowdedSeller = id("acc", 211);
const done = "The buyer confirmed the purchase.";

const holdsOf = (account: string) => `/accounts/${account}/support-holds`;
const release = ({ at }: Bench, request: string, body: unknown, account: string = seller, by = operator) =>
  at(`${holdsOf(account)}/${request}/release`, by, { method: "POST", body });

async function everywhere({ databases }: Bench, sql: string, values: readonly unknown[]) {
  for (const side of sides) await databases.on(side, "settlement").query(sql, [...values]);
}
async function written({ databases }: Bench, table: string, row: Row) {
  for (const side of sides) await insert(databases.on(side, "settlement"), table, row);
}
export const hold = (bench: Bench, n: number, own: Row = {}) =>
  written(bench, "settlement_support_holds", {
    support_request_id: id("sup", n),
    hold_id: id("hold", n),
    order_id: id("ord", n),
    buyer_account_id: accounts.stranger,
    seller_account_id: seller,
    flow_type: "return",
    status: "closed",
    resolution_type: "full-refund",
    active: true,
    opened_at: ago(day),
    updated_at: ago(hour),
    last_stream_version: 3,
    ...own,
  });

const warning = { flow_type: "stripe-early-fraud-warning", status: "opened", resolution_type: null };
const [warned, lost, disputed, reviewed, wonReview, open, closed, over, refunded, ended, reopened, bought, sold] = [
  2_100, 2_101, 2_102, 2_103, 2_104, 2_105, 2_106, 2_107, 2_108, 2_109, 2_110, 2_111, 2_112,
] as const;

export async function seeded(bench: Bench) {
  await hold(bench, warned, { ...warning, opened_at: ago(9 * day) });
  await hold(bench, lost, { flow_type: "stripe-chargeback", status: "lost", resolution_type: null });
  await hold(bench, disputed, { flow_type: "stripe-chargeback", status: "opened", resolution_type: null });
  await hold(bench, reviewed, { flow_type: "stripe-radar-review", status: "opened", resolution_type: null });
  await hold(bench, wonReview, { flow_type: "stripe-radar-review", status: "closed" });
  await hold(bench, open, { status: "opened", resolution_type: null, opened_at: ago(2 * day) });
  await hold(bench, closed);
  await hold(bench, over, { active: false });
  await hold(bench, refunded);
  await hold(bench, ended, { last_stream_version: 4 });
  await hold(bench, reopened, { last_stream_version: 5 });
  await hold(bench, bought, { buyer_account_id: accounts.platform });
  await hold(bench, sold, { seller_account_id: accounts.platform });
  await written(bench, "settlement_support_hold_releases", {
    support_request_id: id("sup", refunded),
    release_reason: "refund-posted",
    released_at: ago(hour),
  });
  // The first is over, and the other changed after an operator released it.
  for (const n of [ended, reopened])
    await written(bench, "settlement_support_hold_operator_releases", {
      support_request_id: id("sup", n),
      hold_stream_version: 4,
      release_reason: done,
      released_at: ago(hour),
    });
}

/** What holds the sales of an account, longest first, and what of it an operator may end. */
export async function listed(bench: Bench) {
  const { compare, at } = bench;
  type Told = Readonly<{ total: number; items: readonly Readonly<Record<string, unknown>>[] }>;
  await compare.same("no holds at all", 200, at(holdsOf(seller), operator));
  await seeded(bench);
  const { native } = await compare.same("the holds of a seller", 200, at(holdsOf(seller), operator));
  const { total, items } = native.json<Told>();
  const right = [warned, open, lost, disputed, reviewed, wonReview, closed, reopened, bought].map((n) => id("sup", n));
  const listedIds = items.map((item) => String(item.support_request_id));
  compare.note("the holds of a seller", String(listedIds) === String(right) ? null : `are ${String(listedIds)}`);
  compare.note("how many there are", total === right.length ? null : `is ${total}`);
  const free = items.filter((item) => item.releasable === true).map((item) => String(item.support_request_id));
  const mayEnd = [warned, lost, closed, reopened, bought].map((n) => id("sup", n));
  compare.note("what an operator may end", String(free) === String(mayEnd) ? null : `is ${String(free)}`);

  await everywhere(
    bench,
    `INSERT INTO settlement_support_holds
       (support_request_id, hold_id, order_id, buyer_account_id, seller_account_id, flow_type, status, active, opened_at, updated_at)
     SELECT 'sup_many_' || lpad(n::text, 3, '0'), 'hold_' || n, 'ord_' || n, $1, $2, 'return', 'closed', TRUE,
       $3::timestamptz - (n % 7) * interval '1 hour', $3::timestamptz
     FROM generate_series(1, 103) AS n`,
    [accounts.stranger, crowdedSeller, ago(day)],
  );
  const many = await compare.same("more holds than are told", 200, at(holdsOf(crowdedSeller), operator));
  const told = many.native.json<Told>();
  expected(bench, "more holds than are told", many.native, () => [told.items.length, told.total], [100, 103]);
  for (const account of ["x", "%20", `%20${seller}`, accounts.owner])
    await compare.same(`the holds of ${account}`, 200, at(holdsOf(account), operator));
  await compare.same("the holds of a seller, and a query", 200, at(`${holdsOf(seller)}?limit=1`, operator));
  await compare.same("the holds of an id with a zero byte", 500, at(holdsOf("x%00"), operator), { relayed: true });
}

/** Who may see what holds a sale, and who may end it. */
export const callers = (bench: Bench) =>
  everyCaller(bench, "payout-review-holds.manage", [
    ["GET", holdsOf(seller), 200, { needs: ["payout-review-holds.manage", "payouts.platform.view"] }],
    ["POST", `${holdsOf(seller)}/${id("sup", warned)}/release`, 400],
    ["POST", `${holdsOf(seller)}/${id("sup", open)}/release`, 409, { body: { holdVersion: 3, reason: done } }],
  ]);

/** Both release this one, and store an event only where it was not released before. */
async function does(bench: Bench, name: string, n: number, body: unknown, outcome: string, version: number) {
  const { compare } = bench;
  const before = await stored(bench);
  const { native } = await compare.same(name, 200, release(bench, id("sup", n), body));
  const right = { outcome, support_request_id: id("sup", n), hold_version: version };
  expected(bench, name, native, () => native.json(), right);
  const more = (await stored(bench)) - before;
  compare.note(name, more === (outcome === "released" ? 1 : 0) ? null : `stored ${more} events`);
}
async function refused(bench: Bench, name: string, status: number, code: string, ask: ReturnType<typeof release>) {
  const { compare } = bench;
  const before = await stored(bench);
  const { native } = await compare.same(name, status, ask);
  const said = native.json<Readonly<{ error: Readonly<{ code: string }> }>>().error;
  compare.note(name, said?.code === code ? null : `is ${said?.code}`);
  compare.note(name, (await stored(bench)) === before ? null : "stored something");
}

const changed = (bench: Bench, n: number, version: number) =>
  everywhere(bench, "UPDATE settlement_support_holds SET last_stream_version = $2 WHERE support_request_id = $1", [
    id("sup", n),
    version,
  ]);

/** What an operator is refused, and what they release. */
export async function decided(bench: Bench) {
  await align(bench);
  const [warnedId, closedId] = [id("sup", warned), id("sup", closed)];
  const at3 = { holdVersion: 3, reason: done };
  const [own, unread] = ["authorization_forbidden", "operator_accounts_unavailable"];
  for (const body of [
    "",
    "{",
    "null",
    "[]",
    '"x"',
    "5",
    {},
    { reason: done },
    { ...at3, holdVersion: "3" },
    { ...at3, holdVersion: null },
    { ...at3, holdVersion: 3.5 },
    { ...at3, holdVersion: 2 ** 53 },
    '{"holdVersion":1e400,"reason":"x"}',
    { holdVersion: 3 },
    { ...at3, reason: null },
    { ...at3, reason: 5 },
    { ...at3, reason: ["x"] },
    { ...at3, reason: " \t\n\u00a0\ufeff" },
    { ...at3, reason: `${"\u{1f409}".repeat(250)}.` },
  ])
    await refused(
      bench,
      `a release of ${JSON.stringify(body)}`,
      400,
      "validation_failed",
      release(bench, warnedId, body),
    );
  // What is asked for is looked at before the hold is.
  await refused(bench, "no reason to end no hold", 400, "validation_failed", release(bench, "x", { holdVersion: 3 }));

  for (const [name, status, code, request, body, account] of [
    ["no such hold", 404, "not_found", id("sup", 9_999), at3, seller],
    ["a hold of another account", 404, "not_found", warnedId, at3, accounts.owner],
    ["a hold by another way to write its account", 404, "not_found", warnedId, at3, `%20${seller}`],
    ["a hold on what the operator bought", 403, "authorization_forbidden", id("sup", bought), at3, seller],
    ["a hold on what the operator sold", 403, "authorization_forbidden", id("sup", sold), at3, accounts.platform],
    [
      "their own sale, seen earlier",
      403,
      "authorization_forbidden",
      id("sup", bought),
      { ...at3, holdVersion: 1 },
      seller,
    ],
    ["an earlier version", 409, "hold_changed", warnedId, { ...at3, holdVersion: 2 }, seller],
    ["a later version", 409, "hold_changed", warnedId, { ...at3, holdVersion: 4 }, seller],
    ["an earlier version of one that runs", 409, "hold_changed", id("sup", open), { ...at3, holdVersion: 0 }, seller],
    ["a dispute that runs", 409, "hold_in_progress", id("sup", disputed), at3, seller],
    ["a review", 409, "hold_in_progress", id("sup", reviewed), at3, seller],
    ["a review that closed", 409, "hold_in_progress", id("sup", wonReview), at3, seller],
    ["a request that runs", 409, "hold_in_progress", id("sup", open), at3, seller],
    ["one that is over", 409, "hold_ended", id("sup", over), at3, seller],
    ["one whose refund is posted", 409, "hold_ended", id("sup", refunded), at3, seller],
  ] as const)
    await refused(bench, name, status, code, release(bench, request, body, account));
  // They are part of it as well when they are signed in to another account of theirs.
  for (const [name, account] of [
    ["bought", accounts.stranger],
    ["sold", seller],
  ] as const) {
    await joins(bench, 9, account);
    for (const holdVersion of [3, 1]) {
      const ask = release(bench, warnedId, { ...at3, holdVersion });
      await refused(bench, `what another account of theirs ${name}, seen at ${holdVersion}`, 403, own, ask);
    }
    await refused(bench, "no such hold for them either", 404, "not_found", release(bench, id("sup", 9_999), at3));
    await parts(bench, 9, account);
  }
  await whileUnknown(bench, 9, async (why, isKnown) => {
    if (!isKnown) await refused(bench, `a release ${why}`, 503, unread, release(bench, warnedId, at3));
    await refused(bench, `what they bought ${why}`, 403, own, release(bench, id("sup", bought), at3));
    await refused(bench, `no such hold ${why}`, 404, "not_found", release(bench, id("sup", 9_999), at3));
    await refused(bench, `no reason ${why}`, 400, "validation_failed", release(bench, warnedId, { holdVersion: 3 }));
  });
  await bench.compare.same("an id with a zero byte", 500, release(bench, "x%00", at3), { relayed: true });
  await bench.compare.same("a reason with a zero byte", 500, release(bench, warnedId, { ...at3, reason: "x\0" }));
  await align(bench);

  await does(bench, "a warning", warned, { ...at3, reason: ` ${"\u{1f409}".repeat(250)}\n`, by: "x" }, "released", 3);
  await does(bench, "a warning again", warned, { ...at3, reason: "Another." }, "already-released", 3);
  await does(
    bench,
    "a lost dispute",
    lost,
    '{"holdVersion":3.0,"reason":"Lost \u201cR\u00fanir\u201d."}',
    "released",
    3,
  );
  await does(bench, "a request that closed", closed, at3, "released", 3);
  await changed(bench, closed, 5);
  await refused(bench, "what changed since", 409, "hold_changed", release(bench, closedId, at3));
  await does(bench, "its next version", closed, { ...at3, holdVersion: 5 }, "released", 5);
  // A page that went back knows less than the releases do.
  await changed(bench, closed, 4);
  await does(bench, "a version before it", closed, { ...at3, holdVersion: 4 }, "already-released", 4);
  // Its page says so, and no release of it is in the store: it is recorded.
  await does(bench, "one whose release is on its page alone", ended, { ...at3, holdVersion: 4 }, "released", 4);
  await align(bench);
}

/** Somebody else releases it first, the database fails, or the host dies. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const [first, second, third, fourth] = [2_120, 2_121, 2_122, 2_123] as const;
  for (const n of [first, second, third, fourth]) await hold(bench, n);
  const body = { holdVersion: 3, reason: done };
  const theirs = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, "settlement") }).appendToStreamsInTransaction(client, [
      {
        streamId: `settlement.support-hold-operator-release-${id("sup", first)}`,
        expectedVersion: 0,
        context: {
          tenantId: "tnt_identity",
          audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
        } as unknown as EventStoreContext,
        events: [
          {
            eventType: recorded,
            payload: {
              supportRequestId: id("sup", first),
              holdVersion: 3,
              orderId: id("ord", first),
              sellerAccountId: seller,
              flowType: "return",
              holdStatus: "closed",
              reason: "Me.",
              releasedAt: ago(hour),
            },
          },
        ],
      },
    ]);
  const name = "a release behind somebody else's";
  await held.blocking(
    bench,
    theirs,
    async (letGo) => {
      const answer = compare.same(name, 200, release(bench, id("sup", first), body));
      await held.waiting(bench, "settlement");
      await letGo();
      const { native } = await answer;
      const right = { outcome: "already-released", support_request_id: id("sup", first), hold_version: 3 };
      expected(bench, name, native, () => native.json(), right);
    },
    "settlement",
  );
  await align(bench);

  const [event, commit] = deaths(recorded);
  await dies(bench, event, release(bench, id("sup", second), body), 500);
  await does(bench, "again after a death", second, body, "released", 3);
  await dies(bench, commit, release(bench, id("sup", third), body), 500);
  await does(bench, "again after a late death", third, body, "already-released", 3);
  await leaves(bench, event[1], release(bench, id("sup", fourth), body), 1);
  await align(bench);
  await does(bench, "again after its caller left", fourth, body, "already-released", 3);
}

/** Many at once, half at either host. The two sides differ from here on. */
export async function races(bench: Bench) {
  const { compare } = bench;
  await align(bench);
  await hold(bench, 2_130);
  const before = await stored(bench);
  const answers = await atOnce(
    bench,
    "one released by many",
    [200],
    times((n) => release(bench, id("sup", 2_130), { holdVersion: 3, reason: `Reason ${n}.` })),
  );
  const first = answers.filter((answer) => answer.json<{ outcome: string }>().outcome === "released");
  compare.note("one released by many", first.length === 1 ? null : `${first.length} times`);
  compare.note("one released by many", (await stored(bench)) - before === 1 ? null : "stored more than one event");
  await gaps(bench);
}
