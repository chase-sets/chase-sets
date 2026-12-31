import { atOnce, type Bench } from "./bench";
import { accounts } from "./callers";
import type { Caught } from "./collections-failures";
import type { Ask } from "./compare";
import * as held from "./identity-attempts";
import { choose, completed, published, started } from "./payments-methods";
import {
  align,
  atStripe,
  crowd,
  detached,
  dies,
  gaps,
  leaves,
  own,
  refreshing,
  removing,
  same,
  saved,
  stored,
} from "./payments-saved";
import {
  beginning,
  customerOf,
  ending,
  hasCustomer,
  setupOf,
  succeeded,
  withoutCustomers,
} from "./payments-saved-setups";
import { add, everywhere, on } from "./payments-webhook";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { ago, day } from "./times";
import { deaths, times, type Death } from "./writes";

const lock = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const account = `payments:account:${accounts.owner}`;
const instruments = "payments_saved_checkout_instruments";
const sessions = "payments_saved_checkout_setup_sessions";
const audit = "payments_saved_checkout_instrument_audit";

const row = (name: string, table: string, on: "INSERT" | "UPDATE"): Death => [
  name,
  { table, on: `BEFORE ${on} ON ${table}`, when: "true" },
  false,
];
/** What Stripe says to anything that is asked of a method, or of the setup `n`. */
const says =
  (n: number) =>
  (path: string): Reply => {
    if (path === "/v1/customers") return customerOf(n);
    if (path === "/v1/setup_intents") return setupOf(n);
    if (path.startsWith("/v1/setup_intents/")) return succeeded(n);
    const method = Number(/pm_parity_(\d+)/u.exec(path)?.[1]);
    return path.endsWith("/detach") ? detached(method) : atStripe(method);
  };
/** How often the native side has asked Stripe for this since it was last told what it says. */
const askedFor = (bench: Bench, end: string) =>
  stripeOf(bench)
    .asked()
    .native.filter(({ path }) => path.endsWith(end)).length;

/** Somebody else changes the account's methods, and each change waits for it. */
export async function heldUp(bench: Bench) {
  const { compare } = bench;
  await everywhere(bench, `DELETE FROM ${instruments}`);
  await align(bench);
  for (const n of [701, 702]) await own(bench, n);
  await add(bench, sessions, {
    setup_reference_id: "scs_parity_703",
    account_id: accounts.owner,
    agent_grant_id: "agr_parity_meanwhile",
    provider: "stripe",
    provider_customer_reference: "cus_parity",
    processor_setup_reference: "seti_made_703",
    processor_status: "requires_payment_method",
    consent_id: "consent_parity_703",
    consent_text: "Save it.",
    created_at: ago(day),
    updated_at: ago(day),
  });
  const revoke = `INSERT INTO payments_revoked_agent_grants (account_id, agent_grant_id, revoked_at)
    VALUES ('${accounts.owner}', 'agr_parity_meanwhile', '${ago(day / 2)}')`;
  const remove = `UPDATE ${instruments} SET readiness = 'removed' WHERE instrument_id = '${saved(702)}'`;
  for (const [name, ask, meanwhile, replies] of [
    ["a removal", removing(bench, saved(701), 701), "SELECT", [detached(701)]],
    ["a refresh", refreshing(bench), remove, [atStripe(702)]],
    [
      "what came of a setup",
      ending(bench, "seti_made_703"),
      revoke,
      [succeeded(703), atStripe(703), atStripe(703), detached(703)],
    ],
  ] as const satisfies readonly (readonly [string, Ask, string, readonly Reply[]])[]) {
    stripeOf(bench).answers(replies);
    await held.blocking(
      bench,
      async (client) => {
        await client.query(lock, [account]);
        await client.query(meanwhile);
      },
      async (release) => {
        const answer = compare.same(`${name} that waits`, 200, ask);
        await held.waiting(bench, "payments");
        await release();
        await answer;
      },
      "payments",
    );
    compare.note(`${name} that waits`, stripeOf(bench).difference(replies.length));
    await same(bench, `${name} that waits`);
    await align(bench);
  }
}

/** The host dies or its caller leaves while a change is stored. Stripe is never asked for the same again. */
export async function interruptions(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  let n = 750;
  /** The same request again at either host, what it is answered, and how often Stripe was asked for it in all. */
  const again = async (name: string, status: number, ask: Ask, end: string, asked: number) => {
    for (const door of ["front", "back"] as const) await compare.alone(name, "native", ask, door, status);
    const is = askedFor(bench, end);
    compare.note(name, is === asked ? null : `asked Stripe ${is} times, not ${asked}`);
  };

  const [begins, begun] = deaths(started);
  for (const [death, status, asked] of [
    [begins, 200, 1],
    [begun, 503, 0],
    [row("the method", instruments, "UPDATE"), 503, 1],
    [row("the note of it", audit, "INSERT"), 503, 1],
    ...deaths(published).map((death) => [death, 200, 1] as const),
    ...deaths(completed).map((death) => [death, 200, 1] as const),
  ] as readonly (readonly [Death, number, number])[]) {
    n += 1;
    const name = `a removal after a death at ${death[0]}`;
    await own(bench, n);
    const ask = removing(bench, saved(n), n);
    stripe.answers([], says(n));
    await dies(bench, death, ask, 503);
    await again(name, status, ask, "/detach", asked);
    // Under another id it can always be removed, and Stripe is asked if the method is still here.
    if (status !== 200) await again(`${name}, anew`, 200, removing(bench, saved(n), n + 1_000), "/detach", asked + 1);
    const { rows } = await on(bench, "native").query<{ is: string; notes: number; told: string }>(
      `SELECT readiness AS is,
          (SELECT count(*)::int FROM ${audit} WHERE instrument_id = $1) AS notes,
          (SELECT one->>'readiness' FROM (SELECT payload FROM event_store_events WHERE event_type = $2
              AND for_account_id = $3 ORDER BY global_position DESC LIMIT 1) last,
            jsonb_array_elements(payload->'savedCheckoutInstruments') one WHERE one->>'instrumentId' = $1) AS told
        FROM ${instruments} WHERE instrument_id = $1`,
      [saved(n), published, accounts.owner],
    );
    const { is, notes, told } = rows[0]!;
    const isRemoved = is === "removed" && notes === 1 && (told ?? "removed") === "removed";
    compare.note(name, isRemoved ? null : `it is ${JSON.stringify(rows[0])}`);
  }

  await withoutCustomers(bench);
  for (const [death, status, customers, asked] of [
    [begins, 201, 1, 1],
    [begun, 503, 0, 0],
    [row("the customer", "payments_provider_customers", "INSERT"), 503, 1, 0],
    [row("the setup", sessions, "INSERT"), 503, 1, 1],
    ...deaths(completed).map((death) => [death, 201, 1, 1] as const),
  ] as readonly (readonly [Death, number, number, number])[]) {
    n += 1;
    const name = `a setup after a death at ${death[0]}`;
    await withoutCustomers(bench);
    const ask = beginning(bench, n);
    stripe.answers([], says(n));
    await dies(bench, death, ask, 503, 201);
    await again(name, status, ask, "/setup_intents", asked);
    const made = askedFor(bench, "/customers");
    compare.note(name, made === customers ? null : `asked Stripe for ${made} customers, not ${customers}`);
  }

  // The other side was not asked again for what failed there, so it still has some of the methods.
  await everywhere(bench, `DELETE FROM ${instruments}`);
  const setup = async () => {
    n += 1;
    await add(bench, sessions, {
      setup_reference_id: `scs_parity_${n}`,
      account_id: accounts.owner,
      provider: "stripe",
      provider_customer_reference: "cus_parity",
      processor_setup_reference: `seti_made_${n}`,
      processor_status: "requires_payment_method",
      consent_id: `consent_parity_${n}`,
      consent_text: "Save it.",
      created_at: ago(day),
      updated_at: ago(day),
    });
    stripe.answers([], says(n));
    return ending(bench, `seti_made_${n}`);
  };
  const [told, isTold] = deaths(published);
  for (const death of [
    row("the setup", sessions, "UPDATE"),
    row("the method", instruments, "INSERT"),
    row("the note of it", audit, "INSERT"),
    told,
    isTold,
  ]) {
    const ask = await setup();
    await dies(bench, death, ask, 400);
    await compare.same(`what came of a setup, after a death at ${death[0]}`, 200, ask);
  }
  await dies(bench, told, refreshing(bench), 500);
  await compare.alone("a refresh after a death", "native", refreshing(bench), "front", 200);

  n += 1;
  await own(bench, n);
  const left = removing(bench, saved(n), n);
  stripe.answers([], says(n));
  await leaves(bench, row("", instruments, "UPDATE")[1], left, 3);
  await again("a removal nobody waited for", 200, left, "/detach", 1);
  n += 1;
  await hasCustomerAlready(bench);
  stripe.answers([], says(n));
  const begunAlone = beginning(bench, n);
  const write: Caught = row("", sessions, "INSERT")[1];
  await leaves(bench, write, begunAlone, 2, 201);
  await again("a setup nobody waited for", 201, begunAlone, "/setup_intents", 1);
  await gaps(bench);
}
const hasCustomerAlready = async (bench: Bench) => {
  await withoutCustomers(bench);
  await hasCustomer(bench);
};

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const db = on(bench, "native");
  await align(bench);
  await everywhere(bench, `DELETE FROM ${instruments}`);
  await hasCustomerAlready(bench);
  const count = async (name: string, sql: string, right: number, values: readonly unknown[] = []) => {
    const { rows } = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${sql}`, [...values]);
    compare.note(name, rows[0]!.count === right ? null : `there are ${rows[0]!.count}, not ${right}`);
  };

  await own(bench, 801);
  const one = removing(bench, saved(801), 801);
  stripe.answers([], (path) => ({ ...says(801)(path), after: 100 }));
  await atOnce(
    bench,
    "one removal asked for many times",
    [200, 503],
    times(() => one),
  );
  await compare.alone("that removal again", "native", one, "front", 200);
  const detaches = askedFor(bench, "/detach");
  compare.note("one removal asked for many times", detaches === 1 ? null : `asked Stripe ${detaches} times`);
  await count("the notes of that removal", `${audit} WHERE instrument_id = $1`, 1, [saved(801)]);
  await count(
    "the ends of that removal",
    "event_store_events WHERE event_type = $1 AND payload->>'instrumentId' = $2",
    1,
    [completed, saved(801)],
  );

  const setup = beginning(bench, 802);
  stripe.answers([], (path) => ({ ...says(802)(path), after: 100 }));
  await atOnce(
    bench,
    "one setup asked for many times",
    [201, 503],
    times(() => setup),
  );
  await compare.alone("that setup again", "native", setup, "front", 201);
  const intents = askedFor(bench, "/setup_intents");
  compare.note("one setup asked for many times", intents === 1 ? null : `asked Stripe ${intents} times`);
  await count("that setup", `${sessions} WHERE processor_setup_reference = 'seti_made_802'`, 1);

  await withoutCustomers(bench);
  let made = 820;
  stripe.answers([], (path) => (path === "/v1/customers" ? customerOf(820) : setupOf((made += 1))));
  await crowd(
    bench,
    "many setups at once",
    [201],
    times((n) => beginning(bench, 820 + n)),
    (done) => done * 2,
  );
  const keys = stripe.asked().native.map(({ path, headers }) => `${path} ${headers.find((one) => /^idem/u.test(one))}`);
  const customers = new Set(keys.filter((key) => key.startsWith("/v1/customers")));
  compare.note("the account's customer", customers.size === 1 ? null : `is made by ${[...customers].join(" and ")}`);
  const others = keys.filter((key) => !key.startsWith("/v1/customers"));
  compare.note("many setups at once", new Set(others).size === others.length ? null : "share a key");
  await count("the account's customers", "payments_provider_customers", 1);

  stripe.answers([], says(821));
  await crowd(
    bench,
    "what came of one setup, asked for many times",
    [200],
    times(() => ending(bench, "seti_made_821")),
    (done) => done,
  );
  await count("its method", `${instruments} WHERE provider_reference = 'pm_parity_821'`, 1);

  for (let n = 841; n < 847; n += 1) {
    await own(bench, n);
    stripe.answers([], (path) => ({ ...says(n)(path), after: (n % 3) * 30 }));
    const all = [refreshing(bench), removing(bench, saved(n), n), refreshing(bench), choose(bench, saved(n), n + 100)];
    await atOnce(bench, "a removal among refreshes", [200, 404], all);
    const gone = `${instruments} WHERE instrument_id = $1 AND readiness = 'removed' AND NOT is_default`;
    await count("a removal among refreshes", gone, 1, [saved(n)]);
  }
  await gaps(bench);
}

/** Without an account at Stripe the native host leaves these changes to the TypeScript API, but not a choice. */
export async function handedBack(bench: Bench) {
  const { compare } = bench;
  await everywhere(bench, `DELETE FROM ${instruments}`);
  await hasCustomerAlready(bench);
  const stripe = stripeOf(bench);
  let n = 950;
  for (const [name, settings, setupsOnly] of [
    ["no database of proofs", { PLATFORM_CONTROL_DATABASE_URL: "" }, true],
    ["no account at Stripe", { NATIVE_STRIPE_SECRET_KEY: "" }, false],
    ["the changes excepted", { PLATFORM_API_NATIVE_EXCEPT: "payments:writes" }, false],
  ] as const) {
    await bench.restart(settings);
    n += 1;
    for (const at of [n, n + 50]) await own(bench, at);
    const relayed = !setupsOnly;
    const isLeft = name === "the changes excepted";
    const asks = async (what: string, status: number, ask: Ask, replies: number, left: boolean) => {
      await align(bench);
      stripe.answers([], says(n));
      await compare.same(`${what} with ${name}`, status, ask, { relayed: left });
      compare.note(`${what} with ${name}`, stripe.difference(replies, { twins: compare.twins, isUnordered: true }));
    };
    await asks("a setup", 201, beginning(bench, n), 1, true);
    await asks("what came of it", 200, ending(bench, `seti_made_${n}`), 2, relayed);
    await asks("a removal", 200, removing(bench, saved(n), n + 100), 1, relayed);
    await asks("a choice", 200, choose(bench, saved(n + 50), n + 200), 0, isLeft);
  }
  await bench.restart();
}
