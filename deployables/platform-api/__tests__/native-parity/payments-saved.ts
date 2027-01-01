import { everyCaller, type Bench, type Subject } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import type { Side } from "./databases";
import { method } from "./payments-fixtures";
import { attempt, choose, completed, context, hash, started, tell } from "./payments-methods";
import { methods } from "./payments-reads";
import { add, everywhere, on, paymentsHears } from "./payments-webhook";
import { refusal } from "./settlement-preview";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { ago, day } from "./times";
import { writesIn } from "./writes";

type Row = Readonly<Record<string, unknown>>;

/** An account removes a saved method, sets another up and asks how all of them stand. Each of these asks Stripe. */
export const paymentsSaves: Subject = {
  ...paymentsHears,
  grants: {
    ...paymentsHears.grants,
    payments: [
      ...(paymentsHears.grants.payments ?? []),
      "INSERT, UPDATE ON payments_provider_customers",
      "INSERT ON payments_saved_checkout_setup_sessions",
    ],
  },
};

export const { align, stored, dies, leaves, crowd, gaps } = writesIn("payments");

export const saved = (n: number) => id("sci", n);
export const setups = `${methods}/setup-sessions`;
export const removing = (
  { at }: Bench,
  one: string,
  n: number,
  caller: CallerName = "owner",
  account: string = accounts.owner,
) => at(`${methods}/${one}/remove`, caller, { method: "POST", body: { accountId: account, attemptId: attempt(n) } });
export const refreshing = ({ at }: Bench, caller: CallerName = "owner") =>
  at(`${methods}/reconcile`, caller, { method: "POST" });

/** A method that is saved, as `method` has it but for what is said. */
export const own = (bench: Bench, n: number, change: Row = {}) =>
  add(bench, "payments_saved_checkout_instruments", method(n, change));
/** The same method at Stripe. */
export const atStripe = (n: number, change: Row = {}): Reply => ({
  body: {
    id: `pm_parity_${n}`,
    object: "payment_method",
    type: "card",
    customer: "cus_parity",
    allow_redisplay: "always",
    card: { brand: "visa", last4: "4242", fingerprint: `fp_parity_${n}` },
    ...change,
  },
});
export const detached = (n: number) => atStripe(n, { customer: null });
/** What Stripe may say that is no answer, and what comes instead of one. */
export const unanswered: readonly (readonly [string, Reply])[] = [
  ["a key nobody knows", refusal(401)],
  ["a name nobody knows", refusal(404)],
  ["a failure of Stripe's", refusal(500)],
  ["a page", { body: "<html></html>" }],
  ["half an answer", { body: { id: "parity" }, ends: "early" }],
  ["no answer", { ends: "unsaid" }],
];

/** Those of them with a status. Of the others the TypeScript routes do not know that it was Stripe that failed. */
export const withStatus: ReadonlySet<string> = new Set(unanswered.slice(0, 3).map(([name]) => name));
/** Stripe fails, which is 400 in our own words, and 500 from the TypeScript routes where they do not know it did. */
export async function unconfirmed(bench: Bench, name: string, ask: Ask, isKnown: boolean, words: string) {
  const { compare } = bench;
  if (!isKnown) await compare.alone(name, "typescript", ask, "front", 500);
  const native = isKnown
    ? (await compare.same(name, 400, ask)).native
    : await compare.alone(name, "native", ask, "front", 400);
  if (native.status !== 400) return;
  const { error } = native.json<Readonly<{ error: Readonly<{ code: string; message: string }> }>>();
  const is = error.code === "validation_failed" && error.message === words;
  compare.note(name, is ? null : `says ${error.code}: ${error.message}`);
}

/** Everything that is stored is the same on both sides. */
export async function same(bench: Bench, name: string) {
  const { compare } = bench;
  const rows = (what: string, sql: string) => compare.rows(`${name}: ${what}`, (side) => on(bench, side), sql);
  const table = (what: string, from: string, order: string, without = "") =>
    rows(what, `SELECT (to_jsonb(row)${without})::text AS row FROM ${from} row ORDER BY ${order}`);
  await table("events", "event_store_events", "stream_id, stream_version", " - 'global_position'");
  await table("streams", "event_store_streams", "stream_id");
  // What each change is known by is made of nothing that a side minted for itself.
  const [typescript, native] = [await known(bench, "typescript"), await known(bench, "native")];
  compare.note(`${name}: what the changes are known by`, typescript === native ? null : `${typescript} is ${native}`);
  await table("methods", "payments_saved_checkout_instruments", "instrument_id");
  await table("notes", "payments_saved_checkout_instrument_audit", "created_at, action, instrument_id");
  await table("customers", "payments_provider_customers", "account_id");
  await table("setups", "payments_saved_checkout_setup_sessions", "created_at, processor_setup_reference");
  await table("requests", "payments_provider_operations", "operation_key");
  await table("claims", "payments_work_claims", "work_kind, entity_id", " - 'claim_expires_at'");
}
const known = async (bench: Bench, side: Side) => {
  const { rows } = await on(bench, side).query<{ all: string | null }>(
    `SELECT string_agg(stream_id || ' ' || (payload->>'fingerprint'), ',' ORDER BY stream_id) AS all
      FROM event_store_events WHERE event_type = $1`,
    [started],
  );
  return rows[0]!.all;
};

/** Both sides answer the same, have asked Stripe for the same, once for every reply, and store the same. */
export async function does(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask,
  replies: readonly Reply[] = [],
  how: Readonly<{ door?: "front" | "back"; told?: (answer: Readonly<{ text: string }>) => string }> = {},
) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await align(bench);
  stripe.answers(replies);
  const answers = await compare.same(name, status, ask, how);
  compare.note(name, stripe.difference(replies.length, { twins: compare.twins }));
  await same(bench, name);
  return answers;
}

/** Who may change what is saved, and what is refused before anything is stored or Stripe is asked. */
export async function refusals(bench: Bench) {
  const { compare, at } = bench;
  const stripe = stripeOf(bench);
  const before = await stored(bench);
  stripe.answers([]);
  await everyCaller(bench, "orders.manage", [
    ["POST", `${methods}/${saved(1)}/remove`, 409],
    ["POST", setups, 409],
    ["POST", `${setups}/seti_nobodys/reconcile`, 200],
  ]);

  const mine = { accountId: accounts.owner, attemptId: attempt(1) };
  const first = `${methods}/${saved(1)}/remove`;
  for (const path of [first, setups])
    for (const [name, status, body] of [
      ["no body", 409, ""],
      ["no JSON", 409, "{"],
      ["null", 409, "null"],
      ["a list", 409, "[]"],
      ["another account", 409, { ...mine, accountId: accounts.stranger }],
      ["a list with the account", 409, { ...mine, accountId: [accounts.owner] }],
      ["no id", 400, { accountId: accounts.owner }],
      ["a number for an id", 400, { ...mine, attemptId: 5 }],
      ["an id in capitals", 400, { ...mine, attemptId: attempt(1).toUpperCase() }],
      ["an id of another version", 400, { ...mine, attemptId: attempt(1).replace("-4a5e-", "-7a5e-") }],
    ] as const)
      await compare.same(`${path} with ${name}`, status, at(path, "owner", { method: "POST", body }));

  for (const [name, status, one] of [
    ["no method", 400, "%20"],
    ["a method nobody has", 404, saved(999)],
    ["another's method", 404, saved(9)],
    ["a guest's method", 404, saved(10)],
  ] as const)
    await compare.same(`removing ${name}`, status, removing(bench, one, 1));

  for (const [name, status, returnUrlPath] of [
    ["another site", 400, "https://other.example.test/a"],
    ["another host", 400, "//other.example.test/a"],
    ["no path", 400, "account"],
    ["a name for the host", 400, ".other.example.test"],
    ["a number", 400, 5],
    ["false", 400, false],
    ["an object", 400, {}],
    ["two pages", 400, ["account", "/a"]],
    ["what has no text", 503, { toString: 1 }],
  ] as const)
    await compare.same(
      `a setup that is left for ${name}`,
      status,
      at(setups, "owner", { method: "POST", body: { ...mine, returnUrlPath } }),
    );
  // Its page is looked at before its id is, unless the page can be read.
  await compare.same(
    "a setup with no id that is left for what has no text",
    503,
    at(setups, "owner", { method: "POST", body: { accountId: accounts.owner, returnUrlPath: { toString: 1 } } }),
  );
  await compare.same("no setup", 400, at(`${setups}/%20/reconcile`, "owner", { method: "POST" }));
  await compare.same("a setup nobody began", 200, at(`${setups}/%F0%9F%90%89/reconcile`, "owner", { method: "POST" }));
  compare.note("what was refused", stripe.difference(0));
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
  await same(bench, "what was refused");
}

/** What an owner's removal stores when it begins and when it is done. */
const removal = (one: string, n: number) => {
  const actor = `account:${accounts.owner}`;
  const fingerprint = hash([1, "remove", accounts.owner, actor, one, null, null]);
  const streamId = `payments.saved-checkout-instrument-attempt-${hash([accounts.owner, attempt(n)])}`;
  const ended = (auditId: string | null) => ({
    eventType: completed,
    payload: { version: 1, kind: "remove", instrumentId: one, auditId },
  });
  return {
    streamId,
    begun: {
      eventType: started,
      payload: { version: 1, kind: "remove", accountId: accounts.owner, instrumentId: one, fingerprint },
    },
    ended,
  };
};

/** Stripe is asked to detach a method once for each removal, and never when it may have been asked before. */
export async function removals(bench: Bench) {
  let n = 200;
  const next = async (change: Row = {}) => {
    n += 1;
    await own(bench, n, change);
    return n;
  };
  const both = async (name: string, status: number, ask: Ask) => {
    for (const door of ["front", "back"] as const) await does(bench, `${name}, ${door}`, status, ask, [], { door });
  };

  const chosen = await next({ is_default: true, display_label: "Chosen" });
  const other = await next();
  const first = removing(bench, saved(chosen), n);
  await does(bench, "a method that is chosen", 200, first, [detached(chosen)]);
  await both("it is removed again", 200, first);
  await does(bench, "it is removed anew", 200, removing(bench, saved(chosen), 900));
  await both("it is removed anew again", 200, removing(bench, saved(chosen), 900));
  await both("the same id for another method", 409, removing(bench, saved(other), n));
  await both("the same id for an agent", 409, removing(bench, saved(chosen), n, "agent that sells"));
  await both("the same id for a choice", 409, choose(bench, saved(chosen), n));
  await does(bench, "one that is chosen first", 200, choose(bench, saved(other), 901));
  await both("the same id as that choice", 409, removing(bench, saved(other), 901));
  await does(bench, "removed after it was chosen", 200, removing(bench, `%20${saved(other)}%20`, 902), [
    detached(other),
  ]);
  await does(bench, "a choice of what is removed", 200, choose(bench, saved(other), 901));

  const agents = await next();
  await does(bench, "an agent's own", 200, removing(bench, saved(agents), n, "agent that sells"), [detached(agents)]);
  await both("the agent's id for its owner", 409, removing(bench, saved(agents), n));
  const unready = await next({ readiness: "setup-required" });
  await does(bench, "one that is not set up", 200, removing(bench, saved(unready), n), [detached(unready)]);
  // The first removal's id, which is one account's.
  const others = await next({ account_id: accounts.stranger });
  const theirs = removing(bench, saved(others), chosen, "stranger", accounts.stranger);
  await does(bench, "another account's", 200, theirs, [detached(others)]);
  await does(bench, "one without a name at Stripe", 200, removing(bench, saved(7), 903));
  const spaced = await next();
  await everywhere(
    bench,
    "UPDATE payments_saved_checkout_instruments SET provider_reference = $2 WHERE instrument_id = $1",
    [saved(spaced), ` pm_parity_${spaced}/a `],
  );
  await does(bench, "one by an odd name", 200, removing(bench, saved(spaced), n), [detached(spaced)]);
  const kept = await next();
  await does(bench, "one that Stripe still has", 200, removing(bench, saved(kept), n), [atStripe(kept)]);

  for (const [name, reply] of [...unanswered, ["an answer without a name", atStripe(1, { id: " " })]] as const) {
    const one = await next();
    await does(bench, `${name} to a removal`, 503, removing(bench, saved(one), one), [reply]);
    // Stripe may have done it, so it is not asked for the same again.
    await both(`${name} to a removal, again`, 503, removing(bench, saved(one), one));
    await does(bench, `${name} to a removal, anew`, 200, removing(bench, saved(one), one + 1_000), [detached(one)]);
    await both(`${name} to a removal, after all`, 200, removing(bench, saved(one), one));
  }
  const late = await next();
  const lately = { ...detached(late), after: 11_000 };
  await does(bench, "an answer that is too late", 503, removing(bench, saved(late), n), [lately]);

  const audit = (its: ReturnType<typeof removal>) =>
    `audit_remove_${hash([its.streamId, its.begun.payload.fingerprint])}`;
  for (const [name, status, change, make] of [
    ["only its beginning", 503, {}, (its) => [its.begun]],
    ["only its beginning, of one that is gone", 200, { readiness: "removed" }, (its) => [its.begun]],
    ["its end", 200, {}, (its) => [its.begun, its.ended(audit(its))]],
    ["an end that changed nothing", 200, {}, (its) => [its.begun, its.ended(null)]],
    ["another end", 503, {}, (its) => [its.begun, its.ended("audit_other")]],
    ["two ends", 503, {}, (its) => [its.begun, its.ended(null), its.ended(null)]],
  ] as readonly (readonly [string, number, Row, (its: ReturnType<typeof removal>) => Parameters<typeof tell>[2]])[]) {
    const one = await next(change);
    const its = removal(saved(one), one);
    await tell(bench, its.streamId, make(its), context("tnt_identity", accounts.owner));
    await both(`a removal with ${name}`, status, removing(bench, saved(one), one));
  }
  const gone = await next();
  await does(bench, "one that is not there afterwards", 200, removing(bench, saved(gone), n), [detached(gone)]);
  await everywhere(bench, "DELETE FROM payments_saved_checkout_instruments WHERE instrument_id = $1", [saved(gone)]);
  await both("one that is not there since", 503, removing(bench, saved(gone), n));
}

/** Methods are listed by when they were last changed, so from here on no two of them change in one millisecond. */
const inTurn = (bench: Bench) =>
  everywhere(
    bench,
    `CREATE OR REPLACE FUNCTION parity_in_turn() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN PERFORM pg_sleep(0.002); RETURN NEW; END $$;
      CREATE OR REPLACE TRIGGER parity_in_turn BEFORE INSERT OR UPDATE ON payments_saved_checkout_instruments
        FOR EACH ROW EXECUTE FUNCTION parity_in_turn()`,
  );

/** How an account's methods stand is asked for all of them, and what was answered is stored. */
export async function refreshes(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await inTurn(bench);
  const forget = () => everywhere(bench, "DELETE FROM payments_saved_checkout_instruments");
  /** `asked` is how many of them Stripe is asked for, and `says` what it says of some of them. */
  const refresh = async (name: string, status: number, asked: number, says: Readonly<Record<number, Reply>> = {}) => {
    await align(bench);
    stripe.answers([], (path) => {
      const n = Number(/^\/v1\/payment_methods\/pm_parity_(\d+)$/u.exec(path)?.[1]);
      return says[n] ?? atStripe(n);
    });
    await compare.same(name, status, refreshing(bench));
    compare.note(name, stripe.difference(asked, { isUnordered: true }));
    await same(bench, name);
  };

  await forget();
  await everyCaller(bench, "orders.manage", [["POST", `${methods}/reconcile`, 200]]);
  await refresh("nothing", 200, 0);
  for (const n of [401, 402, 403, 404, 405, 406, 407, 408, 409])
    await own(bench, n, n === 401 ? { is_default: true } : {});
  await own(bench, 410, { readiness: "removed", removed_at: ago(day) });
  await own(bench, 411, { provider_reference: "\ufeff " });
  await own(bench, 412, { agent_grant_id: "agr_parity", consent_id: "consent_parity", consent_text: "Save it." });
  await own(bench, 413, { account_id: accounts.stranger });
  const some: Readonly<Record<number, Reply>> = {
    402: detached(402),
    403: atStripe(403, { type: "cashapp" }),
    404: atStripe(404, { type: "us_bank_account", us_bank_account: { bank_name: "Parity Bank", last4: "6789" } }),
    405: atStripe(405, { customer: { id: "cus_parity_other" }, allow_redisplay: null }),
    406: atStripe(406, { card: { brand: "cartes_bancaires", last4: "1", wallet: { type: "apple_pay" } } }),
    407: atStripe(407, { type: "link" }),
  };
  await refresh("some that have changed", 200, 10, some);
  await refresh("they are asked for again", 200, 8, some);
  await refresh("the rest is asked for again", 200, 8);

  for (const [name, reply] of unanswered) {
    await forget();
    for (const n of [421, 422, 423]) await own(bench, n);
    await refresh(`${name} for one of them`, 500, 3, { 421: detached(421), 422: reply });
  }
  await forget();
  for (const n of [425, 426, 427]) await own(bench, n);
  await refresh("another name than the one it was asked for by", 500, 3, {
    425: detached(425),
    426: atStripe(426, { id: "pm_parity_renamed" }),
    427: detached(427),
  });
  await forget();
  await own(bench, 424);
  await refresh("nothing is answered", 500, 1, { 424: { ends: "unsaid" } });

  await forget();
  for (const n of [431, 432]) await own(bench, n);
  const asked = refresh("one that is removed meanwhile", 200, 2, { 431: { ...atStripe(431), after: 1_000 } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  await everywhere(
    bench,
    "UPDATE payments_saved_checkout_instruments SET readiness = 'removed', removed_at = $2 WHERE instrument_id = $1",
    [saved(431), ago(day)],
  );
  await asked;

  await forget();
  for (let n = 441; n < 466; n += 1) await own(bench, n);
  await refresh("very many", 200, 25, { 450: { ...atStripe(450), after: 300 }, 460: detached(460) });
  await forget();
}
