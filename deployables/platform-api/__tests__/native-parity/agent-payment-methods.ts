import { sameKept, throwAway } from "./agent-call-logs";
import * as calls from "./agent-calls";
import { atOnce, type Bench, type Subject } from "./bench";
import { accounts, type CallerName } from "./callers";
import { strike } from "./collections-failures";
import type { Answer } from "./compare";
import { attempt, completed, published, started } from "./payments-methods";
import { atStripe, detached, does, paymentsSaves, same, unanswered, withStatus } from "./payments-saved";
import { beginning, customerOf, hasCustomer, notConfirmed, succeeded, withoutCustomers } from "./payments-saved-setups";
import { add, everywhere, on } from "./payments-webhook";
import { refusal, words } from "./settlement-preview";
import { stripeOf } from "./settlement-stripe";
import { keys, type Reply } from "./stripe";
import { ago, day, hour, minute } from "./times";
import { deaths } from "./writes";

type Row = Readonly<Record<string, unknown>>;

/** An agent has Stripe show a page on which the account's owner enters another way to pay, and asks what came of it. */
export const agentsSave: Subject = {
  ...paymentsSaves,
  mount: "agent-tools",
  native: "agent-tools,payments",
  hasStreams: true,
  keepsCalls: true,
};

const start = "payments.start-payment-method-setup";
const finish = "payments.confirm-payment-method-setup";
const sentence = "Start Payment Method Setup.";
const doors = ["front", "back"] as const;
const unconfirmed = "The saved payment method request could not be confirmed. Check again with the same request.";
const conflict = "This saved payment method request id was already used for a different request.";
const over =
  "This card setup page was already used or has expired. Confirm the setup to see whether the card was saved, or start another one with a new idempotency key.";
const noPage = "A hosted payment-method setup URL is not available for this account.";
const agent: CallerName = "agent that sells";
/** They may not, though who they act for may. They are told which scope would let them. */
const lacking: readonly string[] = ["agent", "agent of payouts only", "agent of the catalog only"];

const page = (n: number) => `https://checkout.stripe.example/c/pay/cs_made_${n}`;
/** Stripe's page for the setup `n`. */
const session = (n: number, change: Row = {}): Reply => ({
  body: {
    id: `cs_made_${n}`,
    object: "checkout.session",
    status: "open",
    url: page(n),
    client_secret: `cs_made_${n}_secret_parity`,
    ...change,
  },
});
const given = (n: number, change: Row = {}): Row => ({
  accountId: accounts.owner,
  returnUrl: "https://shop.example/account/payment-methods",
  idempotencyKey: attempt(n),
  confirmed: true,
  confirmationText: sentence,
  ...change,
});
const by = ({ fixture }: Bench, caller: CallerName) => fixture.callers[caller].headers;
const starts = (bench: Bench, n: number, change: Row = {}, caller: CallerName = "owner") =>
  calls.call(start, given(n, change), by(bench, caller));
const asks = (
  bench: Bench,
  setupReferenceId: string,
  accountId: string = accounts.owner,
  caller: CallerName = "owner",
) => calls.call(finish, { accountId, setupReferenceId }, by(bench, caller));

type Told = Readonly<{
  result?: Readonly<{
    isError?: boolean;
    structuredContent?: Readonly<{ id?: string; url?: string; status?: string }>;
  }>;
}>;
const said = (answer: Answer) => answer.json<Told>().result?.structuredContent;
const wrong = (answer: Answer) => calls.wrong({ native: answer, typescript: answer });

/** Both sides say the same, have asked Stripe for the same, and have stored the same. */
async function tells(
  bench: Bench,
  name: string,
  ask: ReturnType<typeof starts>,
  replies: readonly Reply[],
  wanted: string | null,
  door: (typeof doors)[number] = "front",
) {
  const answers = await does(bench, name, 200, ask, replies, { door, told: calls.told });
  calls.expected(bench, name, answers, wanted);
  // Our own name for a method holds that of Stripe.
  const text = answers.native.text.replaceAll("sci_pm_parity", "");
  const isHidden = !["_secret_", "seti_", "cus_", "pm_parity", words].some((hidden) => text.includes(hidden));
  bench.compare.note(name, isHidden ? null : "tells what only Stripe and we know");
  return answers;
}

/** Who may set another way to pay up. */
export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  const stripe = stripeOf(bench);
  stripe.answers([], refusal(401));
  let n = 700;
  for (const [name, { headers, may }] of Object.entries(fixture.callers))
    for (const accountId of [accounts.owner, accounts.stranger]) {
      n += 1;
      for (const [tool, args] of [
        [start, given(n, { accountId })],
        [finish, { accountId, setupReferenceId: "scs_nobodys" }],
      ] as const) {
        const its = `${tool} of ${accountId} for ${name}`;
        const status = may === null || lacking.includes(name) ? 401 : 200;
        const answers = await calls.same(compare, its, status, calls.call(tool, args, headers));
        if (may === null) calls.expected(bench, its, answers, calls.nobody);
      }
    }
  compare.note("every caller", stripe.difference(undefined, { twins: compare.twins }));
  compare.note("Stripe at all", stripe.asked().native.length > 0 ? null : "was not asked");
  await same(bench, "every caller");
  await sameKept(bench, "what was kept of every caller", 30);
}

/** What does not fit is refused before anything is stored or Stripe is asked. */
export async function misfits(bench: Bench) {
  const { compare } = bench;
  const noUrl = "returnUrl must be an absolute HTTPS URL.";
  const badUrl = "Payment method setup return URL is invalid.";
  for (const [change, wanted] of [
    [{ dryRun: true }, "dryRun is not supported for payment method setup MCP writes yet."],
    [{ dryRun: true, returnUrl: "" }, "dryRun is not supported for payment method setup MCP writes yet."],
    [{ returnUrl: "" }, "returnUrl is required."],
    [{ returnUrl: " \ufeff" }, "returnUrl is required."],
    ...["http://shop.example/", "/account", "nowhere", "https://", "https://a b/", "javascript:alert(1)"].map(
      (returnUrl) => [{ returnUrl }, noUrl] as const,
    ),
    [{ returnUrl: "https://shop.example//elsewhere.example" }, badUrl],
    [{ returnUrl: "https://shop.example/\\elsewhere.example" }, badUrl],
  ] as const satisfies readonly (readonly [Row, string])[])
    await tells(bench, `a setup given ${JSON.stringify(change)}`, starts(bench, 750, change), [], wanted);
  await tells(bench, "a setup without a name", asks(bench, " \u00a0"), [], "setupReferenceId is required.");

  const stripe = stripeOf(bench);
  stripe.answers([]);
  for (const change of [
    { idempotencyKey: "a key" },
    { idempotencyKey: attempt(750).toUpperCase() },
    { idempotencyKey: ` ${attempt(750)}` },
    { idempotencyKey: undefined },
    { confirmationText: "Yes." },
    { confirmed: false },
    { returnUrl: undefined },
    { returnUrl: 5 },
    { dryRun: "true" },
    { accountId: accounts.stranger },
    { more: 1 },
  ] as const satisfies readonly Row[]) {
    const its = `a setup given ${JSON.stringify({ was: Object.keys(change), ...change })}`;
    const answers = await calls.same(compare, its, 200, starts(bench, 751, change));
    compare.note(its, calls.wrong(answers) === null ? "was begun" : null);
  }
  for (const args of [{}, { accountId: accounts.owner }, { accountId: accounts.owner, setupReferenceId: 5 }]) {
    const its = `what came of ${JSON.stringify(args)}`;
    const answers = await calls.same(compare, its, 200, calls.call(finish, args, by(bench, "owner")));
    compare.note(its, calls.wrong(answers) === null ? "was told" : null);
  }
  compare.note("what misfits asked", stripe.difference(0));
  await same(bench, "after misfits");
  await sameKept(bench, "what was kept of misfits", 20);
}

/** One key is one setup and one page, however often it is asked for. */
export async function begun(bench: Bench) {
  const { compare } = bench;
  await withoutCustomers(bench);
  const again = async (name: string, ask: ReturnType<typeof starts>, wanted: string | null, url?: string) => {
    for (const door of doors) {
      const answers = await tells(bench, `${name}, by ${door}`, ask, [], wanted, door);
      if (url) compare.note(name, said(answers.native)?.url === url ? null : "is another page");
    }
  };
  await tells(bench, "a first setup", starts(bench, 801), [customerOf(801), session(801)], null);
  await again("a first setup, again", starts(bench, 801), null, page(801));
  await tells(bench, "a second setup", starts(bench, 802), [session(802)], null);
  await again("its key for another page", starts(bench, 801, { returnUrl: "https://shop.example/else" }), conflict);
  await again("its key for an agent", starts(bench, 801, {}, agent), conflict);
  await tells(bench, "an agent's setup", starts(bench, 803, {}, agent), [session(803)], null);
  await again("an agent's setup, again", starts(bench, 803, {}, agent), null, page(803));
  // The page of the shop and the tool have one set of keys.
  const route = beginning(bench, 804);
  await does(
    bench,
    "a setup by the route",
    201,
    { ...route, path: "/api/marketplace/account/payment-methods/setup-sessions" },
    [{ body: { id: "seti_made_804", object: "setup_intent", status: "requires_payment_method" } }],
  );
  await again("the key of a setup by the route", starts(bench, 804), conflict);

  // A page can be filled in once, and for a day. Whoever repeats a call finds the page of the first one.
  for (const [name, status, age, wanted] of [
    ["used", "complete", 0, over],
    ["that expired", "expired", 0, over],
    ["with an odd status", " Complete ", 0, null],
    ["that is almost old", "open", 22 * hour, null],
    ["that is old", "open", 23 * hour + minute, over],
    ["from tomorrow", "open", -day, null],
  ] as const) {
    await everywhere(
      bench,
      "UPDATE payments_saved_checkout_setup_sessions SET processor_status = $1, created_at = $2 WHERE processor_setup_reference = $3",
      [status, ago(age), "cs_made_802"],
    );
    await again(`a page ${name}`, starts(bench, 802), wanted, wanted === null ? page(802) : undefined);
  }

  let n = 810;
  for (const returnUrl of [
    "HTTPS://Shop.Example",
    "https://shop.example:443/A/./b/../c?",
    " https://shop.example:8443/a?b=1&c=%20#d ",
    "https://\u00e9.example/\u{1f409} x?\u00e9='",
    "https://somebody:else@shop.example/a",
    "https:shop.example\\done",
  ]) {
    n += 1;
    await tells(bench, `left for ${returnUrl}`, starts(bench, n, { returnUrl }), [session(n)], null);
  }
  for (const [name, change, wanted] of [
    ["no status", { status: null }, null],
    ["a status with space", { status: " open " }, null],
    ["an address with space", { url: ` ${page(1)} ` }, null],
    ["an address in other words", { url: "HTTPS://Checkout.Stripe.example:443/a b" }, null],
    ["no secret", { client_secret: null }, null],
    ["nothing left to do", { status: "complete" }, over],
    ["an end behind it", { status: "expired", url: null }, over],
    ["no address", { url: null }, noPage],
    ["an empty address", { url: " " }, noPage],
    ["an address that is none", { url: "checkout" }, noPage],
    ["an address without TLS", { url: "http://checkout.stripe.example/" }, noPage],
  ] as const) {
    n += 1;
    await tells(bench, `a page with ${name}`, starts(bench, n), [session(n, change)], wanted);
    await again(`a page with ${name}, again`, starts(bench, n), wanted);
  }
  for (const [name, reply] of [...unanswered, ["a page without a name", session(1, { id: " " })]] as const) {
    n += 1;
    await tells(bench, `${name} to a page`, starts(bench, n), [reply], unconfirmed);
    await again(`${name} to a page, again`, starts(bench, n), unconfirmed);
  }
  await withoutCustomers(bench);
  for (const [name, reply] of unanswered) {
    n += 1;
    await tells(bench, `${name} to a customer`, starts(bench, n), [reply], unconfirmed);
    await again(`${name} to a customer, again`, starts(bench, n), unconfirmed);
  }
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [keys.secret, "_secret_", "cus_made", "checkout.stripe.example"])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
  await sameKept(bench, "what was kept of setups", 60);
}

/** What came of a setup is told without what Stripe calls the method. */
export async function ended(bench: Bench) {
  const { compare } = bench;
  await everywhere(bench, "DELETE FROM payments_saved_checkout_instruments");
  let n = 900;
  const make = async (change: Row = {}) => {
    n += 1;
    await add(bench, "payments_saved_checkout_setup_sessions", {
      setup_reference_id: `scs_parity_${n}`,
      account_id: accounts.owner,
      provider: "stripe",
      provider_customer_reference: "cus_parity",
      processor_setup_reference: `cs_made_${n}`,
      processor_status: "open",
      consent_id: `consent_parity_${n}`,
      consent_text: "Save it.",
      created_at: ago(day),
      updated_at: ago(day),
      ...change,
    });
    return n;
  };
  const opened = (one: number) => session(one, { status: "open", setup_intent: null });
  const done = (one: number, change: Row = {}) => [
    session(one, { status: "complete", setup_intent: `seti_made_${one}` }),
    succeeded(one),
    atStripe(one, change),
  ];
  const stands = async (name: string, ask: ReturnType<typeof asks>, replies: readonly Reply[], status: string) => {
    const { native } = await tells(bench, name, ask, replies, null);
    const is = said(native)?.status;
    compare.note(name, is === status ? null : `is ${is}, not ${status}`);
  };
  const first = await make();
  const own = `scs_parity_${first}`;
  await stands("a page nobody has filled in", asks(bench, own), [opened(first)], "pending");
  await stands("a first method", asks(bench, ` ${own} `), done(first), "attached");
  await stands("a first method, again", asks(bench, own), done(first), "attached");
  await stands("a first method, by Stripe's name", asks(bench, `cs_made_${first}`), done(first), "attached");
  await stands("another account's", asks(bench, own, accounts.stranger, "stranger"), [], "pending");
  await stands("nobody's", asks(bench, "scs_nobodys"), [], "pending");
  const agents = await make({ agent_grant_id: "agr_parity" });
  await stands("an agent's", asks(bench, `scs_parity_${agents}`, accounts.owner, agent), done(agents), "attached");
  for (const [name, change, status] of [
    ["a bank account", { type: "us_bank_account", us_bank_account: { last4: "6789" } }, "attached"],
    ["a kind that is not kept", { type: "cashapp" }, "pending"],
  ] as const) {
    const one = await make();
    await stands(name, asks(bench, `scs_parity_${one}`), done(one, change), status);
  }
  await add(bench, "payments_revoked_agent_grants", {
    account_id: accounts.owner,
    agent_grant_id: "agr_parity_gone",
    revoked_at: ago(day / 2),
  });
  const gone = await make({ agent_grant_id: "agr_parity_gone" });
  const off = [...done(gone), atStripe(gone), detached(gone)];
  await stands("for an agent who may no more", asks(bench, `scs_parity_${gone}`), off, "pending");
  const { rows } = await on(bench, "native").query("SELECT FROM event_store_events WHERE event_type = $1", [published]);
  compare.note("what is told of the methods", rows.length > 0 ? null : "is nothing");
  await sameKept(bench, "what was kept of what came of setups", 10);

  // Where no status came, the TypeScript API tells an agent of a failure of another kind.
  const failed = ({ text }: Pick<Answer, "text">) => String((JSON.parse(text) as Told).result?.isError);
  for (const [name, reply] of unanswered) {
    const one = await make();
    const ask = asks(bench, `scs_parity_${one}`);
    for (const [what, replies] of [
      ["the page", [reply]],
      ["the setup", [...done(one).slice(0, 1), reply]],
      ["the method", [...done(one).slice(0, 2), reply]],
    ] as const) {
      const its = `${name} to ${what}`;
      const answers = await does(bench, its, 200, ask, replies, { told: withStatus.has(name) ? calls.told : failed });
      compare.note(its, wrong(answers.native) === notConfirmed ? null : `says ${wrong(answers.native)}`);
    }
    await stands(`${name}, asked again`, ask, done(one), "attached");
  }
  await throwAway(bench);
}

/** One key has Stripe make one page, however many ask at once and whoever dies. The two sides differ from here on. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await withoutCustomers(bench);
  await hasCustomer(bench);
  const pagesOf = () => stripe.asked().native.filter(({ path }) => path.startsWith("/v1/checkout/sessions")).length;
  stripe.answers([], session(950));
  const one = starts(bench, 950);
  const answers = await atOnce(
    bench,
    "one key many times",
    [200],
    Array.from({ length: 8 }, () => one),
  );
  const odd = answers.map(wrong).filter((told) => told !== null && told !== unconfirmed && told !== calls.busy);
  compare.note("what else is told of one key", odd.join() || null);
  compare.note("one key many times", pagesOf() === 1 ? null : `made ${pagesOf()} pages`);

  let n = 960;
  for (const [kind, before, after] of [
    [started, null, unconfirmed],
    [completed, null, null],
  ] as const)
    for (const [death, write, isStored] of deaths(kind)) {
      n += 1;
      const name = `${kind} that dies at ${death}`;
      stripe.answers([], session(n));
      const ask = calls.from(starts(bench, n), n);
      await strike(bench, "payments", name, ask, write, isStored);
      for (const door of doors) {
        const native = await compare.alone(`${name}, by ${door}`, "native", ask, door, 200);
        calls.expected(bench, `${name}, by ${door}`, { native, typescript: native }, isStored ? after : before);
      }
      // Whoever died after the beginning was stored may have had a page made, which nobody asks for again.
      const right = kind === started && isStored ? 0 : 1;
      compare.note(name, pagesOf() === right ? null : `made ${pagesOf()} pages`);
    }
  await throwAway(bench);
}

/** A host without an account at Stripe leaves these tools to the TypeScript API, and so does one that is told to. */
export async function handedBack(bench: Bench) {
  let n = 990;
  for (const [name, settings] of [
    ["no account", { NATIVE_STRIPE_SECRET_KEY: "" }],
    ["told to", { PLATFORM_API_NATIVE_EXCEPT: "payments:writes" }],
  ] as const) {
    await bench.restart(settings);
    const stripe = stripeOf(bench);
    n += 1;
    stripe.answers([session(n)]);
    await calls.same(bench.compare, `${name}, a setup`, 200, starts(bench, n), { relayed: true });
    bench.compare.note(name, stripe.difference(1, { twins: bench.compare.twins }));
    stripe.answers([]);
    await calls.same(bench.compare, `${name}, nobody's`, 200, asks(bench, "scs_nobodys"), { relayed: true });
  }
  await bench.restart();
}
