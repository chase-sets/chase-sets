import { allowing, knownSince } from "./added-money";
import { atOnce, type Bench } from "./bench";
import { accounts } from "./callers";
import { sides } from "./databases";
import * as held from "./identity-attempts";
import {
  align,
  asking,
  atStripe,
  both,
  codeOf,
  does,
  forget,
  fundingOf,
  quoteOf,
  ready,
  refused,
  same,
  starting,
  streamOf,
} from "./payments-funding";
import { tellWallet } from "./payments-funding-refunds";
import { everywhere, on } from "./payments-webhook";
import { stripeOf } from "./settlement-stripe";
import { walletOf, type WalletEvent } from "./settlement-wallets";
import type { Reply } from "./stripe";
import { ago, day } from "./times";
import { times } from "./writes";

const [tooMuch, unknown] = ["funding_balance_limit_exceeded", "funding_balance_unavailable"];
const reservations = "payments_wallet_funding_creation_reservations";
const { stream, event, funded, held: spent, posted } = walletOf(accounts.owner);
const all = { requestedAmount: "100.00" };

const forgetWallet = async ({ databases }: Bench) => {
  for (const side of sides)
    await databases.on(side, "settlement").query("DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
};
/** The account's wallet has this and nothing else. */
async function holds(bench: Bench, ...events: readonly WalletEvent[]) {
  await forgetWallet(bench);
  await tellWallet(bench, accounts.owner, events);
}
const reserve = (bench: Bench, n: number, amount: string, createdAt: string, released = false) =>
  everywhere(
    bench,
    `INSERT INTO ${reservations} (funding_id, account_id, requested_amount, created_at, released) VALUES ($1, $2, $3, $4, $5)`,
    [fundingOf(n), accounts.owner, amount, createdAt, released],
  );

/** How the payment `n` ended on the native side, and whether it still counts. */
async function ends(bench: Bench, name: string, n: number, kind: string, counts: boolean | null) {
  const { rows } = await on(bench, "native").query<{ kind: string }>(
    "SELECT event_type AS kind FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1",
    [streamOf(n)],
  );
  const { rows: kept } = await on(bench, "native").query<{ released: boolean }>(
    `SELECT released FROM ${reservations} WHERE funding_id = $1`,
    [fundingOf(n)],
  );
  const is = [rows[0]?.kind.replace("payments.wallet-funding-", ""), kept[0] ? !kept[0].released : null].join(" ");
  const right = [kind, counts].join(" ");
  bench.compare.note(name, is === right ? null : `ends as ${is}, not ${right}`);
}

/** How much an account may hold in all, and how much of it a new one may add. */
export async function limits(bench: Bench) {
  const { compare } = bench;
  await ready(bench);
  await allowing(bench, null);
  const quote = await quoteOf(bench, all.requestedAmount);
  let n = 5_700;
  const next = () => (n += 1);
  const [asks, lot] = [asking(bench, all), (amount: string) => funded(fundingOf(5_990), amount)];

  await holds(bench, lot("1900.00"));
  await does(bench, "a quote up to the most it may hold", 200, asks);
  const last = next();
  await does(bench, "a payment up to the most it may hold", 201, starting(bench, last, quote, all), [
    { body: atStripe(last, quote) },
  ]);
  await refused(bench, "a quote beside that payment", tooMuch, asking(bench, { requestedAmount: "5.00" }));
  await forget(bench);
  await holds(bench, lot("1900.01"));
  await refused(bench, "a quote for a cent too much", tooMuch, asks);
  const over = next();
  const { native } = await does(bench, "a payment for a cent too much", 400, starting(bench, over, quote, all));
  compare.note("a payment for a cent too much", codeOf(native) === tooMuch ? null : `is refused for ${codeOf(native)}`);
  await ends(bench, "a payment for a cent too much", over, "quoted", null);

  // What is set aside is still held, and what was spent is not.
  const portions = (amount: string) => ({ prepaidPortions: [{ fundingId: fundingOf(5_990), amount }] });
  await holds(bench, lot("1950.00"), spent("wsh_limits", "50.00", portions("50.00")));
  await refused(bench, "a quote beside money that is set aside", tooMuch, asks);
  await holds(bench, lot("1950.00"), posted("led_limits", "debit", "50.00", portions("50.00")));
  await does(bench, "a quote beside money that was spent", 200, asks);

  // A payment that was started counts however long ago that was, until the wallet has it.
  await holds(bench, lot("1700.00"));
  await reserve(bench, 5_991, "300.00", ago(40 * day));
  await refused(bench, "a quote beside a payment of long ago", tooMuch, asks);
  await holds(
    bench,
    lot("1700.00"),
    funded(fundingOf(5_991), "300.00"),
    posted("led_limits", "debit", "300.00", { prepaidPortions: [{ fundingId: fundingOf(5_991), amount: "300.00" }] }),
  );
  await does(bench, "a quote once the wallet has that payment and spent it", 200, asks);
  await forget(bench);
  await holds(bench, lot("1700.00"));
  await reserve(bench, 5_992, "300.00", ago(day), true);
  await does(bench, "a quote beside a payment that ended", 200, asks);
  await forget(bench);

  await holds(bench, lot("10.00"), event("nobody-knows", {}));
  await refused(bench, "a quote beside a wallet nobody can read", unknown, asks);
  await refused(bench, "a payment beside a wallet nobody can read", unknown, starting(bench, next(), quote, all));

  await holds(bench);
  await held.blocking(
    bench,
    (client) => client.query("LOCK TABLE event_store_events IN ACCESS EXCLUSIVE MODE"),
    async () => {
      const silent = "a quote beside a wallet that does not answer";
      const { native } = await compare.same(silent, 400, asks);
      compare.note(silent, codeOf(native) === unknown ? null : `is refused for ${codeOf(native)}`);
    },
    "settlement",
  );

  // A new account may add less.
  const [above, more] = ["funding_above_maximum", "funding_rolling_limit_exceeded"];
  for (const [name, since] of [
    ["a new account", ago(29 * day)],
    ["an account of no known age", null],
  ] as const) {
    await knownSince(bench, accounts.owner, since);
    await does(bench, `a quote for ${name}`, 200, asks);
    await refused(bench, `too large a quote for ${name}`, above, asking(bench, { requestedAmount: "100.01" }));
    await reserve(bench, 5_993, "100.01", ago(day));
    await refused(bench, `a quote for ${name} beside another`, more, asks);
    await forget(bench);
  }
  await knownSince(bench, accounts.owner, ago(30 * day));
  await does(bench, "a quote for one that is no longer new", 200, asking(bench, { requestedAmount: "100.01" }));
  await allowing(bench, { more: 1 });
  await refused(bench, "a quote under limits nobody can read", "funding_account_limits_invalid", asks);
  await allowing(bench, null);

  await overtaken(bench, next);
  await forgetWallet(bench);
  await ready(bench);
}

/** What an account holds changes between the first look and the request to Stripe. */
async function overtaken(bench: Bench, next: () => number) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const quote = await quoteOf(bench, all.requestedAmount);
  const lot = (at: number, amount: string) => funded(fundingOf(at), amount);
  /** The payment waits for the account's lock while this happens, and goes on then. */
  const meanwhile = async (
    name: string,
    happens: () => Promise<unknown>,
    right: string | null,
    { goesOn = true }: Readonly<{ goesOn?: boolean }> = {},
  ) => {
    const n = next();
    await forget(bench);
    await holds(bench, lot(5_994, "1850.00"));
    await align(bench);
    const replies: readonly Reply[] = right === null ? [{ body: atStripe(n, quote) }] : [];
    stripe.answers(replies);
    const ask = starting(bench, n, quote, all);
    const { native } = await held.blocking(
      bench,
      (client) =>
        client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
          `payments.wallet-funding-limits:${accounts.owner}`,
        ]),
      async (release) => {
        const answers = compare.same(name, right === null ? 201 : 400, ask);
        await held.waiting(bench, "payments");
        await happens();
        if (goesOn) await release();
        return answers;
      },
      "payments",
    );
    compare.note(name, stripe.difference(replies.length, { twins: compare.twins }));
    if (right !== null)
      compare.note(name, codeOf(native) === right ? null : `is refused for ${codeOf(native)}, not ${right}`);
    await same(bench, name);
    return { n, ask };
  };
  const adds = (...events: readonly WalletEvent[]) => tellWallet(bench, accounts.owner, events);

  const fits = await meanwhile("money that arrives and fits", () => adds(lot(5_995, "50.00")), null);
  await ends(bench, "money that arrives and fits", fits.n, "created", true);
  for (const [name, happens, right] of [
    ["money that arrives", () => adds(lot(5_995, "100.00")), tooMuch],
    ["a wallet nobody can read by then", () => adds(event("nobody-knows", {})), unknown],
  ] as const) {
    const { n, ask } = await meanwhile(name, happens, right);
    await ends(bench, name, n, "failed", false);
    // It has ended, and whoever asks again is told so.
    await holds(bench);
    await both(bench, `${name}, asked again`, 201, ask);
  }
  const first = "another payment that is started first";
  const other = await meanwhile(first, () => reserve(bench, 5_996, "50.01", ago(0)), tooMuch);
  await ends(bench, first, other.n, "quoted", null);
  const late = "a lock nobody lets go";
  const waits = await meanwhile(late, async () => {}, unknown, { goesOn: false });
  await ends(bench, late, waits.n, "quoted", null);

  // Its own claim ends with it where somebody else has ended the payment.
  await forget(bench);
  await holds(bench);
  await everywhere(
    bench,
    `CREATE FUNCTION parity_release() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN
        UPDATE ${reservations} SET released = true WHERE 'payments.wallet-funding-' || funding_id = NEW.stream_id;
        RETURN NEW;
      END $$`,
  );
  await everywhere(
    bench,
    `CREATE TRIGGER parity_release AFTER INSERT ON event_store_events FOR EACH ROW
      WHEN (NEW.event_type = 'payments.wallet-funding-submission-claimed') EXECUTE FUNCTION parity_release()`,
  );
  const [n, name] = [next(), "a payment somebody ended"];
  const { native } = await does(bench, name, 400, starting(bench, n, quote, all));
  compare.note(name, codeOf(native) === unknown ? null : `is refused for ${codeOf(native)}`);
  await ends(bench, name, n, "failed", false);
  await everywhere(bench, "DROP TRIGGER parity_release ON event_store_events");
  await everywhere(bench, "DROP FUNCTION parity_release()");
}

/** Many at once, half of them at either host, with room for one. */
export async function crowded(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await ready(bench);
  await allowing(bench, null);
  await holds(bench, funded(fundingOf(5_997), "1850.00"));
  const quote = await quoteOf(bench, all.requestedAmount);
  stripe.answers([], () => ({ body: { ...atStripe(1, quote), id: `pi_room_${Math.random()}` } }));
  const name = "many starts with room for one";
  const answers = await atOnce(
    bench,
    name,
    [201, 400],
    times((n) => starting(bench, 6_170 + n, quote, all)),
  );
  const begun = answers.filter(({ status }) => status === 201).length;
  const asked = stripe.asked().native.filter(({ method }) => method === "POST").length;
  compare.note(name, begun === 1 && asked === 1 ? null : `${begun} were started, and Stripe was asked ${asked} times`);
  await forgetWallet(bench);
  await ready(bench);
}
