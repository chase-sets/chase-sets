import type { Bench } from "./bench";
import { accounts, type CallerName } from "./callers";
import type { Answer, Ask } from "./compare";
import { attempt, context, hash, published, started, tell } from "./payments-methods";
import { atStripe, detached, does, own, removing, same, saved, setups, unanswered } from "./payments-saved";
import { add, everywhere, on } from "./payments-webhook";
import { keys, type Reply } from "./stripe";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Told = Readonly<{ setup_reference_id: string }>;

export const page = "/account/payment-methods";
export const beginning = (
  { at }: Bench,
  n: number,
  {
    caller = "owner",
    account = accounts.owner,
    body = {},
    headers = {},
  }: Readonly<{
    caller?: CallerName;
    account?: string;
    body?: Row;
    headers?: Readonly<Record<string, string>>;
  }> = {},
) => at(setups, caller, { method: "POST", headers, body: { accountId: account, attemptId: attempt(n), ...body } });
export const ending = ({ at }: Bench, name: string, caller: CallerName = "owner") =>
  at(`${setups}/${name}/reconcile`, caller, { method: "POST" });

export const customerOf = (n: number, change: Row = {}): Reply => ({
  body: { id: `cus_made_${n}`, object: "customer", ...change },
});
export const setupOf = (n: number, change: Row = {}): Reply => ({
  body: {
    id: `seti_made_${n}`,
    object: "setup_intent",
    status: "requires_payment_method",
    client_secret: `seti_made_${n}_secret_parity`,
    payment_method: null,
    ...change,
  },
});
export const succeeded = (n: number, change: Row = {}) =>
  setupOf(n, { status: "succeeded", payment_method: `pm_parity_${n}`, ...change });
export const withoutCustomers = (bench: Bench) => everywhere(bench, "DELETE FROM payments_provider_customers");
/** An account that has a name at Stripe. */
export const hasCustomer = (bench: Bench, account: string = accounts.owner) =>
  add(bench, "payments_provider_customers", {
    account_id: account,
    provider: "stripe",
    provider_customer_reference: `cus_known_${account}`,
    created_at: ago(day),
    updated_at: ago(day),
  });

/** What a setup is known by that is left for `returnUrl`. */
const known = (returnUrl: string, actor = `account:${accounts.owner}`) =>
  hash([1, "setup", accounts.owner, actor, null, "embedded", returnUrl]);
/** The beginning of the change `n` of the owner's on the native side. */
async function begun(bench: Bench, n: number) {
  const { rows } = await on(bench, "native").query<{ fingerprint: string }>(
    "SELECT payload->>'fingerprint' AS fingerprint FROM event_store_events WHERE stream_id = $1 AND event_type = $2",
    [streamOf(n), started],
  );
  return rows[0]?.fingerprint;
}
const streamOf = (n: number) => `payments.saved-checkout-instrument-attempt-${hash([accounts.owner, attempt(n)])}`;

/** An account's setup of another method: one customer and one setup intent, however often it is asked for. */
export async function beginnings(bench: Bench) {
  const { compare } = bench;
  await bench.databases.control().query("GRANT SELECT ON evidence_window TO platform_api_native");
  await withoutCustomers(bench);
  const both = async (name: string, status: number, ask: Ask) => {
    for (const door of ["front", "back"] as const) await does(bench, `${name}, ${door}`, status, ask, [], { door });
  };
  await does(bench, "a first setup", 201, beginning(bench, 501), [customerOf(501), setupOf(501)]);
  await both("a first setup, again", 201, beginning(bench, 501));
  await does(bench, "a second setup", 201, beginning(bench, 502), [setupOf(502)]);
  await both("the same id for another page", 409, beginning(bench, 501, { body: { returnUrlPath: "/account" } }));
  await both("the same id for an agent", 409, beginning(bench, 501, { caller: "agent that sells" }));
  await own(bench, 501);
  await both("the same id for a removal", 409, removing(bench, saved(501), 501));
  await does(bench, "a removal", 200, removing(bench, saved(501), 503), [detached(501)]);
  await both("the same id as that removal", 409, beginning(bench, 503));
  const agents = { caller: "agent that sells" } as const;
  await does(bench, "an agent's setup", 201, beginning(bench, 504, agents), [setupOf(504)]);
  await both("an agent's setup, again", 201, beginning(bench, 504, agents));
  const theirs = { caller: "stranger", account: accounts.stranger } as const;
  // An id is one account's.
  await does(bench, "another account's setup", 201, beginning(bench, 501, theirs), [customerOf(505), setupOf(505)]);

  let n = 510;
  for (const [name, returnUrlPath, right] of [
    ["no page", null, page],
    ["an empty page", " ", page],
    ["a list of nothing", [], page],
    ["the page that is meant without one", page, page],
    ["another page", "/a/./b/../c", "/a/c"],
    ["a page with a question", " /a?b=1&c=%20#d ", "/a?b=1&c=%20"],
    ["a page with an empty question", "/A/?", "/A/"],
    ["a page in other words", "/\u00e9 \u{1F409}?\u00e9='", "/%C3%A9%20%F0%9F%90%89?%C3%A9=%27"],
    ["a page with a backslash", "/a\\b", "/a/b"],
    ["a page that begins with a backslash", "/\\a", "//a"],
    ["a list with a page", ["/a"], "/a"],
  ] as const) {
    n += 1;
    await does(bench, `left for ${name}`, 201, beginning(bench, n, { body: { returnUrlPath } }), [setupOf(n)]);
    const is = await begun(bench, n);
    compare.note(`left for ${name}`, is === known(`http://api.test${right}`) ? null : `is known by ${is}`);
  }
  for (const [name, headers, right] of [
    ["the site a browser asked for", { "x-forwarded-host": "Shop.Example, api.test" }, "https://shop.example"],
    ["with TLS before the proxy", { "x-forwarded-proto": "https" }, "https://api.test"],
    ["with no TLS", { "x-forwarded-proto": "http" }, "http://api.test"],
    ["no site", { "x-forwarded-host": " " }, "http://api.test"],
    ["a port", { "x-forwarded-host": "shop.test:5173" }, "http://shop.test:5173"],
    ["the usual port", { "x-forwarded-host": "shop.example:443" }, "https://shop.example"],
  ] as const) {
    n += 1;
    await does(bench, `for ${name}`, 201, beginning(bench, n, { headers }), [setupOf(n)]);
    const is = await begun(bench, n);
    compare.note(`for ${name}`, is === known(`${right}${page}`) ? null : `is known by ${is}`);
  }
  const nowhere = { headers: { "x-forwarded-host": "shop example" } };
  await does(bench, "for a site that is none", 400, beginning(bench, 509, nowhere));

  for (const [name, change] of [
    ["no status", { status: null }],
    ["a status with space", { status: " processing " }],
    ["no secret", { client_secret: null }],
    ["an empty secret", { client_secret: " " }],
    ["a name with space", { id: " seti_spaced " }],
  ] as const) {
    n += 1;
    await does(bench, `a setup with ${name}`, 201, beginning(bench, n), [setupOf(n, change)]);
    await both(`a setup with ${name}, again`, 201, beginning(bench, n));
  }
  for (const [name, reply] of [
    ...unanswered,
    ["a setup without a name", setupOf(1, { id: " " })],
    ["a setup whose name is taken", setupOf(501)],
  ] as const) {
    n += 1;
    await does(bench, `${name} to a setup`, 503, beginning(bench, n), [reply]);
    await both(`${name} to a setup, again`, 503, beginning(bench, n));
  }
  await withoutCustomers(bench);
  for (const [name, reply] of [...unanswered, ["a customer without a name", customerOf(1, { id: "" })]] as const) {
    n += 1;
    await does(bench, `${name} to a customer`, 503, beginning(bench, n), [reply]);
    await both(`${name} to a customer, again`, 503, beginning(bench, n));
  }
  // The customer that was made stays, and the setup that was not made is begun anew.
  n += 1;
  await does(bench, "a customer and no setup", 503, beginning(bench, n), [customerOf(n), { ends: "unsaid" }]);
  n += 1;
  await does(bench, "a setup after that", 201, beginning(bench, n), [setupOf(n)]);

  await histories(bench);
  await proofs(bench);
}

/** A setup that was begun and maybe stored, whose end is not there. */
async function histories(bench: Bench) {
  const row = (n: number, account: string) => ({
    setup_reference_id: `scs_parity_${n}`,
    account_id: account,
    provider: "stripe",
    provider_customer_reference: "cus_parity",
    processor_setup_reference: `seti_parity_${n}`,
    processor_client_secret: `seti_parity_${n}_secret`,
    processor_redirect_url: n % 2 ? "https://stripe.example.test/go" : null,
    processor_status: "open",
    consent_id: `consent_parity_${n}`,
    consent_text: "Save it.",
    created_at: ago(day),
    updated_at: ago(day),
  });
  for (const [n, name, status, account] of [
    [591, "one that was stored", 201, accounts.owner],
    [592, "one that was stored for another account", 503, accounts.stranger],
    [593, "one that was not stored", 503, null],
  ] as const) {
    if (account) await add(bench, "payments_saved_checkout_setup_sessions", row(n, account));
    const payload = {
      version: 1,
      kind: "setup",
      accountId: accounts.owner,
      setupReferenceId: `scs_parity_${n}`,
      fingerprint: known(`http://api.test${page}`),
    };
    const by = context("tnt_identity", accounts.owner);
    await tell(bench, streamOf(n), [{ eventType: started, payload }], by);
    for (const again of ["first", "then"])
      for (const door of ["front", "back"] as const)
        await does(bench, `${name}, ${again} ${door}`, status, beginning(bench, n), [], { door });
  }
}

/** What is made at Stripe while a proof of its test mode is under way is the TypeScript API's to make. */
async function proofs(bench: Bench) {
  const { databases, compare, stripe } = bench;
  const control = databases.control();
  const window = (hours: number) =>
    control.query(
      `INSERT INTO evidence_window (window_id, state, opened_at, expires_at, retention_seconds, observed_mode, version)
        VALUES (repeat('a', 32), 'open', now() - $1 * interval '1 hour', now() - ($1 - 1) * interval '1 hour', 3600, 'test', 1)`,
      [hours],
    );
  const relayed = async (name: string, n: number) => {
    stripe!.answers([setupOf(n)]);
    const { native } = await compare.same(name, 201, beginning(bench, n), { relayed: true });
    compare.note(name, stripe!.difference(1, { twins: compare.twins }));
    await same(bench, name);
    return native;
  };
  await window(0);
  await relayed("a setup during a proof", 595);
  await control.query("DELETE FROM evidence_window");
  // Whoever began it, it is the same change to both.
  await does(bench, "a setup during a proof, afterwards", 201, beginning(bench, 595));
  await window(2);
  await does(bench, "a setup after a proof", 201, beginning(bench, 596), [setupOf(596)]);
  await control.query("DELETE FROM evidence_window");
  await control.query("REVOKE SELECT ON evidence_window FROM platform_api_native");
  await relayed("a setup when nobody can tell of a proof", 597);
  await control.query("GRANT SELECT ON evidence_window TO platform_api_native");
}

/** What came of a setup is asked by either of its names, and the method it saved is stored with its consent. */
export async function endings(bench: Bench) {
  const { compare } = bench;
  await everywhere(bench, "DELETE FROM payments_saved_checkout_instruments");
  let n = 600;
  const make = async (change: Row = {}) => {
    n += 1;
    await add(bench, "payments_saved_checkout_setup_sessions", {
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
      ...change,
    });
    return n;
  };
  const whole = (name: string, status: number, one: number, replies: readonly Reply[], change = `seti_made_${one}`) =>
    does(bench, name, status, ending(bench, change), replies);

  const first = await make();
  await whole("a first method", 200, first, [succeeded(first), atStripe(first)]);
  await whole("a first method, again", 200, first, [succeeded(first), atStripe(first)]);
  await whole("a first method, by our name", 200, first, [succeeded(first), atStripe(first)], `scs_parity_${first}`);
  await whole(
    "a first method, between spaces",
    200,
    first,
    [succeeded(first), atStripe(first)],
    `%20seti_made_${first}%20`,
  );
  await does(bench, "another account's setup", 200, ending(bench, `seti_made_${first}`, "stranger"));
  const agents = await make({ agent_grant_id: "agr_parity" });
  await does(bench, "an agent's setup", 200, ending(bench, `seti_made_${agents}`, "agent that sells"), [
    succeeded(agents),
    atStripe(agents),
  ]);

  const told = atStripe(1).body as Row;
  for (const [name, change, method] of [
    ["one that waits", { status: "requires_action" }, null],
    ["one that waits with its method", { status: "requires_action", payment_method: "pm_parity" }, null],
    ["one that waits with its whole method", { status: "processing", payment_method: told }, null],
    ["one without a status", { status: null }, null],
    ["one with its whole method", { status: "succeeded", payment_method: { ...told, id: "pm_parity_whole" } }, null],
    ["one that is done without a method", { status: "succeeded" }, null],
    ["a bank account", undefined, { type: "us_bank_account", us_bank_account: { last4: "6789" } }],
    ["a kind that is not kept", undefined, { type: "cashapp" }],
    ["a method that is detached", undefined, { customer: null }],
    ["a method of another customer", undefined, { customer: { id: "cus_parity_other" } }],
  ] as const satisfies readonly (readonly [string, Row | undefined, Row | null])[]) {
    const one = await make();
    const replies = method ? [succeeded(one), atStripe(one, method)] : [setupOf(one, change)];
    await whole(name, 200, one, replies);
  }
  const session = await make({ processor_setup_reference: "cs_parity_setup" });
  const opened = (change: Row = {}): Reply => ({
    body: {
      id: "cs_parity_setup",
      object: "checkout.session",
      status: "complete",
      setup_intent: `seti_made_${session}`,
      ...change,
    },
  });
  await whole(
    "a session that is open",
    200,
    session,
    [opened({ status: "open", setup_intent: null })],
    "cs_parity_setup",
  );
  const all = [opened(), succeeded(session), atStripe(session)];
  await whole("a session", 200, session, all, "cs_parity_setup");
  await whole("a session by our name", 200, session, all, `scs_parity_${session}`);

  // The TypeScript API tells what failed in its own words.
  const code = ({ text }: Pick<Answer, "text">) =>
    (JSON.parse(text) as Readonly<{ error: { code: string } }>).error.code;
  const fails = async (name: string, one: number, replies: readonly Reply[]) => {
    await does(bench, name, 400, ending(bench, `seti_made_${one}`), replies, { told: code });
    await whole(`${name}, asked again`, 200, one, [succeeded(one), atStripe(one)]);
  };
  for (const [name, reply] of unanswered) {
    await fails(`${name} to what came of a setup`, await make(), [reply]);
    const one = await make();
    await fails(`${name} to its method`, one, [succeeded(one), reply]);
  }

  const revoked = async (grant: string) => {
    await add(bench, "payments_revoked_agent_grants", {
      account_id: accounts.owner,
      agent_grant_id: grant,
      revoked_at: ago(day / 2),
    });
    return make({ agent_grant_id: grant });
  };
  const one = await revoked("agr_parity_revoked");
  await whole("for an agent who may no more", 200, one, [succeeded(one), atStripe(one), atStripe(one), detached(one)]);
  await whole("for an agent who may no more, again", 200, one, [succeeded(one), atStripe(one)]);
  const other = await revoked("agr_parity_other");
  await whole("for an agent, and it is detached already", 200, other, [
    succeeded(other),
    atStripe(other),
    detached(other),
  ]);
  const unsaid = await revoked("agr_parity_unsaid");
  const nothing: Reply = { ends: "unsaid" };
  await whole("for an agent, and Stripe does not say", 200, unsaid, [succeeded(unsaid), atStripe(unsaid), nothing]);
  const { rows } = await on(bench, "native").query<{ told: number }>(
    "SELECT count(*)::int AS told FROM event_store_events WHERE event_type = $1",
    [published],
  );
  compare.note("what is told of the methods", rows[0]!.told > 0 ? null : "is nothing");
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [keys.secret, "_secret_", "pm_parity", "cus_parity", "cus_made", "Parity Bank"])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
}
