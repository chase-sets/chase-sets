import type { JsonObject } from "@chase-sets/primitives/json";
import { allowing, knownSince, startedAt } from "./added-money";
import type { Bench } from "./bench";
import { accounts } from "./callers";
import { sides } from "./databases";
import { expected } from "./payments-reads";
import { tellWallet, walletOf, type WalletEvent } from "./settlement-wallets";
import { ago, day, hour } from "./times";

type Wallet = Readonly<{
  spendable_balance_amount: string;
  prepaid_waiting_amount?: string;
  prepaid_waiting?: readonly Readonly<{ funding_id: string; amount: string; available_at: string | null }>[];
}>;
type Waiting = readonly (readonly [fundingId: string, amount: string, availableAt: string | null])[];

const account = accounts.recovery;
const { stream, opened, funded, posted, held, refund, lost } = walletOf(account);
const captured = { wfp_1: ago(2 * day), wfp_2: ago(day) } as const;
const after = (at: string, hours: number) => new Date(Date.parse(at) + hours * hour).toISOString();
const first: Waiting[number] = ["wfp_1", "10.00", after(captured.wfp_1, 72)];
const second: Waiting[number] = ["wfp_2", "20.00", after(captured.wfp_2, 72)];
const untold = ([fundingId, amount]: Waiting[number]) => [fundingId, amount, null] as const;

/** What of the money added by card cannot be spent yet, and until when. */
export async function waits(bench: Bench) {
  const { compare, at, databases } = bench;
  const everywhere = async (
    context: "identity" | "payments" | "settlement",
    sql: string,
    values: readonly unknown[] = [],
  ) => {
    for (const side of sides) await databases.on(side, context).query(sql, [...values]);
  };
  const shown = (prepaid: string) =>
    everywhere(
      "settlement",
      "UPDATE settlement_wallet_pages SET available_balance_amount = '50.00', prepaid_balance_amount = $2 WHERE account_id = $1",
      [account, prepaid],
    );
  const forget = () => everywhere("settlement", "DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
  /** 50.00 earned, and 10.00 and 20.00 added. */
  const written = async (since: readonly WalletEvent[] = []) => {
    await forget();
    await tellWallet(bench, account, [
      opened,
      funded("wfp_1", "10.00", captured.wfp_1),
      funded("wfp_2", "20.00", captured.wfp_2),
      posted("led_earned", "credit", "50.00"),
      ...since,
    ]);
  };
  const told = async (name: string, spendable: string, waiting: Waiting) => {
    const { native } = await compare.same(`/wallet: ${name}`, 200, at("/wallet", "recovery"));
    const of = () => {
      const wallet = native.json<Wallet>();
      const all = wallet.prepaid_waiting?.map((one) => [one.funding_id, one.amount, one.available_at]);
      return [wallet.spendable_balance_amount, wallet.prepaid_waiting_amount, all];
    };
    const sum = waiting.reduce((total, [, amount]) => total + Number(amount), 0).toFixed(2);
    expected(bench, name, native, of, [spendable, sum, waiting]);
    await compare.same(`/account-status: ${name}`, 200, at("/account-status", "recovery"));
  };
  const started = async (one: string | null, other: string | null) => {
    await startedAt(bench, account, "wfp_1", one);
    await startedAt(bench, account, "wfp_2", other);
  };
  const before = ago(2 * day + hour);

  await shown("30.00");
  await written();
  await told("an account and payments nobody knows", "50.00", [first, second]);
  await knownSince(bench, account, ago(60 * day));
  await told("payments nobody knows", "50.00", [first, second]);
  await started(before, null);
  await told("one payment nobody knows", "60.00", [second]);
  await started(before, before);
  await told("an account of long standing", "80.00", []);
  await knownSince(bench, account, ago(10 * day));
  await told("a new account", "50.00", [first, second]);
  // What counts is how old the account was when the payment was started.
  await knownSince(bench, account, ago(31 * day));
  await told("an account that was new when it began", "50.00", [first, second]);

  const waitOf = (card: JsonObject): JsonObject => ({ spendWaitHours: { card } });
  for (const [name, limits, spendable, waiting] of [
    ["nothing said", {}, "50.00", [first, second]],
    ["a shorter wait", waitOf({ newAccount: 36 }), "60.00", [["wfp_2", "20.00", after(captured.wfp_2, 36)]]],
    ["no wait", waitOf({ newAccount: 0 }), "80.00", []],
    ["no new accounts", { newAccountDays: 0 }, "80.00", []],
    ["a wait for everybody", { newAccountDays: 0, ...waitOf({ established: 72 }) }, "50.00", [first, second]],
    ["something nobody knows", { more: 1 }, "50.00", [untold(first), untold(second)]],
    ["too long a wait", waitOf({ newAccount: 721 }), "50.00", [untold(first), untold(second)]],
  ] as readonly (readonly [string, JsonObject, string, Waiting])[]) {
    await allowing(bench, limits);
    await told(`limits with ${name}`, spendable, waiting);
  }
  // Money from a bank account has a wait of its own.
  const banks = (card: JsonObject, bank: JsonObject): JsonObject => ({
    spendWaitHours: { card, "bank-account": bank },
  });
  await startedAt(bench, account, "wfp_1", before, "bank-account");
  const sooner: Waiting[number] = ["wfp_1", "10.00", after(captured.wfp_1, 60)];
  for (const [name, limits, spendable, waiting] of [
    ["nothing said", {}, "50.00", [first, second]],
    ["no wait for cards", waitOf({ newAccount: 0 }), "70.00", [first]],
    ["no wait for banks", banks({}, { newAccount: 0 }), "60.00", [second]],
    ["a shorter wait for banks", banks({ newAccount: 72 }, { newAccount: 60 }), "50.00", [sooner, second]],
    ["a wait for banks alone", banks({ newAccount: 0 }, { established: 72 }), "70.00", [first]],
    ["something nobody knows", banks({}, { others: 1 }), "50.00", [untold(first), untold(second)]],
  ] as readonly (readonly [string, JsonObject, string, Waiting])[]) {
    await allowing(bench, limits);
    await told(`limits for a bank account with ${name}`, spendable, waiting);
  }
  // A card that never waits needs nobody's age, and the money from the bank waits for it.
  await allowing(bench, waitOf({ newAccount: 0 }));
  await everywhere("identity", "ALTER TABLE event_store_events RENAME TO parity_away");
  await told("an account whose age cannot be read", "70.00", [untold(first)]);
  await everywhere("identity", "ALTER TABLE parity_away RENAME TO event_store_events");
  // Without the time a payment was started, its money waits as that of a new account.
  await allowing(bench, { newAccountDays: 0 });
  await started(null, null);
  await told("no new accounts, and payments nobody knows", "50.00", [first, second]);
  await started(before, before);
  await knownSince(bench, account, null);
  await told("no new accounts, and one nobody knows", "80.00", []);
  await allowing(bench, null);

  const table = "payments_wallet_funding_creation_reservations";
  await everywhere("payments", `ALTER TABLE ${table} RENAME TO parity_away`);
  await told("payments nobody can read", "50.00", [untold(first), untold(second)]);
  await everywhere("payments", `ALTER TABLE parity_away RENAME TO ${table}`);

  const portions = [
    { fundingId: "wfp_1", amount: "10.00" },
    { fundingId: "wfp_2", amount: "5.00" },
  ];
  for (const [name, since, spendable, waiting] of [
    ["a hold of what was earned", [held("wsh_1", "12.00")], "38.00", [first, second]],
    [
      "a hold placed before",
      [held("wsh_1", "15.00", { prepaidPortions: portions })],
      "50.00",
      [["wfp_2", "15.00", second[2]]],
    ],
    ["all of one set aside", [refund("reserved", "wfp_1", "10.00", { reservedAt: ago(hour) })], "50.00", [second]],
    ["a lost dispute", [lost("wfp_1", "10.89")], "50.00", [second]],
    ["older money beside it", [funded("wfp_old", "7.00")], "57.00", [first, second]],
    ["money owed", [posted("led_out", "debit", "60.00")], "0.00", [first, second]],
  ] as readonly (readonly [string, readonly WalletEvent[], string, Waiting])[]) {
    await written(since);
    await told(name, spendable, waiting);
  }

  await shown("0.00");
  const { native } = await compare.same("/wallet: nothing was added", 200, at("/wallet", "recovery"));
  const named = () => Object.keys(native.json<JsonObject>()).filter((key) => key.startsWith("prepaid_waiting"));
  expected(bench, "nothing was added", native, named, []);
  await started(null, null);
  await forget();
}
