import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { Bench } from "./bench";
import { id, insert, type CallerName } from "./callers";
import { trap } from "./collections-failures";
import type { Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { appended, tellWallet, walletOf } from "./settlement-wallets";
import { ago, day, hour, minute } from "./times";
import { deaths, times, writesIn } from "./writes";

type Line = Readonly<Record<string, unknown>>;

const operator: CallerName = "platform admin";
const opened = "settlement.wallet.negative-balance-collections-opened";
const { align, stored, dies, crowd, gaps } = writesIn("settlement");
const conflict = "Expected stream version does not match current version.";
const unopened = "Wallet must be opened first.";
const threshold = "Collections threshold amount must be";
const grace = "Collections grace period must be a whole number of days.";

const ask = ({ at }: Bench, body: unknown = {}) =>
  at("/wallet/negative-balances/evaluate-collections", operator, { method: "POST", body });

/** Who is looked at, which their pages say. */
const page = async ({ databases }: Bench, account: string, amount: string, since: string, change: Line = {}) => {
  for (const side of sides)
    await insert(databases.on(side, "settlement"), "settlement_wallet_pages", {
      account_id: account,
      currency_code: "usd",
      pending_balance_amount: "0.00",
      available_balance_amount: `-${amount}`,
      total_credited_amount: "0.00",
      total_debited_amount: amount,
      negative_balance_status: "negative",
      negative_balance_started_at: since,
      opened_at: since,
      updated_at: since,
      ...change,
    });
};
const gone = async ({ databases }: Bench) => {
  for (const side of sides)
    await databases
      .on(side, "settlement")
      .query("DELETE FROM settlement_wallet_pages WHERE account_id >= $1 AND account_id < $2", [
        id("acc", 500),
        id("acc", 900),
      ]);
};
/** Everybody who owes something here has a wallet of their own, and the longest debt is looked at first. */
let last = 500;
async function owes(bench: Bench, amount: string, since: number, change: Line = {}) {
  const account = id("acc", (last += 1));
  const { opened: begun, posted, event } = walletOf(account);
  const entered = ago(since).replace("456Z", "Z");
  const all = [
    begun,
    posted(`led_${last}`, "debit", amount),
    event("negative-balance-entered", { balanceAmount: `-${amount}`, enteredAt: entered }),
  ];
  await tellWallet(bench, account, all);
  await page(bench, account, amount, entered, change);
  return account;
}

/** Both open this many and pass over this many, and store an event for each that is opened. */
async function opens(bench: Bench, name: string, body: unknown, right: readonly [number, number], door?: Door) {
  const { compare } = bench;
  const before = await stored(bench);
  const { native } = await compare.same(name, 200, ask(bench, body), { door });
  const [escalated, skipped] = right;
  expected(bench, name, native, () => native.json(), { escalated, skipped });
  const more = (await stored(bench)) - before;
  compare.note(name, more === escalated ? null : `stored ${more} events`);
}
/** Both refuse it in these words, after so many were opened. */
async function refused(bench: Bench, name: string, body: unknown, message: string, escalated = 0) {
  const { compare } = bench;
  const before = await stored(bench);
  const { native } = await compare.same(name, 400, ask(bench, body));
  const said = native.json<Readonly<{ error: Line }>>().error;
  compare.note(name, said?.message === message ? null : `says ${said?.message}`);
  const more = (await stored(bench)) - before;
  compare.note(name, more === escalated ? null : `stored ${more} events`);
}

/** What may be asked, and what a wallet itself says to it. */
export async function evaluated(bench: Bench) {
  const { compare } = bench;
  await align(bench);
  // With nobody to look at, only what the database cannot read is refused.
  const nobody = [0, 0] as const;
  for (const body of [
    "",
    "{",
    "[]",
    '"x"',
    7,
    {},
    { limit: null },
    { limit: 0 },
    { limit: -5 },
    { limit: "7" },
    { limit: " 0x7 " },
    { limit: 1e9 },
    { limit: "Infinity" },
    { limit: true },
    { limit: [3] },
    { collectionsThresholdAmount: 5 },
    { collectionsThresholdAmount: null },
    { collectionsThresholdAmount: "0" },
    { collectionsThresholdAmount: "-5" },
    { collectionsThresholdAmount: " 5 " },
    { collectionsThresholdAmount: "1e2" },
    { collectionsThresholdAmount: "NaN" },
    { collectionsThresholdAmount: "1.005" },
    { collectionsGracePeriodDays: null },
    { collectionsGracePeriodDays: "" },
    { collectionsGracePeriodDays: 1.5 },

    { collectionsGracePeriodDays: -0 },
    { collectionsGracePeriodDays: "-3" },
    { collectionsGracePeriodDays: false },
  ])
    await opens(bench, `nobody owes: ${JSON.stringify(body)}`, body, nobody);
  await compare.same("a body of null", 500, ask(bench, "null"));
  for (const [body, message] of [
    [{ limit: "x" }, 'invalid input syntax for type bigint: "NaN"'],
    [{ limit: {} }, 'invalid input syntax for type bigint: "NaN"'],
    [{ limit: 2.5 }, 'invalid input syntax for type bigint: "2.5"'],
    [{ collectionsThresholdAmount: "" }, 'invalid input syntax for type numeric: ""'],
    [{ collectionsThresholdAmount: "five \u{1f409}" }, 'invalid input syntax for type numeric: "five \u{1f409}"'],
    [{ collectionsThresholdAmount: "5\0" }, 'invalid byte sequence for encoding "UTF8": 0x00'],
    [{ collectionsThresholdAmount: "1e200000" }, "value overflows numeric format"],
    [{ collectionsGracePeriodDays: "x" }, 'invalid input syntax for type interval: "NaN days"'],
    [{ collectionsGracePeriodDays: "Infinity" }, 'invalid input syntax for type interval: "Infinity days"'],
    [{ collectionsGracePeriodDays: 1e-7 }, 'invalid input syntax for type interval: "1e-7 days"'],
    [{ collectionsGracePeriodDays: 1e10 }, 'interval field value out of range: "10000000000 days"'],
    // The amount is read first, then the limit, and the days last.
    [{ limit: "x", collectionsThresholdAmount: "x" }, 'invalid input syntax for type numeric: "x"'],
    [{ limit: 2.5, collectionsThresholdAmount: "1e200000" }, "value overflows numeric format"],
    [{ limit: "x", collectionsGracePeriodDays: "x" }, 'invalid input syntax for type bigint: "NaN"'],
  ] as const)
    await refused(bench, `nobody owes: ${JSON.stringify(body)}`, body, message);

  // Three of six owe enough for long enough. A page may be behind its wallet or before it.
  await owes(bench, "100.00", 14 * day + minute);
  await owes(bench, "9999999999.99", 400 * day);
  await owes(bench, "250.50", 20 * day);
  await owes(bench, "100.00", 14 * day - hour);
  await owes(bench, "99.99", 30 * day);
  await owes(bench, "300.00", 30 * day, { negative_balance_status: "collections" });
  for (const [body, message] of [
    [{ collectionsThresholdAmount: "0" }, `${threshold} greater than zero.`],
    [{ collectionsThresholdAmount: "1e2" }, `${threshold} a valid decimal.`],
    [{ collectionsThresholdAmount: "1.005" }, `${threshold} a valid decimal.`],
    [{ collectionsThresholdAmount: "-1", collectionsGracePeriodDays: 1.5 }, `${threshold} a valid decimal.`],
    [{ collectionsGracePeriodDays: 1.5 }, grace],
    [{ collectionsGracePeriodDays: -1 }, grace],
  ] as const)
    await refused(bench, `somebody owes: ${JSON.stringify(body)}`, body, message);
  await opens(bench, "the one that owes longest", { limit: 1 }, [1, 0]);
  await opens(bench, "again, before its page says so", { limit: 1 }, [0, 1]);
  await opens(bench, "all of them", {}, [2, 1]);
  await opens(bench, "all of them again, behind", {}, [0, 3], "back");
  await opens(bench, "less of it", { collectionsThresholdAmount: " 99.99 " }, [1, 3]);
  await opens(bench, "sooner", { collectionsThresholdAmount: "50", collectionsGracePeriodDays: "13" }, [1, 4], "back");
  await opens(bench, "at once", { collectionsThresholdAmount: "0.01", collectionsGracePeriodDays: 0 }, [0, 5]);
  await gone(bench);

  // The page of a wallet that is in order by now, and of one that owes less than it says.
  const back = await owes(bench, "500.00", 40 * day);
  const { posted, event } = walletOf(back);
  await tellWallet(
    bench,
    back,
    [
      posted("led_back", "credit", "500.00"),
      event("negative-balance-recovered", { balanceAmount: "0.00", recoveredAt: ago(day) }),
    ],
    3,
  );
  const less = await owes(bench, "500.00", 39 * day);
  await tellWallet(bench, less, [walletOf(less).posted("led_less", "credit", "450.00")], 3);
  await opens(bench, "pages that are behind", {}, [0, 2]);
  await gone(bench);

  // What was opened stays so when one after it is refused.
  await owes(bench, "101.00", 30 * day);
  await page(bench, id("acc", 899), "200.00", ago(25 * day));
  const behind = await owes(bench, "102.00", 20 * day);
  await refused(bench, "one nobody opened between two", {}, unopened, 1);
  await refused(bench, "one nobody opened between two, again", {}, unopened);
  await gone(bench);
  await page(bench, behind, "102.00", ago(20 * day));
  await opens(bench, "the one behind it", {}, [1, 0]);
  await gone(bench);
  const strange = await owes(bench, "103.00", 20 * day);
  await tellWallet(bench, strange, [walletOf(strange).event("nobody-knows", {})], 3);
  await compare.alone("a history nobody can read", "typescript", ask(bench), "front", 400);
  await compare.alone("a history nobody can read", "native", ask(bench), "front", 500);
  await gone(bench);
}

/** Somebody else moves the wallet, the database fails, or the host dies. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const account = await owes(bench, "150.00", 20 * day);
  const append = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, "settlement") }).appendToStreamsInTransaction(client, [
      appended(account, [walletOf(account).posted("led_beside", "debit", "1.00")], 3),
    ]);
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [walletOf(account).stream]);
  for (const [name, hold, status] of [
    ["behind somebody else's", append, 400],
    ["that waits for a moment", row, 200],
  ] as const) {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = compare.same(`collections ${name}`, status, ask(bench));
        await held.waiting(bench, "settlement");
        await release();
        const { native } = await answer;
        const said = status === 400 ? native.json<Readonly<{ error: Line }>>().error?.message : conflict;
        compare.note(`collections ${name}`, said === conflict ? null : `says ${said}`);
      },
      "settlement",
    );
    await align(bench);
  }
  await gone(bench);

  await owes(bench, "151.00", 20 * day);
  const [event, commit] = deaths(opened);
  // The TypeScript route answers its caller for the database too.
  const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "settlement"), true, event[1])));
  await compare.alone("a database that fails", "typescript", ask(bench), "front", 400);
  await compare.alone("a database that fails", "native", ask(bench), "front", 500);
  for (const drop of undo) await drop();
  await align(bench);
  await dies(bench, event, ask(bench), 400);
  await opens(bench, "again after a death", {}, [1, 0]);
  await gone(bench);
  await owes(bench, "152.00", 20 * day);
  await dies(bench, commit, ask(bench), 400);
  await opens(bench, "again after a late death", {}, [0, 1]);
  await gone(bench);
}

/** Many at once, half at either host. The two sides differ from here on. */
export async function races(bench: Bench) {
  const { compare } = bench;
  await gone(bench);
  await owes(bench, "160.00", 20 * day);
  const asks = times(() => ask(bench));
  const answers = await crowd(bench, "collections of one wallet", [200, 400], asks, () => 1);
  const did = answers.filter(({ status }) => status === 200);
  const all = did.reduce((sum, answer) => sum + answer.json<Readonly<{ escalated: number }>>().escalated, 0);
  compare.note("collections of one wallet", all === 1 ? null : `were opened ${all} times`);
  await gaps(bench);
}
