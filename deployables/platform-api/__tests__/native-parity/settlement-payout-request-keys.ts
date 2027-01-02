import type { Bench } from "./bench";
import { id } from "./callers";
import { until, type Caught } from "./collections-failures";
import { sides } from "./databases";
import {
  account,
  align,
  allWell,
  does,
  earned,
  gaps,
  has,
  kept,
  look,
  on,
  pays,
  same,
  ten,
  transferred,
  twelve,
} from "./settlement-payout-request";
import { duringIt, payouts, sound, type Meanwhile } from "./settlement-payout-request-races";
import { balance, plenty, stripeOf, usd } from "./settlement-stripe";
import type { Reply } from "./stripe";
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
      const { native } = await does(bench, name, status, pays(bench, ten, "a key"), [look, plenty], "in-transit");
      for (const side of sides) await on(bench, side).query("DROP FUNCTION parity_takes CASCADE");
      compare.note(name, status === 201 || native.text.includes(unknown) ? null : `says ${native.text}`);
      for (const side of sides) {
        const { length } = await payouts(bench, side);
        compare.note(name, length === 1 ? null : `${side} has ${length} payouts`);
      }
      await sound(bench, name);
    }
}

/** Two requests with one key. The first stands still at the balance, and the other one is answered meanwhile. */
async function during(bench: Bench) {
  const { compare } = bench;
  const still = { ...plenty, after: 3_000 };
  const unheard: Reply = { ends: "unsaid" };
  const short = balance(usd(5));
  for (const [name, body, replies, other, first, says, status] of [
    ["the other one pays it", ten, [look, still, ...allWell], 201, 201, null, "in-transit"],
    [
      "the other one's transfer is not heard of",
      ten,
      [look, still, look, plenty, unheard],
      201,
      201,
      null,
      "requested",
    ],
    [
      "the other one's payout is not heard of",
      ten,
      [look, still, look, plenty, transferred, kept, unheard],
      201,
      201,
      null,
      "requested",
    ],
    ["the other one is refused", ten, [look, still, look, short], 400, 503, unknown, null],
    ["both are refused", ten, [look, { ...short, after: 3_000 }, look, short], 400, 503, unknown, null],
    [
      "the other one is paid, and the first refused",
      ten,
      [look, { ...short, after: 3_000 }, ...allWell],
      201,
      201,
      null,
      "in-transit",
    ],
    ["the other one wants another amount", twelve, [look, still, ...allWell.slice(2)], 503, 201, null, "in-transit"],
    ["the other one wants none", { amount: "" }, [look, still, ...allWell.slice(2)], 503, 201, null, "in-transit"],
  ] as const) {
    await has(bench);
    const stripe = stripeOf(bench);
    await align(bench);
    stripe.answers(replies);
    const asked = compare.same(name, first, pays(bench, ten, "a key"));
    // It is waited for below, and fails there.
    asked.catch(() => {});
    await until("the look at the balance", async () =>
      Object.values(stripe.asked()).every(({ length }) => length === 2),
    );
    await compare.same(`${name}: meanwhile`, other, pays(bench, body, "a key"));
    const { text, json } = (await asked).native;
    compare.note(name, stripe.difference(replies.length, { twins: compare.twins }));
    if (says !== null) compare.note(name, text.includes(says) ? null : `says ${text}`);
    if (status !== null) {
      const is = json<{ status: string }>().status;
      compare.note(name, is === status ? null : `is ${is}, not ${status}`);
    }
    await same(bench, name);
    const { left } = await sound(bench, name);
    compare.note(name, left === (first === 201 ? 49_000 : 50_000) ? null : `the wallet has ${left}`);
  }
}

/** A request waits for the key while the first one is refused, and takes it then: it asks for a payout of its own. */
async function afterwards(bench: Bench) {
  const { compare } = bench;
  const name = "the key is taken as soon as it is free";
  await has(bench);
  const stripe = stripeOf(bench);
  await align(bench);
  stripe.answers([look, balance(usd(5)), ...allWell]);
  let later: Promise<unknown> = Promise.resolve();
  const gives: Caught = { table, on: `BEFORE DELETE ON ${table}`, when: "true" };
  const waits: Meanwhile = async (side) => {
    if (side === sides[0]) {
      later = compare.same(`${name}: later`, 201, pays(bench, ten, "a key"));
      later.catch(() => {});
    }
    await until("the wait for the key", async () => {
      const { rows } = await on(bench, side).query(
        `SELECT FROM pg_stat_activity WHERE datname = current_database() AND query ~ 'INSERT INTO ${table}'
          AND wait_event_type = 'Lock'`,
      );
      return rows.length === 1;
    });
  };
  await duringIt(bench, gives, waits, () => compare.same(name, 400, pays(bench, ten, "a key")));
  await later;
  compare.note(name, stripe.difference(2 + allWell.length, { twins: compare.twins }));
  await same(bench, name);
  const { left } = await sound(bench, name);
  compare.note(name, left === 49_000 ? null : `the wallet has ${left}`);
}

/** Something that is looked at cannot be read. The key stays, and whoever sends it again makes its payout. */
async function unread(bench: Bench) {
  const { compare } = bench;
  for (const [page, replies] of [
    ["settlement_wallet_pages", []],
    ["settlement_payout_readiness_pages", []],
    ["settlement_payout_pages", [look]],
    ["settlement_wallet_spend_holds", [look]],
  ] as const) {
    const name = `${page} cannot be read`;
    await has(bench);
    const ask = pays(bench, ten, "a key");
    const named = (from: string, to: string) =>
      Promise.all(sides.map((side) => on(bench, side).query(`ALTER TABLE ${from} RENAME TO ${to}`)));
    await named(page, "parity_elsewhere");
    const { native } = await does(bench, name, 503, ask, replies);
    await named("parity_elsewhere", page);
    compare.note(name, native.text.includes(unknown) ? null : `says ${native.text}`);
    const { rows } = await on(bench, "native").query<{ id: string }>(
      `SELECT payout_id AS id FROM ${table} WHERE account_id = $1`,
      [account],
    );
    await does(bench, `${name}, and then it can`, 201, ask, allWell, "in-transit");
    const made = await payouts(bench, "native");
    compare.note(name, made.length === 1 && made[0] === rows[0]?.id ? null : `made ${made.join(", ")}`);
  }
}

/** A key that stands for something else by the time its request stores a payout, or refuses it. */
export async function displaced(bench: Bench) {
  await takenAway(bench);
  await during(bench);
  await afterwards(bench);
  await unread(bench);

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
