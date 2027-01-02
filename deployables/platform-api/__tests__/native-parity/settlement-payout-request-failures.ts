import type { Bench } from "./bench";
import { holding, trap, type Caught } from "./collections-failures";
import { sides } from "./databases";
import {
  align,
  allWell,
  does,
  gaps,
  has,
  kept,
  look,
  on,
  paying,
  pays,
  same,
  ten,
  transferred,
  unstored,
} from "./settlement-payout-request";
import { payouts, sound } from "./settlement-payout-request-races";
import { plenty, stripeOf } from "./settlement-stripe";
import { deaths } from "./writes";

const requested = "settlement.payout.requested";
const [event, commit] = deaths(requested).map(([, write]) => write) as [Caught, Caught];
const row = (table: string, on: "INSERT" | "UPDATE", when = "true"): Caught => ({
  table,
  on: `BEFORE ${on} ON ${table}`,
  when,
});
const unstoredWords = "Your payout wasn't requested, and nothing was taken from your balance. Try again.";

/** Each side has so many payouts of the seller, each of which was paid for once. */
async function there(bench: Bench, name: string, many: number) {
  const { compare } = bench;
  for (const side of sides) {
    const { length } = await payouts(bench, side);
    compare.note(name, length === many ? null : `${side} has ${length} payouts`);
  }
  const { left } = await sound(bench, name);
  compare.note(name, left === 50_000 - many * 1_000 ? null : `the wallet has ${left}`);
}

/** The database refuses one write, at either host. What is stored by then is told, and nothing else is a payout. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const operations = "settlement_provider_operations";
  for (const [name, write, status, replies, words] of [
    ["the key", row("settlement_payout_request_idempotency", "INSERT"), 503, [], "payout_request_unconfirmed"],
    ["the payout", event, 400, [look, plenty], unstoredWords],
    ["the fee", { ...event, when: "NEW.payload->>'kind' = 'fee'" }, 400, [look, plenty], unstoredWords],
    ["the commit", commit, 400, [look, plenty], unstoredWords],
    ["the hold", row("settlement_work_claims", "INSERT"), 201, [look, plenty], null],
    ["what is asked", row(operations, "INSERT"), 201, [look, plenty], null],
    ["what was made", row(operations, "UPDATE", "NEW.status = 'succeeded'"), 201, [look, plenty, transferred], null],
    [
      "its name",
      { ...event, when: "NEW.event_type = 'settlement.payout.provider-references-recorded'" },
      201,
      [look, plenty, transferred],
      null,
    ],
    [
      "that it is on its way",
      { ...event, when: "NEW.event_type = 'settlement.payout.in-transit-recorded'" },
      201,
      [look, plenty, transferred, kept, paying],
      null,
    ],
  ] as const) {
    await has(bench);
    const ask = pays(bench, ten, "a key");
    const undo = await Promise.all(sides.map((side) => trap(on(bench, side), true, write)));
    const { native } = await does(bench, `${name} is refused`, status, ask, replies, "requested");
    for (const drop of undo) await drop();
    if (words !== null) compare.note(name, native.text.includes(words) ? null : `says ${native.text}`);
    await there(bench, name, status === 201 ? 1 : 0);
    // The key is free where nothing is stored, and names the payout where one is.
    const again = status === 201 ? [] : allWell;
    await does(bench, `${name} was refused`, 201, ask, again, status === 201 ? "requested" : "in-transit");
    await there(bench, `${name}, again`, 1);
  }
  await gaps(bench);
}

/**
 * The connection ends while the payout is committed, so nobody can say at first that it was not stored. Once that is
 * certain, a request with a key is refused, and one without is tried again.
 */
export async function lost(bench: Bench) {
  const { compare } = bench;
  for (const [name, key, ends, tries, status, replies] of [
    ["lost once", undefined, 1, 2, 201, allWell],
    ["lost four times", undefined, 4, 5, 201, allWell],
    ["lost each time", undefined, 99, 5, 400, [look, plenty]],
    ["lost with a key", "a key", 1, 1, 400, [look, plenty]],
  ] as const) {
    await has(bench);
    for (const side of sides)
      await on(bench, side).query(`
        CREATE SEQUENCE parity_ends;
        CREATE FUNCTION parity_ends() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          IF nextval('parity_ends') <= ${ends} THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF;
          RETURN NEW;
        END $$;
        CREATE CONSTRAINT TRIGGER parity_ends ${commit.on}
          FOR EACH ROW WHEN (${commit.when}) EXECUTE FUNCTION parity_ends()`);
    const ask = pays(bench, ten, key);
    const { native } = await does(bench, name, status, ask, replies, "in-transit");
    if (status === 400) compare.note(name, native.text.includes(unstoredWords) ? null : `says ${native.text}`);
    for (const side of sides) {
      const { rows } = await on(bench, side).query<{ tried: number }>(
        "SELECT last_value::int AS tried FROM parity_ends",
      );
      const tried = rows[0]?.tried;
      compare.note(name, tried === tries ? null : `${side} tried ${tried} times`);
      await on(bench, side).query("DROP FUNCTION parity_ends CASCADE; DROP SEQUENCE parity_ends");
    }
    const many = status === 201 ? 1 : 0;
    await there(bench, name, many);
    await does(bench, `${name}, again`, 201, ask, allWell, "in-transit");
    await there(bench, `${name}, again`, many + 1);
  }
  await gaps(bench);
}

/** PostgreSQL stores the payout and the native host never hears it: it finds the payout, or says that it cannot tell. */
export async function unanswered(bench: Bench) {
  const { compare } = bench;
  const native = on(bench, "native");
  const stripe = stripeOf(bench);
  const ask = pays(bench, ten, "a key");
  /** Cuts the host off while its payout is committed, which ends so many milliseconds later. */
  const cutOff = async (after: number, asks: () => Promise<unknown>) => {
    const undo = await trap(native, false, commit);
    let asked: Promise<unknown> = Promise.resolve();
    await holding(native, async (caught) => {
      asked = asks();
      // It is waited for below, and fails there.
      asked.catch(() => {});
      await caught();
      bench.hosts.cut();
      await new Promise((resolve) => setTimeout(resolve, after));
    });
    await asked;
    await undo();
  };

  const found = "it is stored a little later";
  await has(bench);
  await cutOff(400, () => does(bench, found, 201, ask, allWell, "in-transit", "unheard"));
  await there(bench, found, 1);
  await does(bench, `${found}, again`, 201, ask, [], "in-transit");

  const late = "it is stored too late";
  await has(bench);
  await align(bench);
  stripe.answers(allWell);
  await compare.alone(late, "typescript", ask, "front", 201);
  await cutOff(7_000, async () => {
    const { text } = await compare.alone(late, "native", ask, "front", 503);
    compare.note(late, text.includes("use the same idempotency key") ? null : `says ${text}`);
  });
  const again = await compare.alone(`${late}, again`, "native", ask, "front", 201);
  compare.note(late, again.json<{ status: string }>().status === "requested" ? null : again.text);
  const transfers = stripe.asked().native.filter(({ path }) => path.startsWith("/v1/transfers"));
  compare.note(late, transfers.length === 0 ? null : "asked Stripe for it");
  await there(bench, late, 1);
  await gaps(bench);
}
