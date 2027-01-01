import type { Bench } from "./bench";
import { id } from "./callers";
import { until } from "./collections-failures";
import { sides } from "./databases";
import { account, allWell, does, earned, gaps, has, on, pays, ten, twelve } from "./settlement-payout-request";
import { duringIt, payouts, sound, type Meanwhile } from "./settlement-payout-request-races";
import { balance, plenty, stripeOf, usd } from "./settlement-stripe";
import { deaths } from "./writes";

const table = "settlement_payout_request_idempotency";
const unknown = "payout_request_unconfirmed";

/** The key of a request stands for something else, or for nothing, before its payout is stored or refused. */
async function takenAway(bench: Bench) {
  const { compare } = bench;
  for (const [what, money] of [
    ["a payout", "500.00"],
    ["a payout that is refused", "19.71"],
  ] as const)
    for (const [how, status] of [
      ["is gone", 503],
      ["is of a payout that is not there", 503],
      ["is of another payout", 201],
    ] as const) {
      const name = `the key of ${what} ${how}`;
      await has(bench, { events: earned(money) });
      await does(bench, `${name}: before`, 201, pays(bench, ten, "first"), allWell, "in-transit");
      for (const side of sides) {
        const payout = status === 201 ? (await payouts(bench, side))[0]! : id("pyo", 2);
        const change = how === "is gone" ? `DELETE FROM ${table}` : `UPDATE ${table} SET payout_id = '${payout}'`;
        await on(bench, side).query(`
          CREATE FUNCTION parity_takes() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
          BEGIN
            ${change} WHERE account_id = NEW.account_id AND idempotency_key = NEW.idempotency_key;
            RETURN NULL;
          END $$;
          CREATE TRIGGER parity_takes AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION parity_takes()`);
      }
      const { native } = await does(bench, name, status, pays(bench, ten, "a key"), [plenty], "in-transit");
      for (const side of sides) await on(bench, side).query("DROP FUNCTION parity_takes CASCADE");
      compare.note(name, status === 201 || native.text.includes(unknown) ? null : `says ${native.text}`);
      for (const side of sides) {
        const { length } = await payouts(bench, side);
        compare.note(name, length === 1 ? null : `${side} has ${length} payouts`);
      }
      await sound(bench, name);
    }
}

/** Another request with the key is paid while this one is looked at, which is then refused or told of that payout. */
async function paidMeanwhile(bench: Bench) {
  const at = new Date().toISOString();
  for (const [name, body, status] of [
    ["the same payout was made meanwhile", ten, 201],
    ["another amount was paid meanwhile", twelve, 400],
  ] as const) {
    await has(bench);
    await does(bench, `${name}: before`, 201, pays(bench, ten, "first"), allWell, "in-transit");
    const short = [{ ...balance(usd(5)), after: 1_500 }];
    const asked = does(bench, name, status, pays(bench, body, "a key"), short, "in-transit");
    // It is waited for below, and fails there.
    asked.catch(() => {});
    await until("the look at the balance", async () =>
      Object.values(stripeOf(bench).asked()).every(({ length }) => length === 1),
    );
    for (const side of sides)
      await on(bench, side).query(
        `INSERT INTO ${table} (account_id, idempotency_key, payout_id, requested_amount, currency_code, created_at)
          VALUES ($1, 'a key', $2, '10.00', 'usd', $3)`,
        [account, (await payouts(bench, side))[0], at],
      );
    const { native } = await asked;
    const isTold = status === 201 || native.text.includes("already used for a different payout amount");
    bench.compare.note(name, isTold ? null : `says ${native.text}`);
  }
}

/** A key that stands for something else by the time its request stores a payout, or refuses it. */
export async function displaced(bench: Bench) {
  await takenAway(bench);
  await paidMeanwhile(bench);

  const name = "nobody takes the key while its payout is stored";
  const isHeld: Meanwhile = async (side) => {
    const takes = on(bench, side).query(`SELECT FROM ${table} WHERE idempotency_key = 'a key' FOR UPDATE NOWAIT`);
    const code = await takes.then(
      () => "nothing",
      (error: Readonly<{ code?: string }>) => error.code,
    );
    bench.compare.note(name, code === "55P03" ? null : `${side} is told ${code}`);
  };
  await has(bench);
  const ask = () => does(bench, name, 201, pays(bench, ten, "a key"), allWell, "in-transit");
  await duringIt(bench, deaths("settlement.payout.requested")[1][1], isHeld, ask);
  await gaps(bench);
}
